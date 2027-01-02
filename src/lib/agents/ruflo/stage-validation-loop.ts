/**
 * @fileoverview Bounded generation-and-validation retry loop for Ruflo pipeline stages.
 * Dispatches stage execution (Coder, Tester, Audit, Incremental Document Patch, or
 * standard LLM), runs multi-layer acceptance and preflight validation, applies
 * deterministic self-healing repairs, tracks failure memory and dependency preservation,
 * and fails closed when `MAX_STAGE_ATTEMPTS` is exhausted.
 */

import { prisma } from '../../db';
import { runAgent, type RunAgentRuntimeOptions } from './agent-runner';
import {
  attemptDeterministicDocumentRepair,
  ContractFailureMemory,
  loadPriorStageFailures,
} from './contract-self-healer';
import { runFourLayerPreFlightValidation, runStageSelfCheck } from './contracts/evidence-validator';
import { createContentHash } from './contracts/fingerprints';
import {
  isValidBaselineDraft,
  runIncrementalDocumentPatch,
  shouldAttemptIncrementalBaselinePatch,
} from './contracts/incremental-patch-runner';
import type { StageContract, StageName } from './contracts/registry';
import {
  classifyValidationFailures,
  computeChangedSections,
  evaluateValidationDependencies,
  recordArtifactRevision,
  type DependencyCheckId,
  type DependencyCheckStatus,
} from './contracts/validation-integrity';
import type { StageLedger } from './memory';
import { appendPipelineEvent } from './pipeline-events';
import type { PipelineEventCallback } from './pipeline-event-bus';
import { buildAuditStageContext } from './stage-runners/audit-context-builder';
import { runCoderStage } from './stage-runners/coder-stage-runner';
import { validateStageCandidate } from './stage-acceptance';
import { computeWorkspaceFingerprint, runDeterministicTesterReport } from './verification-loop';
import { listAllVirtualFileRecords, loadAuthorizedFileSet, readVirtualFile } from './vfs';
import { isControlPlaneArtifact, normalizeProjectPath } from './workspace-policy';

/**
 * Parameters required to execute `runStageValidationLoop` for a stage invocation.
 */
export interface StageValidationLoopParams {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  stageName: StageName;
  attempt: number;
  contract: StageContract;
  resolvedInputs: Record<string, string>;
  userPromptText: string;
  customUserContent?: string;
  targetFile?: string;
  ledger: StageLedger;
  onEvent: PipelineEventCallback;
  signal?: AbortSignal;
  runtimeToolOptions?: Partial<RunAgentRuntimeOptions>;
}

/**
 * Verified candidate output and provenance metrics produced by `runStageValidationLoop`.
 */
export interface StageValidationLoopResult {
  candidateContent: string;
  contentHash: string;
  workspaceHash: string;
  candidateDurationMs: number;
  candidateEstimatedTokens: number;
  candidateModelTag: string;
  candidateAttemptUsed: number;
}

/**
 * Generates stage candidate output (Coder, Tester, Audit, Incremental Patch, or standard LLM),
 * executes multi-layer deterministic validation, runs deterministic auto-repair, and iterates up
 * to MAX_STAGE_ATTEMPTS before failing closed.
 */
export async function runStageValidationLoop(
  params: StageValidationLoopParams
): Promise<StageValidationLoopResult> {
  const {
    conversationId,
    pipelineRunId,
    stageExecutionId,
    stageName,
    attempt,
    contract,
    resolvedInputs,
    userPromptText,
    customUserContent,
    targetFile,
    ledger,
    onEvent,
    signal,
    runtimeToolOptions,
  } = params;

  let candidateContent = '';
  let candidateDurationMs = 0;
  let candidateEstimatedTokens = 0;
  let candidateModelTag = 'deterministic';
  let candidateAttemptUsed = attempt;
  let currentWorkspaceHash = await computeWorkspaceFingerprint(conversationId);
  const MAX_STAGE_ATTEMPTS = 3;
  let validationResult: Awaited<ReturnType<typeof validateStageCandidate>> | null = null;
  let contentHash = '';
  let previousCandidateContent = '';
  const previouslyPassedChecks = new Set<DependencyCheckId>();
  const previousDepStatus: Partial<Record<DependencyCheckId, DependencyCheckStatus>> = {};

  const failureMemory = new ContractFailureMemory();
  const priorFailures = await loadPriorStageFailures(pipelineRunId, stageName);
  if (priorFailures.length > 0) {
    failureMemory.recordFailure(0, 'PRIOR_EXECUTION', priorFailures);
  }
  let retryFeedback =
    priorFailures.length > 0 ? failureMemory.buildRetryFeedback(stageName, priorFailures) : '';

  for (let genAttempt = 1; genAttempt <= MAX_STAGE_ATTEMPTS; genAttempt++) {
    if (signal?.aborted) {
      throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
    }

    const rawCustomUserContent = customUserContent || '';

    // Route stage execution: Coder -> Tester -> Audit stages -> Incremental patch / standard LLM
    if (stageName === 'Coder') {
      const coderRes = await runCoderStage({
        conversationId,
        pipelineRunId,
        stageExecutionId,
        userPromptText,
        genAttempt,
        rawCustomUserContent,
        retryFeedback,
        targetFile,
        blueprintInput: resolvedInputs['blueprint.md'],
        architectureInput: resolvedInputs['architecture.md'],
        ledger,
        onEvent,
        signal,
        runtimeToolOptions,
      });
      candidateContent = coderRes.manifestJson;
      currentWorkspaceHash = coderRes.workspaceHash;
    } else if (stageName === 'Tester') {
      const reportRes = await runDeterministicTesterReport({
        conversationId,
        pipelineRunId,
        stageExecutionId,
        cycle: attempt,
      });
      candidateContent = reportRes.content;
      currentWorkspaceHash = reportRes.workspaceHash;
    } else if (stageName === 'Debugger' || stageName === 'Security' || stageName === 'Reviewer') {
      const auditCtx = await buildAuditStageContext({
        conversationId,
        pipelineRunId,
        stageName,
        rawCustomUserContent,
      });
      currentWorkspaceHash = auditCtx.workspaceHash;

      const narrowedAuditPaths =
        runtimeToolOptions?.allowedMutationPaths && auditCtx.allowedMutationPaths
          ? auditCtx.allowedMutationPaths.filter((p) =>
              runtimeToolOptions.allowedMutationPaths!.some((r) => r.toLowerCase() === p.toLowerCase())
            )
          : runtimeToolOptions?.allowedMutationPaths ?? auditCtx.allowedMutationPaths;

      const agentResult = await runAgent(
        conversationId,
        stageName,
        userPromptText,
        onEvent,
        ledger,
        genAttempt,
        auditCtx.promptContext,
        signal,
        retryFeedback || undefined,
        targetFile,
        false,
        {
          ...runtimeToolOptions,
          pipelineRunId,
          stageExecutionId,
          bufferVfsWrites: true,
          ...(narrowedAuditPaths ? { allowedMutationPaths: narrowedAuditPaths } : {}),
        }
      );
      if (
        stageName === 'Debugger' &&
        Array.isArray(agentResult?.mutatedFiles) &&
        agentResult.mutatedFiles.length > 0
      ) {
        currentWorkspaceHash = await computeWorkspaceFingerprint(conversationId);
      }
      candidateContent = agentResult?.content || '';
      candidateDurationMs = agentResult?.durationMs ?? 0;
      candidateEstimatedTokens = agentResult?.estimatedTokens ?? Math.round(candidateContent.length / 4);
      candidateModelTag = agentResult?.model ?? candidateModelTag;
      candidateAttemptUsed = agentResult?.attempt ?? genAttempt;
    } else {
      const artifactName = contract.outputArtifact.name;
      const canAttemptOuterPatch = shouldAttemptIncrementalBaselinePatch({
        stageName,
        artifactName,
        genAttempt,
        stageAttempt: attempt,
        retryFeedback,
        customUserContent,
      });
      let outerPatched = false;

      if (canAttemptOuterPatch && artifactName) {
        const existingBaseline = isValidBaselineDraft(previousCandidateContent)
          ? previousCandidateContent
          : await readVirtualFile(conversationId, artifactName).catch(() => null);
        if (isValidBaselineDraft(existingBaseline)) {
          const patchDirectives =
            retryFeedback?.trim() ||
            customUserContent?.trim() ||
            'Revise only the sections that had contract or validation failures; preserve all already-valid sections intact.';
          onEvent({
            type: 'AGENT_LOG',
            agent: stageName,
            message: `🔧 Reusing existing ${artifactName} (${existingBaseline.length} chars) via targeted incremental patch on attempt ${genAttempt}...`,
          });
          const patchRes = await runIncrementalDocumentPatch({
            conversationId,
            pipelineRunId,
            stageExecutionId,
            stageName,
            artifactName,
            attempt: genAttempt,
            baselineDraft: existingBaseline,
            directives: patchDirectives,
            upstreamInputs: resolvedInputs,
            userPromptText,
            onEvent,
            ledger,
            signal,
            targetFile,
            runtimeToolOptions,
            currentWorkspaceHash,
            validateMerged: false,
          });
          if (patchRes.patched) {
            candidateContent = patchRes.content;
            outerPatched = true;
          }
        }
      }

      if (!outerPatched) {
        const agentResult = await runAgent(
          conversationId,
          stageName,
          userPromptText,
          onEvent,
          ledger,
          genAttempt,
          rawCustomUserContent || undefined,
          signal,
          retryFeedback || undefined,
          targetFile,
          false,
          {
            ...runtimeToolOptions,
            pipelineRunId,
            stageExecutionId,
            bufferVfsWrites: true,
          }
        );
        candidateContent = agentResult?.content || '';
        candidateDurationMs = agentResult?.durationMs ?? 0;
        candidateEstimatedTokens = agentResult?.estimatedTokens ?? Math.round(candidateContent.length / 4);
        candidateModelTag = agentResult?.model ?? candidateModelTag;
        candidateAttemptUsed = agentResult?.attempt ?? genAttempt;
      }
    }

    contentHash = createContentHash(candidateContent);

    await prisma.stageExecution.update({
      where: { id: stageExecutionId },
      data: { state: 'VALIDATING', candidateHash: contentHash },
    });

    await appendPipelineEvent({
      conversationId,
      pipelineRunId,
      eventType: 'CANDIDATE_GENERATED',
      stageName,
      payload: { contentHash, stageExecutionId, attempt: genAttempt },
    });

    let authorizedForEvidence: Awaited<ReturnType<typeof loadAuthorizedFileSet>> | undefined;
    try {
      authorizedForEvidence = await loadAuthorizedFileSet(conversationId, pipelineRunId);
    } catch {}

    let workspaceFilesForEvidence: Record<string, string> | undefined;
    if (stageName === 'Security' || stageName === 'Reviewer' || stageName === 'Debugger') {
      try {
        const vfsRecords = await listAllVirtualFileRecords(conversationId);
        workspaceFilesForEvidence = {};
        for (const vf of vfsRecords) {
          const norm = normalizeProjectPath(vf.filePath);
          if (!isControlPlaneArtifact(norm)) {
            workspaceFilesForEvidence[norm] = vf.content || '';
          }
        }
      } catch {}
    }

    const evidencePayload = {
      currentWorkspaceHash,
      authorized: authorizedForEvidence,
      ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
    };

    const selfCheck = runStageSelfCheck({
      stageName,
      content: candidateContent,
      availableArtifacts: resolvedInputs,
    });

    const preFlight = await runFourLayerPreFlightValidation({
      conversationId,
      pipelineRunId,
      stageName,
      artifactName: contract.outputArtifact.name,
      artifactVersion: attempt,
      candidateContent,
      contentHash,
      upstreamContext: resolvedInputs,
      evidence: evidencePayload,
    }).catch(() => null);

    validationResult = await validateStageCandidate({
      conversationId,
      pipelineRunId,
      candidate: {
        stage: stageName,
        executionId: stageExecutionId,
        attempt,
        content: candidateContent,
        contentHash,
        generatedAt: new Date(),
      },
      upstreamContext: resolvedInputs,
      evidence: evidencePayload,
    });
    if (!selfCheck.complete && !validationResult.accepted && preFlight && preFlight.allErrors.length > 0) {
      validationResult.errors = Array.from(new Set([...validationResult.errors]));
    }

    if (validationResult.semantic) {
      const sem = validationResult.semantic;
      appendPipelineEvent({
        conversationId,
        pipelineRunId,
        eventType: 'RAID_ACCEPTANCE_EVALUATED',
        stageName,
        payload: {
          stageName,
          attempt,
          status: sem.status,
          assumptionsCount: sem.assumptions.length,
          assumptions: sem.assumptions.slice(0, 5).map((a: { text: string }) => a.text),
          unresolvedQuestionsCount: sem.unresolvedQuestions.length,
          unresolvedQuestions: sem.unresolvedQuestions.slice(0, 5),
          evidenceRefsCount: sem.evidenceRefs.length,
        },
      }).catch(() => {});
    }

    const changedSections = previousCandidateContent
      ? computeChangedSections(previousCandidateContent, candidateContent)
      : undefined;

    if (validationResult.accepted) {
      const depEval = evaluateValidationDependencies({
        errors: [],
        changedSections,
        previousStatus: previousDepStatus,
      });
      await recordArtifactRevision({
        conversationId,
        pipelineRunId,
        stageName,
        artifactName: contract.outputArtifact.name,
        content: candidateContent,
        previousContent: previousCandidateContent || undefined,
        errorsBefore: failureMemory.getAllUniqueErrors(),
        errorsAfter: [],
        dependencyStatus: depEval,
        responsibleAgent: stageName,
        verificationEvidence: `Stage validation accepted on attempt ${genAttempt} (preserved=${depEval.preservedChecks.join(',') || 'none'})`,
      }).catch(() => {});
      break;
    }

    // Attempt deterministic contract self-healing before burning another LLM retry
    const repairAttempt = attemptDeterministicDocumentRepair({
      stageName,
      candidateContent,
      errors: validationResult.errors,
    });

    if (repairAttempt.repaired) {
      const repairedHash = createContentHash(repairAttempt.content);
      const revalidation = await validateStageCandidate({
        conversationId,
        pipelineRunId,
        candidate: {
          stage: stageName,
          executionId: stageExecutionId,
          attempt,
          content: repairAttempt.content,
          contentHash: repairedHash,
          generatedAt: new Date(),
        },
        upstreamContext: resolvedInputs,
        evidence: evidencePayload,
      });

      if (revalidation.accepted) {
        const preRepairContent = candidateContent;
        candidateContent = repairAttempt.content;
        contentHash = repairedHash;
        validationResult = revalidation;
        const repairDepEval = evaluateValidationDependencies({
          errors: [],
          changedSections: computeChangedSections(preRepairContent, candidateContent),
          previousStatus: previousDepStatus,
        });
        await recordArtifactRevision({
          conversationId,
          pipelineRunId,
          stageName,
          artifactName: contract.outputArtifact.name,
          content: candidateContent,
          previousContent: preRepairContent,
          errorsBefore: failureMemory.getAllUniqueErrors(),
          errorsAfter: [],
          dependencyStatus: repairDepEval,
          responsibleAgent: stageName,
          verificationEvidence: `Deterministically repaired: ${repairAttempt.appliedFixes.join('; ')}`,
        }).catch(() => {});
        onEvent({
          type: 'AGENT_LOG',
          agent: stageName,
          message: `🩹 [Self-Heal] Deterministically repaired ${stageName} contract issue(s): ${repairAttempt.appliedFixes.join('; ')}`,
          data: { appliedFixes: repairAttempt.appliedFixes },
        });
        break;
      }

      if (revalidation.errors.length <= validationResult.errors.length) {
        candidateContent = repairAttempt.content;
        contentHash = repairedHash;
        validationResult = revalidation;
      }
    }

    const attemptClassifications = classifyValidationFailures({
      stageName,
      errors: validationResult.errors,
      candidateContent,
      upstreamArtifacts: resolvedInputs,
      previouslyPassedChecks: Array.from(previouslyPassedChecks),
    });
    const attemptDepEval = evaluateValidationDependencies({
      errors: validationResult.errors,
      changedSections,
      previousStatus: previousDepStatus,
    });

    for (const [depId, depState] of Object.entries(attemptDepEval.nodes) as Array<
      [DependencyCheckId, { status: DependencyCheckStatus }]
    >) {
      if (depState.status === 'PASSED' || depState.status === 'PRESERVED') {
        previouslyPassedChecks.add(depId);
      }
      previousDepStatus[depId] = depState.status;
    }

    if (stageName === 'Tester') {
      break;
    }

    await recordArtifactRevision({
      conversationId,
      pipelineRunId,
      stageName,
      artifactName: contract.outputArtifact.name,
      content: candidateContent,
      previousContent: previousCandidateContent || undefined,
      errorsBefore: failureMemory.getAllUniqueErrors(),
      errorsAfter: validationResult.errors,
      classifications: attemptClassifications,
      dependencyStatus: attemptDepEval,
      responsibleAgent: stageName,
      noOpChange: Boolean(previousCandidateContent && previousCandidateContent === candidateContent),
    }).catch(() => {});

    previousCandidateContent = candidateContent;
    failureMemory.recordFailure(genAttempt, 'CANDIDATE', validationResult.errors, candidateContent);
    retryFeedback = failureMemory.buildRetryFeedback(stageName, validationResult.errors);

    if (genAttempt < MAX_STAGE_ATTEMPTS) {
      onEvent({
        type: 'VALIDATION_RETRY',
        agent: stageName,
        message: `Contract validation retry approved for attempt ${genAttempt + 1}/${MAX_STAGE_ATTEMPTS}.`,
        data: {
          errors: validationResult.errors,
          accumulatedErrors: failureMemory.getAllUniqueErrors(),
        },
      });
    }
  }

  // Fail closed: record FAILED StageExecution, GateDecision, and VALIDATION_FAILED event
  if (!validationResult?.accepted) {
    const errors = validationResult?.errors || ['Unknown stage validation failure'];
    const errMessage = errors.join('; ');
    await prisma.stageExecution.update({
      where: { id: stageExecutionId },
      data: {
        state: 'FAILED',
        validationErrors: errMessage,
        completedAt: new Date(),
      },
    });

    const requiresArchRevision =
      stageName === 'Blueprinter' &&
      errors.some((e: string) => e.includes('ARCHITECTURE_REVISION_REQUIRED'));

    await prisma.gateDecision.create({
      data: {
        conversationId,
        pipelineRunId,
        stageName,
        gateName: requiresArchRevision ? 'ARCHITECTURE_REVISION_REQUIRED' : 'STAGE_VALIDATION',
        decision: 'FAIL',
        actor: 'SYSTEM',
        reason: errMessage,
      },
    });

    await appendPipelineEvent({
      conversationId,
      pipelineRunId,
      eventType: 'VALIDATION_FAILED',
      stageName,
      payload: { errors, stageExecutionId },
    });

    throw new Error(`Stage validation failed for ${stageName}: ${errMessage}`);
  }

  return {
    candidateContent,
    contentHash,
    workspaceHash: currentWorkspaceHash,
    candidateDurationMs,
    candidateEstimatedTokens,
    candidateModelTag,
    candidateAttemptUsed,
  };
}
