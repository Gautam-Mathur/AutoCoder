/**
 * @fileoverview Coder stage runner orchestrating dependency-ordered file-by-file
 * code generation, VFS resumption/repair detection, tool-write verification with
 * single-shot retry on contaminated output, manifest updates, and pre-Tester
 * import/export integrity diagnostics.
 */

import { runAgent, type RunAgentRuntimeOptions } from '../agent-runner';
import { computeCoderExecutionOrder } from '../blueprint-graph';
import { sanitizeCoderOutputForFile } from '../code-sanitizer';
import { updateManifestFileState } from '../contracts/artifact-manifest';
import { generateWorkspaceManifest, writeAuthorizedProjectFile, loadAuthorizedFileSet, readVirtualFile, listVirtualFiles } from '../vfs';
import { validateImportExportIntegrity } from '../import-export-validator';
import { computeWorkspaceFingerprint } from '../verification-loop';
import { isControlPlaneArtifact, normalizeProjectPath } from '../workspace-policy';
import { writeAgentOutput } from '../../sml';
import { StageLedger, writeExecutiveMemoryRecord } from '../memory';
import { clearStagingDraft } from '../draft-staging';
import type { PipelineEventCallback } from '../pipeline-event-bus';

/**
 * Parameters passed to `runCoderStage` for full-workspace or single-file Coder execution.
 */
export interface RunCoderStageParams {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  userPromptText: string;
  genAttempt: number;
  rawCustomUserContent: string;
  retryFeedback: string;
  targetFile?: string;
  blueprintInput?: string;
  architectureInput?: string;
  ledger: StageLedger;
  onEvent: PipelineEventCallback;
  signal?: AbortSignal;
  runtimeToolOptions?: Partial<RunAgentRuntimeOptions>;
}

/**
 * Output summary produced after `runCoderStage` generates and commits authorized files.
 */
export interface RunCoderStageResult {
  manifestJson: string;
  workspaceHash: string;
  fileCount: number;
}

/**
 * Executes topological file-by-file Coder generation, per-file retry & Commit-on-Accept,
 * workspace manifest refresh, and pre-Tester import/export integrity diagnostics.
 */
export async function runCoderStage(params: RunCoderStageParams): Promise<RunCoderStageResult> {
  const {
    conversationId,
    pipelineRunId,
    stageExecutionId,
    userPromptText,
    genAttempt,
    rawCustomUserContent,
    retryFeedback,
    targetFile,
    blueprintInput,
    architectureInput,
    ledger,
    onEvent,
    signal,
    runtimeToolOptions,
  } = params;

  const authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
  const blueprintContent = (await readVirtualFile(conversationId, 'blueprint.md')) || blueprintInput;
  const archContent = (await readVirtualFile(conversationId, 'architecture.md')) || architectureInput;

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

  const targetFilesToBuild = targetFile ? [normalizeProjectPath(targetFile)] : dependencyOrderedFiles;

  for (const tf of targetFilesToBuild) {
    const fileIndex = targetFilesToBuild.indexOf(tf) + 1;
    const totalFiles = targetFilesToBuild.length;

    // Enforce blueprint/architecture authorization before reading or generating any file
    if (isControlPlaneArtifact(tf)) {
      throw new Error(`Authorization Exception: Coder stage cannot target control plane artifact "${tf}".`);
    }
    if (!authorized.authorizedFiles.includes(tf)) {
      throw new Error(`Authorization Exception: Target file "${tf}" is not in authorized file set.`);
    }

    const isSetupFile = (authorized.setupManagedFiles || []).some(
      (sf) => sf.toLowerCase() === tf.toLowerCase()
    );

    // During full-workspace runs, skip already-verified VFS files to resume cleanly after partial failures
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

    const commonOpts: Partial<RunAgentRuntimeOptions> = {
      ...runtimeToolOptions,
      pipelineRunId,
      stageExecutionId,
      bufferVfsWrites: true,
      isSetupOperation: isSetupFile,
      allowedMutationPaths: [tf],
      fileIndex,
      totalFiles,
      allFiles: targetFilesToBuild,
    };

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
      false,
      commonOpts
    );

    // Check whether the model already persisted valid sanitized code via tool calls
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

      // Retry once with explicit formatting correction if output was empty or contained pseudo-tool tags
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
          commonOpts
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
          stageExecutionId,
          filePath: tf,
          content: codeContent,
          isSetupOperation: isSetupFile,
        });
        committedContent = codeContent;
      }
    }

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
      (ledger.getState() as unknown as Record<string, unknown>).coder = currentCoder;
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

  const manifest = await generateWorkspaceManifest(conversationId, stageExecutionId, authorized);
  const workspaceHash = await computeWorkspaceFingerprint(conversationId);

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
        message: `⚠️ [Coder] Pre-Tester Import/Export Validation detected ${importVal.errors.length} issue(s): ${importVal.errors.map((e) => e.message).join('; ')}`,
      });
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[Coder Pre-Tester Import Validation] non-fatal inspection exception:`, msg);
  }

  return {
    manifestJson: JSON.stringify(manifest, null, 2),
    workspaceHash,
    fileCount: targetFilesToBuild.length,
  };
}
