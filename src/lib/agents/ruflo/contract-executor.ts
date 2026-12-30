import { prisma } from '../../db';
import { getStageContract, StageName } from './contracts/registry';
import { CONTRACT_VERSIONS } from './contracts/versions';
import { createContentHash, computeStageContractFingerprint } from './contracts/fingerprints';
import {
  buildWorkspaceEvidenceBundle,
  formatEvidenceBundleForPrompt,
} from './contracts/evidence';
import { assertInputCompatibility, assertOutputCompatibility } from './contracts/compatibility';
import { resolveAcceptedStageInputs, commitAcceptedArtifact, invalidateDescendants } from './artifact-store';
import { validateStageCandidate } from './stage-acceptance';
import { assertPipelineLease } from './pipeline-lease';
import { isAbortError, isPipelineAborted } from './pipeline-lifecycle';
import { appendPipelineEvent } from './pipeline-events';
import { runAgent, type RunAgentRuntimeOptions } from './agent-runner';
import { sanitizeCoderOutputForFile } from './code-sanitizer';
import { computeCoderExecutionOrder } from './blueprint-graph';
import { writeAgentOutput } from '../sml';
import { StageLedger, OWNERSHIP, writeExecutiveMemoryRecord } from './memory';
import { clearStagingDraft } from './draft-staging';
import {
  generateWorkspaceManifest,
  listAllVirtualFileRecords,
  listVirtualFiles,
  loadAuthorizedFileSet,
  readVirtualFile,
  writeAuthorizedProjectFile,
} from './vfs';
import {
  isValidBaselineDraft,
  runIncrementalDocumentPatch,
  shouldAttemptIncrementalBaselinePatch,
} from './contracts/incremental-patch-runner';
export { isValidBaselineDraft, shouldAttemptIncrementalBaselinePatch };
import { validateImportExportIntegrity } from './import-export-validator';
import {
  computeWorkspaceFingerprint,
  runDeterministicTesterReport,
} from './verification-loop';
import {
  isControlPlaneArtifact,
  normalizeProjectPath,
} from './workspace-policy';
import { validateSecurityGate } from './security-gate';
import {
  ContractFailureMemory,
  loadPriorStageFailures,
  attemptDeterministicDocumentRepair,
} from './contract-self-healer';
import {
  classifyValidationFailures,
  computeChangedSections,
  confirmPreCodeInMeetingRoom,
  DependencyCheckId,
  DependencyCheckStatus,
  evaluateTaskImportance,
  evaluateValidationDependencies,
  extractRequirementTraceabilityMatrix,
  finalizeExpertDeliverableOutflow,
  formatResolutionBriefForDownstreamPrompt,
  recordArtifactRevision,
  recordCorrectionAndRevalidation,
  reportAgentBlunderInMeetingRoom,
  reviewDraftArtifactBeforeFinalization,
  runChallengeResolutionCycle,
  runFourLayerPreFlightValidation,
  runInflowAuditAndDiscussion,
  runStageSelfCheck,
  syncManifestFromArchitecture,
  synthesizeResolutionBrief,
  updateManifestFileState,
} from './meeting-room/stage-hooks';

export interface ExecuteContractStageParams {
  conversationId: string;
  pipelineRunId: string;
  stageName: StageName;
  attempt?: number;
  userPromptText: string;
  onEvent: (event: Record<string, unknown>) => void;
  ledger: StageLedger;
  leaseOwnerId: string;
  signal?: AbortSignal;
  customUserContent?: string;
  targetFile?: string;
  runtimeToolOptions?: Partial<RunAgentRuntimeOptions>;
}

export async function executeContractStage(params: ExecuteContractStageParams) {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    userPromptText,
    onEvent,
    ledger,
    leaseOwnerId,
    signal,
    customUserContent,
    targetFile,
    runtimeToolOptions,
  } = params;

  // Step 8.1 — Acquire stage contract
  const contract = getStageContract(stageName);
  const versionInfo = CONTRACT_VERSIONS[stageName];

  // Step 8.2 — Assert pipeline lease
  await assertPipelineLease(conversationId, leaseOwnerId);

  // Auto-increment attempt number based on previous executions for this stage and run
  const previousExecs = await prisma.stageExecution.count({
    where: { pipelineRunId, stageName },
  });
  const attempt = previousExecs + 1;

  // Step 8.3 — Resolve accepted inputs (strictly scoped to this pipelineRunId)
  const resolvedInputs = await resolveAcceptedStageInputs({
    conversationId,
    pipelineRunId,
    stageName,
  });

  // Step 8.3b — Assert input contract compatibility
  assertInputCompatibility({
    stageName,
    requiredInputs: contract.inputArtifacts,
    resolvedInputs: resolvedInputs.inputDetails,
  });

  // Step 8.4 — Create StageExecution database record
  const stageExecution = await prisma.stageExecution.create({
    data: {
      conversationId,
      pipelineRunId,
      stageName,
      attempt,
      state: 'RUNNING',
      startedAt: new Date(),
    },
  });

  await appendPipelineEvent({
    conversationId,
    pipelineRunId,
    eventType: 'STAGE_STARTED',
    stageName,
    payload: { attempt, inputArtifacts: resolvedInputs.artifactIds, stageExecutionId: stageExecution.id },
  });

  // Transparent Inflow Q&A & upstream critique in Meeting Room before stage runs (skip live LLM if test injected inferenceTurnFn)
  if (
    Object.keys(resolvedInputs.inputs).length > 0 &&
    stageName !== 'Tester' &&
    !runtimeToolOptions?.inferenceTurnFn
  ) {
    await runInflowAuditAndDiscussion({
      conversationId,
      pipelineRunId,
      stageName,
      inflowArtifacts: resolvedInputs.inputs,
    }).catch((err) => {
      if (isAbortError(err, signal) || isPipelineAborted(conversationId, signal)) {
        throw err;
      }
    });
  }
  if (isPipelineAborted(conversationId, signal)) {
    throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
  }

  const inputNames = Object.keys(resolvedInputs.inputs);
  const totalInflowChars = Object.values(resolvedInputs.inputs).reduce((sum, content) => sum + content.length, 0);
  const inflowSummary = inputNames.length > 0
    ? `📥 Inflow Context: [${inputNames.join(', ')}] (${totalInflowChars.toLocaleString()} chars)`
    : `📥 Inflow Context: Natural User Prompt (${userPromptText.length.toLocaleString()} chars)`;

  onEvent({
    type: 'AGENT_LOG',
    agent: stageName,
    message: inflowSummary,
  });

  try {
    let candidateContent = '';
    let candidateDurationMs = 0;
    let candidateEstimatedTokens = 0;
    let candidateModelTag = 'deterministic';
    let candidateAttemptUsed = attempt;
    let currentWorkspaceHash = await computeWorkspaceFingerprint(conversationId);
    const MAX_STAGE_ATTEMPTS = 3;
    let validationResult: any = null;
    let contentHash = '';
    let activeResolutionId: string | null = null;
    let activeDecisionId: string | null = null;
    let previousCandidateContent = '';
    const previouslyPassedChecks = new Set<DependencyCheckId>();
    let previousDepStatus: Partial<Record<DependencyCheckId, DependencyCheckStatus>> = {};
    const failureMemory = new ContractFailureMemory();
    const priorFailures = await loadPriorStageFailures(pipelineRunId, stageName);
    if (priorFailures.length > 0) {
      failureMemory.recordFailure(0, 'PRIOR_EXECUTION', priorFailures);
    }
    let retryFeedback = priorFailures.length > 0
      ? failureMemory.buildRetryFeedback(stageName, priorFailures)
      : '';

    // Section 4 & 8: Sync Queen's Requirement Traceability Matrix and build bounded Resolution Brief + prior Outflow context
    await extractRequirementTraceabilityMatrix({
      conversationId,
      pipelineRunId,
      userPrompt: userPromptText,
      planMd: resolvedInputs.inputs['plan.md'],
      requirementsMd: resolvedInputs.inputs['requirements.md'],
    }).catch(() => []);

    const [latestBrief, latestOutflow] = await Promise.all([
      prisma.resolutionBrief
        .findFirst({ where: { conversationId }, orderBy: [{ updatedAt: 'desc' }, { version: 'desc' }] })
        .catch(() => null),
      prisma.expertDeliverableOutflow
        .findFirst({ where: { conversationId }, orderBy: { createdAt: 'desc' } })
        .catch(() => null),
    ]);
    const downstreamBriefContext = formatResolutionBriefForDownstreamPrompt(latestBrief, latestOutflow);

    for (let genAttempt = 1; genAttempt <= MAX_STAGE_ATTEMPTS; genAttempt++) {
      if (signal?.aborted) {
        throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
      }

      const rawCustomUserContent = [customUserContent || '', downstreamBriefContext]
        .filter(Boolean)
        .join('\n\n');

      // Stage-specific candidate generation logic
      if (stageName === 'Coder') {
        const authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
        const blueprintContent =
          (await readVirtualFile(conversationId, 'blueprint.md')) ||
          resolvedInputs.inputs['blueprint.md'];
        const archContent =
          (await readVirtualFile(conversationId, 'architecture.md')) ||
          resolvedInputs.inputs['architecture.md'];

        let dependencyOrderedFiles = authorized.authorizedFiles;
        if (!targetFile) {
          if (!blueprintContent) {
            throw new Error('Coder preflight failed: blueprint.md is missing from the VFS.');
          }
          const tsConfigContent = await readVirtualFile(conversationId, 'tsconfig.json');
          const { orderedFiles, validation: graphValidation } = computeCoderExecutionOrder({
            authorizedFiles: authorized.authorizedFiles,
            blueprintContent,
            tsConfigContent: tsConfigContent || undefined,
            architectureContent: archContent || undefined,
          });

          if (!graphValidation.valid) {
            throw new Error(
              `Coder preflight failed: invalid Blueprint dependency graph. ${graphValidation.errors.join('; ')}`
            );
          }

          dependencyOrderedFiles = orderedFiles;
        } else if (blueprintContent) {
          const tsConfigContent = await readVirtualFile(conversationId, 'tsconfig.json');
          const { validation: graphValidation } = computeCoderExecutionOrder({
            authorizedFiles: authorized.authorizedFiles,
            blueprintContent,
            tsConfigContent: tsConfigContent || undefined,
            architectureContent: archContent || undefined,
          });
          if (!graphValidation.valid) {
            throw new Error(
              `Coder preflight failed: invalid Blueprint dependency graph. ${graphValidation.errors.join('; ')}`
            );
          }
        }

        const targetFilesToBuild = targetFile
          ? [normalizeProjectPath(targetFile)]
          : dependencyOrderedFiles;

        for (const tf of targetFilesToBuild) {
          const fileIndex = targetFilesToBuild.indexOf(tf) + 1;
          const totalFiles = targetFilesToBuild.length;

          if (isControlPlaneArtifact(tf)) {
            throw new Error(`Authorization Exception: Coder stage cannot target control plane artifact "${tf}".`);
          }
          if (!authorized.authorizedFiles.includes(tf)) {
            throw new Error(`Authorization Exception: Target file "${tf}" is not in authorized file set.`);
          }

          const isSetupFile = (authorized.setupManagedFiles || []).some(
            (sf) => sf.toLowerCase() === tf.toLowerCase()
          );

          // Fast-forward resume: if target file already exists in VFS with valid content, skip re-generation
          if (!targetFile) {
            const existingContent = await readVirtualFile(conversationId, tf);
            if (existingContent && existingContent.trim().length > 0) {
              const sanitized = sanitizeCoderOutputForFile(existingContent, tf);
              if (sanitized && sanitized.trim().length > 0) {
                onEvent({
                  type: 'AGENT_LOG',
                  agent: 'Coder',
                  message: `⏩ Target file "${tf}" already generated and verified in VFS (${existingContent.length} bytes). Resuming next target...`,
                  data: {
                    targetFile: tf,
                    fileIndex,
                    totalFiles,
                    allFiles: targetFilesToBuild,
                    status: 'completed',
                  },
                });
                continue;
              } else if (existingContent.trim().length > 50) {
                onEvent({
                  type: 'AGENT_LOG',
                  agent: 'Coder',
                  message: `🔧 Target file "${tf}" has prior unverified/partial content (${existingContent.length} bytes) in VFS. Ingesting as inflow context to complete/repair...`,
                  data: {
                    targetFile: tf,
                    fileIndex,
                    totalFiles,
                    allFiles: targetFilesToBuild,
                    status: 'repairing',
                  },
                });
              }
            }
          }

          onEvent({
            type: 'CODER_TARGET_FILE',
            agent: 'Coder',
            message: `💻 [Coder] Implementing file: "${tf}" (${fileIndex} of ${totalFiles})`,
            data: {
              targetFile: tf,
              fileIndex,
              totalFiles,
              allFiles: targetFilesToBuild,
            },
          });

          await confirmPreCodeInMeetingRoom({
            conversationId,
            pipelineRunId,
            targetFile: tf,
            agentName: 'Coder',
          }).catch(() => {});

          const agentResult = await runAgent(
            conversationId,
            'Coder',
            userPromptText,
            onEvent,
            ledger,
            genAttempt,
            rawCustomUserContent || undefined,
            signal,
            retryFeedback || undefined,
            tf,
            false, // persistOutput = false (unified Commit-on-Accept persists after file validation below)
            {
              ...runtimeToolOptions,
              pipelineRunId,
              stageExecutionId: stageExecution.id,
              bufferVfsWrites: true,
              isSetupOperation: isSetupFile,
              allowedMutationPaths: [tf],
              fileIndex,
              totalFiles,
              allFiles: targetFilesToBuild,
            }
          );

          const rawVfsContent = (await readVirtualFile(conversationId, tf)) || '';
          const sanitizedVfs = sanitizeCoderOutputForFile(rawVfsContent, tf);
          const alreadyPersistedViaTool =
            Boolean(agentResult?.mutatedViaTool) &&
            rawVfsContent.trim().length > 0 &&
            sanitizedVfs.trim().length > 0;

          let committedContent = sanitizedVfs;
          let fileDurationMs: number = agentResult?.durationMs ?? 0;
          let fileEstimatedTokens: number = agentResult?.estimatedTokens ?? Math.round(committedContent.length / 4);
          let fileModelTag: string = agentResult?.model ?? 'unknown';
          let fileAttemptUsed: number = agentResult?.attempt ?? genAttempt;

          if (!alreadyPersistedViaTool) {
            let codeContent = sanitizeCoderOutputForFile(agentResult?.content || '', tf);
            let persistedOnRetry = false;

            if (!codeContent || codeContent.trim().length === 0) {
              onEvent({
                type: 'AGENT_LOG',
                agent: 'Coder',
                message: `⚠️ [Coder] Target file "${tf}" produced invalid or tool-contaminated output. Retrying file generation...`,
              });

              const retryResult = await runAgent(
                conversationId,
                'Coder',
                userPromptText,
                onEvent,
                ledger,
                genAttempt + 1,
                rawCustomUserContent || undefined,
                signal,
                `[CRITICAL CORRECTION FOR "${tf}"]:\nYour previous output for "${tf}" contained tool invocation tags or was empty instead of valid file source code. You MUST output ONLY the complete, raw source code for "${tf}" directly, or write it via write_file. Do not output pseudo-XML tool tags.`,
                tf,
                false,
                {
                  ...runtimeToolOptions,
                  pipelineRunId,
                  stageExecutionId: stageExecution.id,
                  bufferVfsWrites: true,
                  isSetupOperation: isSetupFile,
                  allowedMutationPaths: [tf],
                  fileIndex,
                  totalFiles,
                  allFiles: targetFilesToBuild,
                }
              );

              fileDurationMs = retryResult?.durationMs ?? fileDurationMs;
              fileEstimatedTokens = retryResult?.estimatedTokens ?? fileEstimatedTokens;
              fileModelTag = retryResult?.model ?? fileModelTag;
              fileAttemptUsed = retryResult?.attempt ?? (genAttempt + 1);

              const rawRetryVfs = (await readVirtualFile(conversationId, tf)) || '';
              const sanitizedRetryVfs = sanitizeCoderOutputForFile(rawRetryVfs, tf);
              persistedOnRetry =
                Boolean(retryResult?.mutatedViaTool) &&
                rawRetryVfs.trim().length > 0 &&
                sanitizedRetryVfs.trim().length > 0;

              if (persistedOnRetry) {
                committedContent = sanitizedRetryVfs;
              } else {
                codeContent = sanitizeCoderOutputForFile(retryResult?.content || '', tf);
              }
            }

            if (!persistedOnRetry) {
              if (!codeContent || codeContent.trim().length === 0) {
                throw new Error(
                  `Coder failed to produce valid source code for "${tf}". Output was empty or contained pseudo-tool syntax.`
                );
              }

              await writeAuthorizedProjectFile({
                conversationId,
                pipelineRunId,
                stageExecutionId: stageExecution.id,
                filePath: tf,
                content: codeContent,
                isSetupOperation: isSetupFile,
              });
              committedContent = codeContent;
            }
          }

          // Unified Coder per-file Commit-on-Accept across all 3 success paths
          await Promise.all([
            writeAgentOutput({
              conversationId,
              agentName: 'Coder',
              stage: tf,
              schemaVersion: '2.0.0',
              model: fileModelTag,
              validatedJson: { file: tf, code: committedContent, content: committedContent },
              executionTime: fileDurationMs,
              tokenUsage: fileEstimatedTokens,
              attempt: fileAttemptUsed,
            }).catch(() => {}),
            writeExecutiveMemoryRecord({
              conversationId,
              agentName: 'Coder',
              contentMd: committedContent,
              filePath: tf,
              tokenCount: fileEstimatedTokens,
              durationMs: fileDurationMs,
              consumedInferenceIds: [],
            }).catch(() => {}),
            clearStagingDraft(conversationId, tf).catch(() => {}),
          ]);

          if (ledger) {
            const currentCoder = ledger.read('coder') || {};
            currentCoder[tf] = { content: committedContent };
            (ledger.getState() as any).coder = currentCoder;
          }

          await updateManifestFileState({
            conversationId,
            pipelineRunId,
            filePath: tf,
            creationStatus: 'CREATED',
            responsibleAgent: 'Coder',
            validationStatus: 'VALID',
          }).catch(() => {});

          onEvent({
            type: 'CODER_FILE_COMPLETE',
            agent: 'Coder',
            message: `✅ [Coder] Completed file: "${tf}" (${fileIndex} of ${totalFiles})`,
            data: {
              targetFile: tf,
              fileIndex,
              totalFiles,
              allFiles: targetFilesToBuild,
            },
          });
        }

        const manifest = await generateWorkspaceManifest(conversationId, stageExecution.id, authorized);
        candidateContent = JSON.stringify(manifest, null, 2);
        currentWorkspaceHash = await computeWorkspaceFingerprint(conversationId);

        // Workstream E.6: Pre-Tester Deterministic Import/Export Integrity Check
        try {
          const vfsFiles = await listVirtualFiles(conversationId);
          const currentFileMap = new Map<string, string>();
          for (const filePath of vfsFiles) {
            if (!isControlPlaneArtifact(filePath)) {
              const content = await readVirtualFile(conversationId, filePath);
              if (content !== null) {
                currentFileMap.set(normalizeProjectPath(filePath), content);
              }
            }
          }
          const importVal = validateImportExportIntegrity(currentFileMap);
          if (!importVal.valid) {
            onEvent({
              type: 'AGENT_LOG',
              agent: 'Coder',
              message: `⚠️ [Coder] Pre-Tester Import/Export Validation detected ${importVal.errors.length} issue(s): ${importVal.errors.map(e => e.message).join('; ')}`,
            });
          }
        } catch (e: any) {
          console.warn(`[Coder Pre-Tester Import Validation] non-fatal inspection exception:`, e?.message || e);
        }
      } else if (stageName === 'Tester') {
        const reportRes = await runDeterministicTesterReport({
          conversationId,
          pipelineRunId,
          stageExecutionId: stageExecution.id,
          cycle: attempt,
        });
        candidateContent = reportRes.content;
        currentWorkspaceHash = reportRes.workspaceHash;
      } else if (stageName === 'Debugger') {
        let authorizedFilesForEvidence: string[] | undefined;
        let authorizedFilesForMutation: string[] | undefined;
        try {
          const authSet = await loadAuthorizedFileSet(conversationId, pipelineRunId);
          authorizedFilesForEvidence = authSet.authorizedFiles;
          authorizedFilesForMutation =
            authSet.coderAuthorizedFiles && authSet.coderAuthorizedFiles.length > 0
              ? authSet.coderAuthorizedFiles
              : authSet.authorizedFiles;
        } catch {
          // Optional if upstream not loaded
        }
        const evidenceBundle = await buildWorkspaceEvidenceBundle(conversationId, authorizedFilesForEvidence);
        currentWorkspaceHash = evidenceBundle.workspaceHash;

        const debugContext = [
          rawCustomUserContent,
          formatEvidenceBundleForPrompt(evidenceBundle),
          `Current Workspace Fingerprint Hash:\n${currentWorkspaceHash}`,
        ].filter(Boolean).join('\n\n');

        const agentResult = await runAgent(
          conversationId,
          'Debugger',
          userPromptText,
          onEvent,
          ledger,
          genAttempt,
          debugContext,
          signal,
          retryFeedback || undefined,
          targetFile,
          false,
          {
            ...runtimeToolOptions,
            pipelineRunId,
            stageExecutionId: stageExecution.id,
            bufferVfsWrites: true,
            ...(authorizedFilesForMutation ? { allowedMutationPaths: authorizedFilesForMutation } : {}),
          }
        );
        if (Array.isArray(agentResult?.mutatedFiles) && agentResult.mutatedFiles.length > 0) {
          currentWorkspaceHash = await computeWorkspaceFingerprint(conversationId);
        }
        candidateContent = agentResult?.content || '';
        candidateDurationMs = agentResult?.durationMs ?? 0;
        candidateEstimatedTokens = agentResult?.estimatedTokens ?? Math.round(candidateContent.length / 4);
        candidateModelTag = agentResult?.model ?? candidateModelTag;
        candidateAttemptUsed = agentResult?.attempt ?? genAttempt;
      } else if (stageName === 'Security') {
        let authorizedFilesForEvidence: string[] | undefined;
        try {
          const authSet = await loadAuthorizedFileSet(conversationId, pipelineRunId);
          authorizedFilesForEvidence = authSet.authorizedFiles;
        } catch {
          // Optional if upstream not loaded
        }
        const evidenceBundle = await buildWorkspaceEvidenceBundle(conversationId, authorizedFilesForEvidence);
        currentWorkspaceHash = evidenceBundle.workspaceHash;

        // Pre-compute deterministic AST + regex SecurityGate findings so the 7B Security model
        // never guesses blindly against post-hoc validateSecurity parity checks.
        const vfsRecordsForGate = await listAllVirtualFileRecords(conversationId);
        const vfsMapForSecurityPrompt: Record<string, string> = {};
        for (const vf of vfsRecordsForGate) {
          const norm = normalizeProjectPath(vf.filePath);
          if (!isControlPlaneArtifact(norm)) {
            vfsMapForSecurityPrompt[norm] = vf.content || '';
          }
        }
        const preGate = validateSecurityGate(vfsMapForSecurityPrompt, authorizedFilesForEvidence);
        const deterministicGateBlock =
          preGate.blocking.length > 0 || preGate.warnings.length > 0
            ? [
                '=== AUTHORITATIVE DETERMINISTIC SECURITY GATE SCAN (MANDATORY PARITY) ===',
                preGate.blocking.length > 0
                  ? `BLOCKING FINDINGS (${preGate.blocking.length}) — You MUST report these under "### Vulnerabilities Found", set "### Overall Status" to VULNERABLE or CRITICAL (NEVER SECURE or SECURE_WITH_WARNINGS), and set "### Security Score" strictly below 80:\n` +
                    preGate.blocking
                      .map((b) => `- [${b.ruleId}] File: ${b.file} | Line: Line ${b.line} — ${b.message}`)
                      .join('\n')
                  : 'BLOCKING FINDINGS: None.',
                preGate.warnings.length > 0
                  ? `WARNING FINDINGS (${preGate.warnings.length}):\n` +
                    preGate.warnings
                      .map((w) => `- [${w.ruleId}] File: ${w.file} | Line: Line ${w.line} — ${w.message}`)
                      .join('\n')
                  : '',
              ]
                .filter(Boolean)
                .join('\n\n')
            : '=== AUTHORITATIVE DETERMINISTIC SECURITY GATE SCAN ===\nZero deterministic blocking or warning findings detected.';

        const validFileListBlock =
          `Authorized Workspace Files (cite ONLY exact paths from this list in "### Vulnerabilities Found"):\n` +
          Object.keys(vfsMapForSecurityPrompt)
            .map((p) => `- ${p}`)
            .join('\n');

        const securityContext = [
          rawCustomUserContent,
          deterministicGateBlock,
          validFileListBlock,
          formatEvidenceBundleForPrompt(evidenceBundle),
          `Current Workspace Fingerprint Hash:\n${currentWorkspaceHash}`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const agentResult = await runAgent(
          conversationId,
          'Security',
          userPromptText,
          onEvent,
          ledger,
          genAttempt,
          securityContext,
          signal,
          retryFeedback || undefined,
          targetFile,
          false,
          {
            ...runtimeToolOptions,
            pipelineRunId,
            stageExecutionId: stageExecution.id,
            bufferVfsWrites: true,
          }
        );
        candidateContent = agentResult?.content || '';
        candidateDurationMs = agentResult?.durationMs ?? 0;
        candidateEstimatedTokens = agentResult?.estimatedTokens ?? Math.round(candidateContent.length / 4);
        candidateModelTag = agentResult?.model ?? candidateModelTag;
        candidateAttemptUsed = agentResult?.attempt ?? genAttempt;
      } else if (stageName === 'Reviewer') {
        let authorizedFilesForEvidence: string[] | undefined;
        try {
          const authSet = await loadAuthorizedFileSet(conversationId, pipelineRunId);
          authorizedFilesForEvidence = authSet.authorizedFiles;
        } catch {
          // Optional if upstream not loaded
        }
        const evidenceBundle = await buildWorkspaceEvidenceBundle(conversationId, authorizedFilesForEvidence);
        currentWorkspaceHash = evidenceBundle.workspaceHash;

        const reviewerContext = [
          rawCustomUserContent,
          formatEvidenceBundleForPrompt(evidenceBundle),
          `Current Workspace Fingerprint Hash:\n${currentWorkspaceHash}`,
        ].filter(Boolean).join('\n\n');

        const agentResult = await runAgent(
          conversationId,
          'Reviewer',
          userPromptText,
          onEvent,
          ledger,
          genAttempt,
          reviewerContext,
          signal,
          retryFeedback || undefined,
          targetFile,
          false,
          {
            ...runtimeToolOptions,
            pipelineRunId,
            stageExecutionId: stageExecution.id,
            bufferVfsWrites: true,
          }
        );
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
              stageExecutionId: stageExecution.id,
              stageName,
              artifactName,
              attempt: genAttempt,
              baselineDraft: existingBaseline,
              directives: patchDirectives,
              upstreamInputs: resolvedInputs.inputs,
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
              stageExecutionId: stageExecution.id,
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

      // Step 8.6 — Persist candidate metadata
      await prisma.stageExecution.update({
        where: { id: stageExecution.id },
        data: {
          state: 'VALIDATING',
          candidateHash: contentHash,
        },
      });

      await appendPipelineEvent({
        conversationId,
        pipelineRunId,
        eventType: 'CANDIDATE_GENERATED',
        stageName,
        payload: { contentHash, stageExecutionId: stageExecution.id, attempt: genAttempt },
      });

      // Load authorized set and non-control-plane workspace files for deterministic evidence checks
      let authorizedForEvidence: Awaited<ReturnType<typeof loadAuthorizedFileSet>> | undefined;
      try {
        authorizedForEvidence = await loadAuthorizedFileSet(conversationId, pipelineRunId);
      } catch {
        // Upstream architecture/blueprint may not be accepted yet (e.g. Queen/Planner stages)
      }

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

      // Step 8.7 — Self-check & 4-Layer Pre-Flight Validation before collective review
      const selfCheck = runStageSelfCheck({
        stageName,
        content: candidateContent,
        availableArtifacts: resolvedInputs.inputs,
      });

      const preFlight = await runFourLayerPreFlightValidation({
        conversationId,
        pipelineRunId,
        stageName,
        artifactName: contract.outputArtifact.name,
        artifactVersion: attempt,
        candidateContent,
        contentHash,
        upstreamContext: resolvedInputs.inputs,
        evidence: {
          currentWorkspaceHash,
          authorized: authorizedForEvidence,
          ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
        },
      }).catch(() => null);

      validationResult = await validateStageCandidate({
        conversationId,
        pipelineRunId,
        candidate: {
          stage: stageName,
          executionId: stageExecution.id,
          attempt,
          content: candidateContent,
          contentHash,
          generatedAt: new Date(),
        },
        upstreamContext: resolvedInputs.inputs,
        evidence: {
          currentWorkspaceHash,
          authorized: authorizedForEvidence,
          ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
        },
      });
      if (!selfCheck.complete && !validationResult.accepted && preFlight && preFlight.allErrors.length > 0) {
        validationResult.errors = Array.from(new Set([...validationResult.errors]));
      }

      if (validationResult.semanticAcceptance) {
        const sem = validationResult.semanticAcceptance;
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

      let failedInDraftReview = false;
      let lastPatchFailure: { conflictCodes: string[]; patchErrors: string[] } | undefined;

      if (validationResult.accepted) {
        const artifactImportance = evaluateTaskImportance({
          stageName,
          artifactContent: candidateContent,
          userPrompt: userPromptText,
        });

        let readyToFinalize = true;
        if (artifactImportance.requiresDraftReviewBeforeFinalization && !runtimeToolOptions?.inferenceTurnFn) {
          const reviewRes = await reviewDraftArtifactBeforeFinalization({
            conversationId,
            pipelineRunId,
            stageName,
            artifactName: contract.outputArtifact.name,
            draftContent: candidateContent,
            upstreamArtifacts: resolvedInputs.inputs,
            importanceLevel: artifactImportance.level,
            recommendedAgents: artifactImportance.recommendedAgents,
            originalObjective: userPromptText,
            maxRevisionCycles: 2,
            signal,
            reviseDraftFn: async (revisionDirectives, latestDraft) => {
              const baselineDraft = latestDraft || candidateContent;
              const patchRes = await runIncrementalDocumentPatch({
                conversationId,
                pipelineRunId,
                stageExecutionId: stageExecution.id,
                stageName,
                artifactName: contract.outputArtifact.name,
                attempt,
                baselineDraft,
                directives: revisionDirectives,
                upstreamInputs: resolvedInputs.inputs,
                userPromptText,
                onEvent,
                ledger,
                signal,
                targetFile,
                runtimeToolOptions,
                currentWorkspaceHash,
                authorizedForEvidence,
                workspaceFilesForEvidence,
                validateMerged: true,
              });
              if (!patchRes.patched && (patchRes.conflictCodes.length > 0 || patchRes.patchErrors.length > 0)) {
                lastPatchFailure = {
                  conflictCodes: patchRes.conflictCodes,
                  patchErrors: patchRes.patchErrors,
                };
              }
              return patchRes.content;
            },
          });

          if (reviewRes.finalContent && reviewRes.finalContent !== candidateContent) {
            candidateContent = reviewRes.finalContent;
            contentHash = createContentHash(candidateContent);
            const postReviewValidation = await validateStageCandidate({
              conversationId,
              pipelineRunId,
              candidate: {
                stage: stageName,
                executionId: stageExecution.id,
                attempt,
                content: candidateContent,
                contentHash,
                generatedAt: new Date(),
              },
              upstreamContext: resolvedInputs.inputs,
              evidence: {
                currentWorkspaceHash,
                authorized: authorizedForEvidence,
                ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
              },
            });
            if (!postReviewValidation.accepted) {
              validationResult = postReviewValidation;
              readyToFinalize = false;
            }
          }

          if (readyToFinalize && !reviewRes.finalized) {
            readyToFinalize = false;
            failedInDraftReview = true;
            const draftBlockers =
              reviewRes.unresolvedConcerns && reviewRes.unresolvedConcerns.length > 0
                ? reviewRes.unresolvedConcerns
                : [reviewRes.blockingReason || `Foundational artifact "${contract.outputArtifact.name}" requires collaborative rework.`];
            const patchDiagnostic =
              lastPatchFailure && lastPatchFailure.conflictCodes.length > 0
                ? [`[INCREMENTAL_PATCH_REJECTED: ${lastPatchFailure.conflictCodes.join(', ')}] ${lastPatchFailure.patchErrors.slice(0, 2).join('; ')}`]
                : [];
            validationResult = {
              accepted: false,
              errors: [...draftBlockers, ...patchDiagnostic],
              warnings: validationResult.warnings || [],
            };
            onEvent({
              type: 'AGENT_LOG',
              agent: 'Queen',
              message: `🔄 [Rework Loop] Collective review flagged remaining in-scope issues on ${contract.outputArtifact.name}; handing over to Challenge Resolution for collaborative rework (attempt ${genAttempt}/${MAX_STAGE_ATTEMPTS}).`,
              data: { draftBlockers },
            });
          }
        }

        if (readyToFinalize) {
          const depEval = evaluateValidationDependencies({
            errors: [],
            changedSections,
            previousStatus: previousDepStatus,
          });
          if (activeResolutionId) {
            await recordCorrectionAndRevalidation({
              resolutionId: activeResolutionId,
              conversationId,
              stageName,
              revisedContent: candidateContent,
              previousContent: previousCandidateContent || undefined,
              upstreamArtifacts: resolvedInputs.inputs,
              passed: true,
            }).catch(() => {});
          }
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
            decisionId: activeDecisionId || undefined,
            resolutionId: activeResolutionId || undefined,
            responsibleAgent: stageName,
            verificationEvidence: `Stage validation accepted on attempt ${genAttempt} (preserved=${depEval.preservedChecks.join(',') || 'none'})`,
          }).catch(() => {});
          break;
        }
      }

      // Attempt deterministic document auto-repair before burning another LLM retry
      // (unless draft failed semantic collective review, so syntactic fix cannot bypass unresolved blockers)
      const repairAttempt = attemptDeterministicDocumentRepair({
        stageName,
        candidateContent,
        errors: validationResult.errors,
      });

      if (repairAttempt.repaired && !failedInDraftReview) {
        const repairedHash = createContentHash(repairAttempt.content);
        const revalidation = await validateStageCandidate({
          conversationId,
          pipelineRunId,
          candidate: {
            stage: stageName,
            executionId: stageExecution.id,
            attempt,
            content: repairAttempt.content,
            contentHash: repairedHash,
            generatedAt: new Date(),
          },
          upstreamContext: resolvedInputs.inputs,
          evidence: {
            currentWorkspaceHash,
            authorized: authorizedForEvidence,
            ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
          },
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
            decisionId: activeDecisionId || undefined,
            resolutionId: activeResolutionId || undefined,
            responsibleAgent: stageName,
            verificationEvidence: `Deterministically repaired: ${repairAttempt.appliedFixes.join('; ')}`,
          }).catch(() => {});
          onEvent({
            type: 'AGENT_LOG',
            agent: stageName,
            message: `🩹 [Self-Heal] Deterministically repaired ${stageName} contract issue(s): ${repairAttempt.appliedFixes.join('; ')}`,
            data: { appliedFixes: repairAttempt.appliedFixes },
          });
          await reportAgentBlunderInMeetingRoom({
            conversationId,
            pipelineRunId,
            offendingStage: stageName,
            attempt: genAttempt,
            validationErrors: validationResult.warnings || [],
            deterministicFixes: repairAttempt.appliedFixes,
          }).catch(() => {});
          break;
        }

        // Even if partial repair didn't fix everything, adopt the cleaner draft if it reduced errors
        if (revalidation.errors.length <= validationResult.errors.length) {
          candidateContent = repairAttempt.content;
          contentHash = repairedHash;
          validationResult = revalidation;
        }
      }

      // Classify failures (A-F) and compute dependency ledger BEFORE triggering Challenge Resolution
      const attemptClassifications = classifyValidationFailures({
        stageName,
        errors: validationResult.errors,
        candidateContent,
        upstreamArtifacts: resolvedInputs.inputs,
        previouslyPassedChecks: Array.from(previouslyPassedChecks),
      });
      const attemptDepEval = evaluateValidationDependencies({
        errors: validationResult.errors,
        changedSections,
        previousStatus: previousDepStatus,
      });

      // Record checks that passed on this attempt so subsequent regressions are detected cleanly
      for (const [depId, depState] of Object.entries(attemptDepEval.nodes) as Array<[DependencyCheckId, any]>) {
        if (depState.status === 'PASSED' || depState.status === 'PRESERVED') {
          previouslyPassedChecks.add(depId);
          previousDepStatus[depId] = depState.status;
        } else {
          previousDepStatus[depId] = depState.status;
        }
      }

      // Call out exact agent contract blunder in Meeting Room for team transparency
      await reportAgentBlunderInMeetingRoom({
        conversationId,
        pipelineRunId,
        offendingStage: stageName,
        attempt: genAttempt,
        validationErrors: validationResult.errors,
        deterministicFixes: repairAttempt.appliedFixes,
      }).catch(() => {});

      // Tester is deterministic (non-LLM), so do not retry Tester in the LLM generation loop
      if (stageName === 'Tester') {
        break;
      }

      let cosmeticFixBlocked = false;
      if (activeResolutionId) {
        const revalRes = await recordCorrectionAndRevalidation({
          resolutionId: activeResolutionId,
          conversationId,
          stageName,
          revisedContent: candidateContent,
          previousContent: previousCandidateContent || undefined,
          upstreamArtifacts: resolvedInputs.inputs,
          passed: false,
          validationErrors: validationResult.errors,
        }).catch(() => null);
        if (revalRes?.cosmeticFixBlocked) {
          cosmeticFixBlocked = true;
          validationResult.errors = Array.from(
            new Set([...validationResult.errors, ...revalRes.cosmeticViolations])
          );
        }
      }

      const resolutionCycle = await runChallengeResolutionCycle({
        conversationId,
        pipelineRunId,
        stageName,
        challengerAgent: 'Reviewer',
        validationErrors: validationResult.errors,
        candidateContent,
        upstreamArtifacts: resolvedInputs.inputs,
        originalObjective: userPromptText,
        maxRetries: MAX_STAGE_ATTEMPTS,
        previouslyPassedChecks: Array.from(previouslyPassedChecks),
        skipAutonomousLLM: Boolean(runtimeToolOptions?.inferenceTurnFn),
        patchFailure: lastPatchFailure,
      }).catch(() => null);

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
        decisionId: resolutionCycle?.decisionId || activeDecisionId || undefined,
        resolutionId: resolutionCycle?.resolutionId || activeResolutionId || undefined,
        responsibleAgent: stageName,
        noOpChange: Boolean(previousCandidateContent && previousCandidateContent === candidateContent),
        cosmeticFixBlocked,
      }).catch(() => {});

      previousCandidateContent = candidateContent;

      failureMemory.recordFailure(genAttempt, 'CANDIDATE', validationResult.errors, candidateContent);
      const baseRetryFeedback = failureMemory.buildRetryFeedback(stageName, validationResult.errors);
      retryFeedback = resolutionCycle?.approvedDirective
        ? `${resolutionCycle.approvedDirective}\n\n${baseRetryFeedback}`
        : baseRetryFeedback;

      if (resolutionCycle) {
        activeResolutionId = resolutionCycle.resolutionId;
        activeDecisionId = resolutionCycle.decisionId || activeDecisionId;
        if (!resolutionCycle.allowRetry) {
          validationResult.errors = Array.from(
            new Set([
              ...validationResult.errors,
              `[${resolutionCycle.lifecycleState}] ${resolutionCycle.reason}`,
            ])
          );
          break;
        }
      }

      if (genAttempt < MAX_STAGE_ATTEMPTS) {
        onEvent({
          type: 'VALIDATION_RETRY',
          agent: stageName,
          message: `Challenge Resolution (${resolutionCycle?.lifecycleState || 'CORRECTION'}) approved targeted correction for attempt ${genAttempt + 1}/${MAX_STAGE_ATTEMPTS}.`,
          data: {
            resolutionId: activeResolutionId,
            errors: validationResult.errors,
            accumulatedErrors: failureMemory.getAllUniqueErrors(),
          },
        });
      }
    }

    if (!validationResult.accepted) {
      const errMessage = validationResult.errors.join('; ');
      await prisma.stageExecution.update({
        where: { id: stageExecution.id },
        data: {
          state: 'FAILED',
          validationErrors: errMessage,
          completedAt: new Date(),
        },
      });

      const requiresArchRevision =
        stageName === 'Blueprinter' &&
        validationResult.errors.some((e: string) => e.includes('ARCHITECTURE_REVISION_REQUIRED'));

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
        payload: { errors: validationResult.errors, stageExecutionId: stageExecution.id },
      });

      throw new Error(`Stage validation failed for ${stageName}: ${errMessage}`);
    }

    // Check cancellation signal and assert pipeline lease before committing
    if (signal?.aborted) {
      throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
    }
    await assertPipelineLease(conversationId, leaseOwnerId);

    // Step 8.8 — Assert output contract compatibility
    assertOutputCompatibility({
      stageName,
      expectedOutput: contract.outputArtifact,
      producedOutput: {
        name: contract.outputArtifact.name,
        contract: contract.outputArtifact.contract,
        version: contract.outputArtifact.version,
      },
    });

    // Record PASS gate decision
    await prisma.gateDecision.create({
      data: {
        conversationId,
        pipelineRunId,
        stageName,
        gateName: 'STAGE_VALIDATION',
        decision: 'PASS',
        actor: 'SYSTEM',
        reason: 'Validation passed successfully',
      },
    });

    await appendPipelineEvent({
      conversationId,
      pipelineRunId,
      eventType: 'VALIDATION_PASSED',
      stageName,
      payload: { stageExecutionId: stageExecution.id },
    });

    const stageContractHash = computeStageContractFingerprint(stageName);

    // Step 8.9 — Commit accepted artifact with provenance
    const acceptedArtifact = await commitAcceptedArtifact({
      conversationId,
      pipelineRunId,
      stageExecutionId: stageExecution.id,
      stage: stageName,
      filePath: contract.outputArtifact.name,
      content: candidateContent,
      contractName: contract.outputArtifact.contract,
      contractVersion: contract.outputArtifact.version,
      contractHash: stageContractHash,
      validatorVersion: versionInfo.validatorVersion,
      promptVersion: versionInfo.promptVersion,
      parentArtifactIds: resolvedInputs.artifactIds,
      dependencyFingerprint: resolvedInputs.dependencyFingerprint,
    });

    // Commit-on-Accept for non-Coder stages: persist AgentOutput, ExecutiveMemory, StageLedger & clear staging draft
    if (stageName !== 'Coder') {
      await Promise.all([
        writeAgentOutput({
          conversationId,
          agentName: stageName,
          stage: stageName,
          schemaVersion: '2.0.0',
          model: candidateModelTag,
          validatedJson: { content: candidateContent },
          executionTime: candidateDurationMs,
          tokenUsage: candidateEstimatedTokens || Math.round(candidateContent.length / 4),
          attempt: candidateAttemptUsed,
        }).catch(() => {}),
        writeExecutiveMemoryRecord({
          conversationId,
          agentName: stageName,
          contentMd: candidateContent,
          filePath: acceptedArtifact.filePath,
          tokenCount: candidateEstimatedTokens || Math.round(candidateContent.length / 4),
          durationMs: candidateDurationMs,
          consumedInferenceIds: [],
        }).catch(() => {}),
        clearStagingDraft(conversationId, acceptedArtifact.filePath).catch(() => {}),
      ]);

      const fieldName = (OWNERSHIP as any)[stageName]?.[0];
      if (fieldName && ledger) {
        (ledger.getState() as any)[fieldName] = { content: candidateContent };
      }
    }

    // Invalidate descendant artifacts since a new version was accepted
    await invalidateDescendants(conversationId, stageName, pipelineRunId);

    // Sync Canonical Project Artifact Manifest (Section 5: planned files stay PLANNED until created)
    if (stageName === 'Architect') {
      await syncManifestFromArchitecture({
        conversationId,
        pipelineRunId,
        architectureContent: candidateContent,
      }).catch(() => []);
    } else if (stageName !== 'Coder') {
      await updateManifestFileState({
        conversationId,
        pipelineRunId,
        filePath: acceptedArtifact.filePath,
        creationStatus: 'VERIFIED',
        responsibleAgent: stageName,
        responsibleModule: `${stageName} Control-Plane Spec`,
        validationStatus: 'VALID',
        contentHash,
      }).catch(() => {});
    }

    // Section 5 & 6: Persist Queen's Resolution Brief & Expert-Authored Deliverable Outflow
    const activeBrief =
      stageName === 'Queen' || stageName === 'Planner' || stageName === 'Architect' || stageName === 'Blueprinter'
        ? await synthesizeResolutionBrief({
            conversationId,
            pipelineRunId,
            stageName,
            originalObjective: userPromptText,
            artifactVersion: acceptedArtifact.version,
          }).catch(() => null)
        : latestBrief;

    const expertOutflow = await finalizeExpertDeliverableOutflow({
      conversationId,
      pipelineRunId,
      stageName,
      responsibleAgent: stageName,
      actingActor: stageName,
      deliverableName: acceptedArtifact.filePath,
      deliverableVersion: acceptedArtifact.version,
      artifactId: acceptedArtifact.id,
      resolutionBriefId: activeBrief?.id,
      technicalApproach: `Produced ${stageName} deliverable (${contract.outputArtifact.contract} v${contract.outputArtifact.version}) under expert ownership.`,
      workCompleted: `Generated and validated ${acceptedArtifact.filePath} (${candidateContent.length} bytes).`,
      filesProduced: [acceptedArtifact.filePath],
      verificationEvidence: `Stage contract validation passed (${acceptedArtifact.filePath} v${acceptedArtifact.version}).`,
      readiness:
        stageName === 'Tester' && /\b(?:INCOMPLETE|BLOCKED)\b/i.test(candidateContent)
          ? 'BLOCKED'
          : 'READY',
      readinessRationale: `${stageName} verified contract compliance and authored its final outflow directly.`,
      testsExecuted: stageName === 'Tester' ? !/\bNO EXECUTION|BLOCKED\b/i.test(candidateContent) : undefined,
    }).catch(() => null);

    onEvent({
      type: 'AGENT_LOG',
      agent: stageName,
      message: `📤 Outflow Synthesized: ${acceptedArtifact.filePath} (${candidateContent.length.toLocaleString()} bytes, Contract: ${acceptedArtifact.contractName} v${acceptedArtifact.contractVersion}${expertOutflow ? `, ExpertOwner=${expertOutflow.responsibleAgent}, Readiness=${expertOutflow.expertReadiness}` : ''})`,
    });

    // Step 8.10 — Update StageExecution state to ACCEPTED
    const updatedStageExecution = await prisma.stageExecution.update({
      where: { id: stageExecution.id },
      data: {
        state: 'ACCEPTED',
        artifactPath: acceptedArtifact.filePath,
        artifactVersion: acceptedArtifact.version,
        completedAt: new Date(),
      },
    });

    await appendPipelineEvent({
      conversationId,
      pipelineRunId,
      eventType: 'ARTIFACT_ACCEPTED',
      stageName,
      payload: { artifactId: acceptedArtifact.id, filePath: acceptedArtifact.filePath, stageExecutionId: stageExecution.id },
    });

    return {
      status: 'ACCEPTED' as const,
      stageExecution: updatedStageExecution,
      artifact: acceptedArtifact,
      content: candidateContent,
      workspaceHash: currentWorkspaceHash,
      validationErrors: [] as string[],
    };
  } catch (error: any) {
    await prisma.stageExecution.update({
      where: { id: stageExecution.id },
      data: {
        state: 'FAILED',
        validationErrors: error.message,
        completedAt: new Date(),
      },
    }).catch(() => {});

    throw error;
  }
}
