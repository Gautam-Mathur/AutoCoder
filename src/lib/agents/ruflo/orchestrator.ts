/**
 * @module orchestrator
 * Coordinates the 11-stage AutoCoder Hybrid v2 pipeline execution lifecycle.
 * Handles distributed lease ownership, model prewarming/residency events,
 * artifact reuse fast-forwarding, contract execution, audit/repair loops,
 * quality-gate pauses, and terminal release or recovery state transitions.
 */

import { prisma } from '../../db';
import {
  getLLMConfig,
  startOllamaKeepAlive,
  stopOllamaKeepAlive,
} from '../inference';
import { AGENT_DEFS } from './agents';
import { findReusableAcceptedArtifact, refreshCoderWorkspaceManifest, resolveAcceptedStageInputs } from './artifact-store';
import { runAuditRemediationLoop } from './audit-remediation-runner';
import { executeContractStage } from './contract-executor';
import { executeWithSelfHealingThrowLoop } from './contract-self-healer';
import type { StageName } from './contracts/registry';
import { getCanonicalStageOrder } from './contracts/stage-graph';
import { CONTRACT_VERSIONS } from './contracts/versions';
import { loadStageMemoryState, StageLedger } from './memory';
import { appendPipelineEvent } from './pipeline-events';
import { finalizePipelineRelease } from './pipeline-finalizer';
import {
  acquirePipelineLease,
  assertPipelineLease,
  releasePipelineLease,
  startLeaseHeartbeat,
} from './pipeline-lease';
import {
  abortedBeforeRegistration,
  activePipelines,
  classifyIsSoftwareRequest,
  handleInfrastructurePause,
  isAbortError,
  isInfrastructureError,
  pipelineAbortControllers,
  pipelineEvents,
  writeHistoryLog,
  type PipelineEventCallback,
} from './pipeline-lifecycle';
import { verifyAndRepairWorkspace } from './repair-coordinator';
import {
  isOllamaModelInstalled,
  prewarmSharedModel,
  resolveAgentModelRoute,
  subscribeModelResidencyEvents,
} from './runtime';
import { runSpecReconciliationGate } from './spec-reconciliation-runner';
import { flushVfsToDisk } from './vfs';

/**
 * Executes or resumes the multi-stage AutoCoder pipeline for a conversation.
 *
 * Acquires or validates a pipeline lease, initializes executive memory and stage
 * ledger state, runs each remaining stage from `startStage` (or `Queen`) through
 * final release, and guarantees cleanup of heartbeats, leases, and resident models.
 *
 * @param conversationId - Target conversation identifier.
 * @param userPrompt - Original or resumed user prompt driving the build.
 * @param onEvent - Callback invoked for immediate attachment status messages.
 * @param signal - Optional caller abort signal checked before pipeline startup.
 * @param startStage - Optional stage name to resume from, skipping earlier stages when valid.
 * @param existingLeaseOwnerId - Pre-acquired lease owner ID when launched via recovery/unowned starter.
 */
export async function runOrchestrator(
  conversationId: string,
  userPrompt: string,
  onEvent: PipelineEventCallback,
  signal?: AbortSignal,
  startStage?: string,
  existingLeaseOwnerId?: string
): Promise<void> {
  abortedBeforeRegistration.delete(conversationId);
  if (signal?.aborted) {
    throw new Error('Pipeline compilation aborted due to client disconnect.');
  }

  // Acquire exclusive pipeline lease unless the caller already claimed ownership
  let leaseOwnerId = existingLeaseOwnerId;
  if (!leaseOwnerId) {
    const lease = await acquirePipelineLease(conversationId);
    if (!lease.acquired) {
      const attachMsg = { type: 'AGENT_LOG', message: 'Reattached to active background compilation loop.' };
      onEvent(attachMsg);
      pipelineEvents.emit(`event:${conversationId}`, attachMsg);
      return;
    }
    leaseOwnerId = lease.ownerId;
  }

  // Handle race where abort arrived while waiting on lease acquisition
  if (abortedBeforeRegistration.has(conversationId)) {
    abortedBeforeRegistration.delete(conversationId);
    await releasePipelineLease(conversationId, leaseOwnerId, 'CANCELLED').catch(() => {});
    return;
  }

  activePipelines.add(conversationId);

  // Register an internal AbortController so heartbeats or external abort calls can stop execution
  const internalController = new AbortController();
  pipelineAbortControllers.set(conversationId, internalController);
  const executionSignal = internalController.signal;

  let finalPipelineState = 'COMPLETED';
  let stopHeartbeat: (() => void) | undefined;
  let activeRunStage: string = startStage || 'Queen';
  let unsubscribeModelEvents: (() => void) | undefined;

  let lastProgressDbSaveTime = 0;
  let cachedRunId: string | null = null;
  let lastPersistenceWarnTime = 0;
  // Rate-limit non-fatal persistence warnings to avoid log flooding during transient DB contention
  const logNonFatalPersistence = (scope: string, err: unknown) => {
    const now = Date.now();
    if (now - lastPersistenceWarnTime >= 5000) {
      lastPersistenceWarnTime = now;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Orchestrator:${scope}] Non-fatal persistence error (${conversationId}):`, msg);
    }
  };
  // Broadcast events immediately to the in-memory bus and persist them asynchronously to SQLite
  const emit: PipelineEventCallback = (event) => {
    pipelineEvents.emit(`event:${conversationId}`, event);

    // Throttle frequent streaming progress events before writing to the DB
    if (event.type === 'AGENT_STREAM_PROGRESS') {
      const now = Date.now();
      if (now - lastProgressDbSaveTime < 2000) return;
      lastProgressDbSaveTime = now;
    }

    const resolveRunId = cachedRunId
      ? Promise.resolve(cachedRunId)
      : prisma.pipelineRun.findUnique({ where: { conversationId }, select: { id: true } }).then((run) => {
          if (run?.id) cachedRunId = run.id;
          return cachedRunId;
        });

    resolveRunId
      .then((resolvedId) => {
        if (resolvedId) {
          return appendPipelineEvent({
            conversationId,
            pipelineRunId: resolvedId,
            eventType: event.type || 'AGENT_LOG',
            stageName: event.agent,
            payload: event,
          });
        }
      })
      .catch((err) => logNonFatalPersistence('appendPipelineEvent', err));
  };

  // Bridge runtime model load/unload/prompt-ingestion notifications onto the conversation event bus
  unsubscribeModelEvents = subscribeModelResidencyEvents((mEvt) => {
    if (mEvt.conversationId && mEvt.conversationId !== conversationId) return;
    const actor = mEvt.agentName || (mEvt.conversationId ? activeRunStage : 'System');
    const label =
      mEvt.phase === 'unloading'
        ? `🔄 Unloading idle model "${mEvt.model}"${mEvt.targetModel ? ` before "${mEvt.targetModel}"` : ''}...`
        : mEvt.phase === 'unloaded'
        ? `💤 Unloaded "${mEvt.model}" from RAM`
        : mEvt.phase === 'evict_failed'
        ? `⚠️ Failed unloading "${mEvt.model}"`
        : mEvt.phase === 'loading'
        ? `⏳ Loading model "${mEvt.model}" for ${actor}...`
        : mEvt.phase === 'ingesting'
        ? `🧠 Ingesting prompt (~${mEvt.promptTokens ?? '?'} tokens${mEvt.elapsedMs ? `, ${(mEvt.elapsedMs / 1000).toFixed(0)}s elapsed` : ''}) on "${mEvt.model}" for ${actor}...`
        : `✅ Model "${mEvt.model}" loaded${mEvt.durationMs && mEvt.durationMs >= 200 ? ` (${(mEvt.durationMs / 1000).toFixed(1)}s)` : ' (resident)'}`;
    pipelineEvents.emit(`event:${conversationId}`, {
      type: 'MODEL_RESIDENCY_EVENT',
      agent: actor,
      message: label,
      data: mEvt,
    });
  });

  try {
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    if (conversation.status === 'Cancelled' || executionSignal.aborted) {
      finalPipelineState = 'CANCELLED';
      return;
    }

    const memoryState = await loadStageMemoryState(conversationId);
    const ledger = new StageLedger(conversationId, memoryState);

    // Gate fresh pipeline runs on software-intent classification before allocating stage work
    if (!startStage) {
      const classification = await classifyIsSoftwareRequest(userPrompt, executionSignal, conversationId);
      if (!classification.isSoftware) {
        finalPipelineState = 'PAUSED';
        emit({
          type: 'PIPELINE_ERROR',
          message: classification.reason || 'This request does not appear to be a software development task.',
        });
        await prisma.conversation.update({
          where: { id: conversationId },
          data: { status: 'Paused' },
        });
        return;
      }
    }

    emit({
      type: 'PIPELINE_START',
      message: startStage
        ? `Resuming AutoCoder Hybrid v2 Pipeline at stage ${startStage}...`
        : 'Starting AutoCoder Hybrid v2 11-Stage Pipeline...',
    });

    // Slice canonical stage graph from startStage onward when resuming
    const STAGES: StageName[] = getCanonicalStageOrder() as StageName[];
    const startIndex = startStage ? STAGES.indexOf(startStage as StageName) : 0;
    const executionStages = startIndex >= 0 ? STAGES.slice(startIndex) : STAGES;
    const firstLlmStage = executionStages.find((s) => AGENT_DEFS[s]?.modelTier !== null) || executionStages[0];

    const pipelineRun = await prisma.pipelineRun.findUnique({ where: { conversationId } });
    const runId = pipelineRun?.id || '';
    if (runId) cachedRunId = runId;

    // Kick off Ollama keep-alive and asynchronously prewarm the first LLM stage's model
    startOllamaKeepAlive();
    if (process.env.MOCK_INFERENCE !== 'true') {
      getLLMConfig()
        .then((cfg) => {
          if (cfg.provider !== 'ollama') return false;
          const firstRoute = resolveAgentModelRoute({
            agentName: firstLlmStage,
            provider: cfg.provider,
            configuredModel: cfg.ollamaModel,
            tierModels:
              cfg.tierRoutingEnabled !== false
                ? { '7B': cfg.ollamaModel7b, '14B': cfg.ollamaModel14b, '30B': cfg.ollamaModel30b }
                : undefined,
            enableTierRouting: cfg.tierRoutingEnabled !== false,
          });
          const startupModel = firstRoute.deterministicOnly
            ? (cfg.tierRoutingEnabled !== false && cfg.ollamaModel7b ? cfg.ollamaModel7b : cfg.ollamaModel)
            : firstRoute.modelTag;
          return prewarmSharedModel({
            modelName: startupModel,
            host: cfg.ollamaHost,
            installedModels: cfg.installedModels,
            autoDownload: true,
            conversationId,
            agentName: firstLlmStage,
          });
        })
        .catch(() => {});
    }

    // Renew lease periodically in the background; abort pipeline if lease ownership is lost
    stopHeartbeat = startLeaseHeartbeat(conversationId, leaseOwnerId, () => {
      internalController.abort();
    });

    let debuggerExecutedInRun = false;

    for (const stageName of executionStages) {
      if (executionSignal.aborted) throw new Error('Pipeline compilation aborted by user.');

      // Persist current stage transition across both Conversation and PipelineRun records
      activeRunStage = stageName;
      await prisma.conversation
        .update({ where: { id: conversationId }, data: { currentStage: stageName } })
        .catch((err) => logNonFatalPersistence('conversation.currentStage', err));

      if (runId) {
        await prisma.pipelineRun
          .update({ where: { id: runId }, data: { currentStage: stageName } })
          .catch((err) => logNonFatalPersistence('pipelineRun.currentStage', err));
      } else {
        await prisma.pipelineRun
          .updateMany({ where: { conversationId }, data: { currentStage: stageName } })
          .catch((err) => logNonFatalPersistence('pipelineRun.updateMany.currentStage', err));
      }

      // Verify this worker still holds the active pipeline lease before executing stage work
      await assertPipelineLease(conversationId, leaseOwnerId);

      // Check whether an accepted artifact with matching upstream fingerprint and contract versions can be reused
      const versionInfo = CONTRACT_VERSIONS[stageName];
      let reusableArtifact = null;
      try {
        const resolvedInputs = await resolveAcceptedStageInputs({
          conversationId,
          pipelineRunId: runId,
          stageName,
        });
        reusableArtifact = await findReusableAcceptedArtifact({
          conversationId,
          stageName,
          pipelineRunId: runId,
          expectedDependencyFingerprint: resolvedInputs.dependencyFingerprint,
          expectedContractVersion: versionInfo.version,
          expectedPromptVersion: versionInfo.promptVersion,
          expectedValidatorVersion: versionInfo.validatorVersion,
        });
      } catch {}

      // Fast-forward unchanged downstream stages on resume, always re-running the requested startStage
      if (reusableArtifact && startStage && stageName !== startStage) {
        emit({
          type: 'AGENT_COMPLETE',
          agent: stageName,
          message: `Stage ${stageName} artifact is fresh and valid. Fast-forwarding to next stage...`,
          data: reusableArtifact.content,
        });
        continue;
      }

      emit({
        type: 'STAGE_START',
        agent: stageName,
        message: `Entering Stage: ${stageName}...`,
      });

      // Tester stage delegates to the deterministic verification & Debugger repair coordinator
      if (stageName === 'Tester') {
        await verifyAndRepairWorkspace(
          conversationId,
          runId,
          async (
            targetStage: string,
            customInput?: string,
            targetFile?: string,
            runtimeOverrides?: { allowedMutationPaths?: string[] }
          ) => {
            if (targetStage === 'Debugger') debuggerExecutedInRun = true;
            const res = await executeContractStage({
              conversationId,
              pipelineRunId: runId,
              stageName: targetStage as StageName,
              userPromptText: userPrompt,
              onEvent: emit,
              ledger,
              leaseOwnerId,
              signal: executionSignal,
              customUserContent: customInput,
              targetFile,
              ...(runtimeOverrides ? { runtimeToolOptions: runtimeOverrides } : {}),
            });
            if (targetStage === 'Debugger') {
              await refreshCoderWorkspaceManifest(conversationId, runId, res.stageExecution.id);
            }
            return res;
          },
          emit,
          { requirePersistedVerification: true }
        );
        await flushVfsToDisk(conversationId);
        continue;
      }

      // Debugger only executes inside Tester/audit repair cycles; record status and flush VFS
      if (stageName === 'Debugger') {
        emit({
          type: 'AGENT_COMPLETE',
          agent: 'Debugger',
          message: debuggerExecutedInRun
            ? 'Stage Debugger completed during repair cycle.'
            : 'Stage Debugger skipped (Tester passed without repair).',
        });
        await flushVfsToDisk(conversationId);
        continue;
      }

      // Execute contract stage inside self-healing throw loop for recoverable validation/contract failures
      const contractResult = await executeWithSelfHealingThrowLoop({
        stageName,
        maxThrowHealRounds: 2,
        allowUpstreamArchitectureRevision: false,
        onEvent: emit,
        onStageRevised: async () => {
          await flushVfsToDisk(conversationId);
        },
        executeStage: (targetStage, customDirective) =>
          executeContractStage({
            conversationId,
            pipelineRunId: runId,
            stageName: targetStage,
            attempt: 1,
            userPromptText: userPrompt,
            onEvent: emit,
            ledger,
            leaseOwnerId,
            signal: executionSignal,
            ...(customDirective ? { customUserContent: customDirective } : {}),
          }),
      });

      // Security and Reviewer stages trigger automated Debugger remediation if actionable findings arise
      let finalStageContent = contractResult.content;
      if (stageName === 'Security' || stageName === 'Reviewer') {
        finalStageContent = await runAuditRemediationLoop({
          conversationId,
          pipelineRunId: runId,
          stageName,
          initialContent: finalStageContent,
          userPrompt,
          ledger,
          leaseOwnerId,
          signal: executionSignal,
          emit,
          onDebuggerExecuted: () => {
            debuggerExecutedInRun = true;
          },
        });
      }

      emit({
        type: 'AGENT_COMPLETE',
        agent: stageName,
        message: `Stage ${stageName} completed successfully.`,
        data: finalStageContent,
      });

      // Best-effort prewarm of the next LLM stage's installed model while flushing VFS to disk
      if (process.env.MOCK_INFERENCE !== 'true') {
        const curIdx = executionStages.indexOf(stageName);
        const nextLlmStage = executionStages
          .slice(curIdx + 1)
          .find((s) => AGENT_DEFS[s]?.modelTier !== null);
        if (nextLlmStage) {
          getLLMConfig()
            .then((cfg) => {
              if (cfg.provider !== 'ollama') return false;
              const nextRoute = resolveAgentModelRoute({
                agentName: nextLlmStage,
                provider: cfg.provider,
                configuredModel: cfg.ollamaModel,
                tierModels:
                  cfg.tierRoutingEnabled !== false
                    ? { '7B': cfg.ollamaModel7b, '14B': cfg.ollamaModel14b, '30B': cfg.ollamaModel30b }
                    : undefined,
                enableTierRouting: cfg.tierRoutingEnabled !== false,
              });
              if (nextRoute.deterministicOnly || !isOllamaModelInstalled(nextRoute.modelTag, cfg.installedModels)) {
                return false;
              }
              return prewarmSharedModel({
                modelName: nextRoute.modelTag,
                host: cfg.ollamaHost,
                installedModels: cfg.installedModels,
                autoDownload: false,
                conversationId,
                agentName: nextLlmStage,
              });
            })
            .catch(() => {});
        }
      }

      await flushVfsToDisk(conversationId);

      // Reconcile backend specs against upstream requirements/architecture after System stage
      if (stageName === 'System') {
        await runSpecReconciliationGate({
          conversationId,
          pipelineRunId: runId,
          userPrompt,
          ledger,
          leaseOwnerId,
          signal: executionSignal,
          emit,
        });
      }

      // Pause after Architect for explicit user sign-off unless qualityGateOverride is enabled
      if (stageName === 'Architect' && !conversation.qualityGateOverride) {
        await prisma.conversation.update({
          where: { id: conversationId },
          data: { status: 'Paused', currentStage: 'Architect' },
        });
        emit({
          type: 'QUALITY_GATE_PAUSE',
          agent: 'Architect',
          message:
            '📐 Architect stage completed. Paused for user approval before continuing to System, Designer, Blueprinter, and Coder stages.',
          data: contractResult.content,
        });
        if (stopHeartbeat) stopHeartbeat();
        return;
      }
    }

    // Run final security/quality gates, launch preview notification, and mark pipeline COMPLETED
    await finalizePipelineRelease({
      conversationId,
      pipelineRunId: runId,
      leaseOwnerId,
      emit,
    });
  } catch (err: any) {
    // Distinguish user/lease cancellation from infrastructure or fatal execution errors
    if (isAbortError(err, executionSignal)) {
      finalPipelineState = 'CANCELLED';
      emit({ type: 'PIPELINE_CANCELLED', message: 'Pipeline execution was cancelled.' });
      await prisma.conversation.update({ where: { id: conversationId }, data: { status: 'Cancelled' } }).catch(() => {});
      await prisma.pipelineRun
        .updateMany({ where: { conversationId }, data: { state: 'CANCELLED', leaseOwner: null, leaseExpiresAt: null } })
        .catch(() => {});
      return;
    }

    console.error(`Pipeline error in conversation ${conversationId}:`, err);
    await flushVfsToDisk(conversationId).catch(() => {});

    await writeHistoryLog(
      conversationId,
      'Pipeline',
      'Failed',
      `Pipeline Execution Failed: ${err.message}`
    ).catch(() => {});

    // Pause cleanly on transient LLM/network outages so the run can resume later
    if (isInfrastructureError(err)) {
      finalPipelineState = 'PAUSED';
      await handleInfrastructurePause(conversationId, emit, err.message);
      return;
    }

    // Pause at Architect when Blueprinter discovers a required file missing from approved architecture.md
    if (typeof err?.message === 'string' && err.message.includes('ARCHITECTURE_REVISION_REQUIRED')) {
      finalPipelineState = 'PAUSED';
      await prisma.conversation
        .update({ where: { id: conversationId }, data: { status: 'Paused', currentStage: 'Architect' } })
        .catch(() => {});
      emit({
        type: 'ARCHITECTURE_REVISION_REQUIRED',
        agent: 'Blueprinter',
        message: `📐 Pipeline paused: Blueprint requires a file absent from the approved architecture (${err.message}). Please review and approve an architecture revision rather than silently modifying approved architecture.md.`,
      });
      return;
    }

    emit({ type: 'PIPELINE_ERROR', message: `Pipeline Execution Failed: ${err.message}` });
    await prisma.conversation.update({ where: { id: conversationId }, data: { status: 'Failed' } }).catch(() => {});
    finalPipelineState = 'FAILED';
  } finally {
    // Tear down listeners, heartbeat, keep-alive, active registry, lease, and idle Ollama models
    if (unsubscribeModelEvents) unsubscribeModelEvents();
    if (stopHeartbeat) stopHeartbeat();
    stopOllamaKeepAlive();
    pipelineAbortControllers.delete(conversationId);
    if (finalPipelineState !== 'CANCELLED') {
      await flushVfsToDisk(conversationId).catch(() => {});
    }
    activePipelines.delete(conversationId);
    if (leaseOwnerId) {
      await releasePipelineLease(conversationId, leaseOwnerId, finalPipelineState).catch(() => {});
    }
    if (activePipelines.size === 0 && process.env.MOCK_INFERENCE !== 'true') {
      import('./runtime/model-runtime')
        .then(async ({ unloadAllResidentModels }) => {
          const cfg = await getLLMConfig();
          if (cfg.provider === 'ollama') {
            await unloadAllResidentModels({ host: cfg.ollamaHost, conversationId });
          }
        })
        .catch(() => {});
    }
  }
}
