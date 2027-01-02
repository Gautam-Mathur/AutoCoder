/**
 * @fileoverview Orchestration runner for in-place incremental markdown document patching.
 *
 * Determines when an existing markdown baseline draft is eligible for incremental
 * patching, executes section-scoped agent patch batches with conflict/validation
 * retries and deterministic auto-repair, and verifies critical directives were applied.
 */
import { StageName } from './registry';
import { createContentHash } from './fingerprints';
import { validateStageCandidate } from '../stage-acceptance';
import { runAgent, type RunAgentRuntimeOptions } from '../agent-runner';
import type { StageLedger } from '../memory';
import type { PipelineEventCallback } from '../pipeline-event-bus';
import type { loadAuthorizedFileSet } from '../vfs';
import { attemptDeterministicDocumentRepair } from '../contract-self-healer';
import {
  applyIncrementalDocumentPatch,
  createDocumentSnapshot,
  findMissedDirectiveTargets,
  formatIncrementalRevisionPacket,
  parsePatchResponse,
  planSectionScopedDirectives,
  type PatchConflictCode,
} from './incremental-patcher';

/**
 * Specification stages whose markdown artifacts support section-scoped incremental patching.
 */
const DOC_PATCHABLE_STAGES = new Set<StageName>([
  'Queen',
  'Planner',
  'Architect',
  'System',
  'Designer',
  'Blueprinter',
]);

/**
 * Type guard verifying a baseline draft is non-empty and not an in-progress placeholder stub.
 */
export function isValidBaselineDraft(content: string | null | undefined): content is string {
  if (!content || !content.trim()) return false;
  return !/^<!--\s*Stage:[\s\S]*?in progress/i.test(content.trim());
}

/**
 * Returns `true` when the stage supports incremental markdown patching and a retry,
 * custom directive, or repair feedback is driving a revision over an existing draft.
 */
export function shouldAttemptIncrementalBaselinePatch(params: {
  stageName: StageName;
  artifactName?: string | null;
  genAttempt: number;
  stageAttempt: number;
  retryFeedback?: string;
  customUserContent?: string;
}): boolean {
  const { stageName, artifactName, genAttempt, stageAttempt, retryFeedback, customUserContent } = params;
  if (!DOC_PATCHABLE_STAGES.has(stageName) || !artifactName) return false;
  return (
    genAttempt > 1 ||
    stageAttempt > 1 ||
    Boolean(retryFeedback?.trim()) ||
    Boolean(customUserContent?.trim())
  );
}

/**
 * Generates and applies an incremental in-place patch against an existing
 * baseline markdown artifact (with a single conflict-repair retry before rollback),
 * optionally validating the merged draft before returning it buffered in memory.
 */
export async function runIncrementalDocumentPatch(params: {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  stageName: StageName;
  artifactName: string;
  attempt: number;
  baselineDraft: string;
  directives: string;
  upstreamInputs: Record<string, string>;
  userPromptText: string;
  onEvent: PipelineEventCallback;
  ledger: StageLedger;
  signal?: AbortSignal;
  targetFile?: string;
  runtimeToolOptions?: Partial<RunAgentRuntimeOptions>;
  currentWorkspaceHash: string;
  authorizedForEvidence?: Awaited<ReturnType<typeof loadAuthorizedFileSet>>;
  workspaceFilesForEvidence?: Record<string, string>;
  validateMerged?: boolean;
}): Promise<{
  content: string;
  patched: boolean;
  conflictCodes: PatchConflictCode[];
  patchErrors: string[];
}> {
  const {
    conversationId,
    pipelineRunId,
    stageExecutionId,
    stageName,
    artifactName,
    attempt,
    baselineDraft,
    directives,
    upstreamInputs,
    userPromptText,
    onEvent,
    ledger,
    signal,
    targetFile,
    runtimeToolOptions,
    currentWorkspaceHash,
    authorizedForEvidence,
    workspaceFilesForEvidence,
    validateMerged = true,
  } = params;

  const initialSnapshot = createDocumentSnapshot(baselineDraft);
  const upstreamHints = Object.entries(upstreamInputs || {})
    .slice(0, 3)
    .map(([name, body]) => {
      const relevantLines = String(body || '')
        .split('\n')
        .filter((l) => /\b(?:FR-\d+|REQ-\d+|Authentication|Database|Tech Stack|Owned Files|File:)\b/i.test(l))
        .slice(0, 12)
        .join('\n');
      return relevantLines ? `--- ${name} (key lines) ---\n${relevantLines}` : '';
    })
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 1400);

  const directiveBatches = planSectionScopedDirectives(initialSnapshot, directives);
  let workingBaseline = baselineDraft;
  const MAX_PATCH_TRIES = 2;
  const observedConflictCodes = new Set<PatchConflictCode>();
  const observedPatchErrors: string[] = [];

  for (let bIdx = 0; bIdx < directiveBatches.length; bIdx++) {
    const batch = directiveBatches[bIdx];
    const isLastBatch = bIdx === directiveBatches.length - 1;
    let batchBaseline = workingBaseline;
    let patchFeedback = '';
    let activeDirectives = batch.directivesText;
    let batchPatched = false;
    let unlockAllSectionsOnRetry = false;

    for (let patchTry = 1; patchTry <= MAX_PATCH_TRIES; patchTry++) {
      const snapshot = createDocumentSnapshot(batchBaseline);
      const effectiveDirectives = patchFeedback
        ? `${patchFeedback}\n\n${activeDirectives}`
        : activeDirectives;
      const scopedSections =
        batch.sectionTitles.length > 0 && !unlockAllSectionsOnRetry
          ? batch.sectionTitles
          : undefined;

      const { packet: revisionPacket } = formatIncrementalRevisionPacket({
        snapshot,
        directives: effectiveDirectives,
        artifactName,
        targetSectionFilter: scopedSections,
      });

      const revisedResult = await runAgent(
        conversationId,
        stageName,
        userPromptText,
        onEvent,
        ledger,
        attempt,
        '',
        signal,
        undefined,
        targetFile,
        false,
        {
          ...runtimeToolOptions,
          bufferVfsWrites: true,
          incrementalPatchMode: {
            artifactName,
            baselineContent: batchBaseline,
            revisionPacket,
            directives: effectiveDirectives,
            upstreamHints,
            batchLabel: scopedSections?.join(' + ') || 'Full Document',
            maxOutputTokens: scopedSections ? 1400 : 2048,
          },
        }
      );

      const rawPatchText = revisedResult?.content || '';
      if (!rawPatchText.trim()) {
        patchFeedback = `[PATCH RETRY ${patchTry}/${MAX_PATCH_TRIES}] Previous response was empty. Output minimal 1–4 line <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks.`;
        continue;
      }

      const directiveAllowsRenameOrRemoval =
        /\b(?:rename|replace|remove|delete|consolidate|drop|merge)\b/i.test(effectiveDirectives);

      let parsedPatch = parsePatchResponse({
        rawResponse: rawPatchText,
        snapshot,
        allowHeadingFallback: patchTry > 1,
      });

      let patchAttempt = applyIncrementalDocumentPatch({
        baseContent: batchBaseline,
        patch: parsedPatch,
        allowRebaseIfUniqueAndUnchanged: patchTry > 1,
        allowStructuralDrops: directiveAllowsRenameOrRemoval,
        allowNoOp: false,
      });

      // Fallback: if Try 1 emitted heading-based replacement instead of SEARCH/REPLACE tags, parse headings immediately
      if (!patchAttempt.applied && patchTry === 1 && patchAttempt.conflicts.some((c) => c.code === 'EMPTY_PATCH')) {
        parsedPatch = parsePatchResponse({
          rawResponse: rawPatchText,
          snapshot,
          allowHeadingFallback: true,
        });
        patchAttempt = applyIncrementalDocumentPatch({
          baseContent: batchBaseline,
          patch: parsedPatch,
          allowRebaseIfUniqueAndUnchanged: true,
          allowStructuralDrops: directiveAllowsRenameOrRemoval,
          allowNoOp: false,
        });
      }

      if (!patchAttempt.applied) {
        for (const c of patchAttempt.conflicts) {
          observedConflictCodes.add(c.code);
          observedPatchErrors.push(`${c.code}: ${c.message}`);
        }
        const conflictSummary = patchAttempt.conflicts.map((c) => `${c.code}:${c.message}`).join('; ');
        // If section locking prevented editing the needed section (EMPTY_PATCH / MISSING_TARGET), unlock all sections on retry
        if (
          patchAttempt.conflicts.some((c) => c.code === 'EMPTY_PATCH' || c.code === 'MISSING_TARGET')
        ) {
          unlockAllSectionsOnRetry = true;
        }
        onEvent({
          type: 'AGENT_LOG',
          agent: stageName,
          message: `⚠️ Incremental patch rejected for ${artifactName} (${scopedSections?.join(', ') || 'all'}, try ${patchTry}/${MAX_PATCH_TRIES}): ${conflictSummary}`,
        });
        patchFeedback = `[PATCH REJECTED — ${conflictSummary}]: Copy 1–3 exact anchor lines verbatim into <<<<<<< SEARCH / ======= / >>>>>>> REPLACE (or emit <<<REPLACE_SECTION section="Section Title">>> ... <<<END_PATCH>>>).`;
        continue;
      }

      const repairedRevised = attemptDeterministicDocumentRepair({
        stageName,
        candidateContent: patchAttempt.mergedContent,
        errors: [],
      });
      let finalMergedDraft = repairedRevised.repaired
        ? repairedRevised.content
        : patchAttempt.mergedContent;

      // Validate full cross-section invariants once all batches are assembled (isLastBatch).
      if (validateMerged && isLastBatch) {
        let mergedValidation = await validateStageCandidate({
          conversationId,
          pipelineRunId,
          candidate: {
            stage: stageName,
            executionId: stageExecutionId,
            attempt,
            content: finalMergedDraft,
            contentHash: createContentHash(finalMergedDraft),
            generatedAt: new Date(),
          },
          upstreamContext: upstreamInputs,
          evidence: {
            currentWorkspaceHash,
            authorized: authorizedForEvidence,
            ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
          },
        });

        if (!mergedValidation.accepted) {
          const errorAwareRepair = attemptDeterministicDocumentRepair({
            stageName,
            candidateContent: finalMergedDraft,
            errors: mergedValidation.errors,
          });
          if (errorAwareRepair.repaired) {
            const rechecked = await validateStageCandidate({
              conversationId,
              pipelineRunId,
              candidate: {
                stage: stageName,
                executionId: stageExecutionId,
                attempt,
                content: errorAwareRepair.content,
                contentHash: createContentHash(errorAwareRepair.content),
                generatedAt: new Date(),
              },
              upstreamContext: upstreamInputs,
              evidence: {
                currentWorkspaceHash,
                authorized: authorizedForEvidence,
                ...(workspaceFilesForEvidence ? { workspaceFiles: workspaceFilesForEvidence } : {}),
              },
            });
            if (rechecked.accepted) {
              finalMergedDraft = errorAwareRepair.content;
              mergedValidation = rechecked;
              onEvent({
                type: 'AGENT_LOG',
                agent: stageName,
                message: `🛠️ Auto-synced cross-section contract for ${artifactName}: ${errorAwareRepair.appliedFixes.join('; ')}`,
              });
            }
          }
        }

        if (!mergedValidation.accepted) {
          const errSummary = mergedValidation.errors.join('; ');
          observedPatchErrors.push(`POST_PATCH_VALIDATION_FAILED: ${errSummary}`);
          onEvent({
            type: 'AGENT_LOG',
            agent: stageName,
            message: `⚠️ Merged patch failed full-document validation for ${artifactName} (try ${patchTry}/${MAX_PATCH_TRIES}): ${errSummary}`,
          });
          unlockAllSectionsOnRetry = true;
          patchFeedback = `[VALIDATION RETRY ON PATCH]: Merged document failed validation (${errSummary}). Fix using minimal <<<<<<< SEARCH / ======= / >>>>>>> REPLACE without dropping required sections.`;
          continue;
        }
      }

      // Accept valid delta for this batch; keep merged baseline buffered in memory until full validation & acceptance commit.
      const preBatchBaseline = workingBaseline;
      batchBaseline = finalMergedDraft;
      batchPatched = true;
      workingBaseline = batchBaseline;

      // Verify whether any critical directives in this batch were skipped before finishing early
      const missedTargets = findMissedDirectiveTargets({
        baseContent: preBatchBaseline,
        mergedContent: batchBaseline,
        directives: batch.directivesText,
      });
      if (missedTargets.length > 0 && patchTry < MAX_PATCH_TRIES) {
        onEvent({
          type: 'AGENT_LOG',
          agent: stageName,
          message: `🎯 Partial patch applied for ${artifactName}; targeting ${missedTargets.length} missed directive(s) in follow-up hunk...`,
        });
        patchFeedback = `[MISSED DIRECTIVES — APPLY ONLY THESE REMAINING EDITS]:\n${missedTargets.map((m) => `- ${m}`).join('\n')}`;
        activeDirectives = missedTargets.map((m) => `- ${m}`).join('\n');
        continue;
      }
      break;
    }

    if (batchPatched) {
      workingBaseline = batchBaseline;
    }
  }

  if (workingBaseline !== baselineDraft) {
    return {
      content: workingBaseline,
      patched: true,
      conflictCodes: Array.from(observedConflictCodes),
      patchErrors: observedPatchErrors,
    };
  }

  onEvent({
    type: 'AGENT_LOG',
    agent: stageName,
    message: `⚠️ Incremental patch exhausted ${MAX_PATCH_TRIES} tries for ${artifactName}; retaining previous valid draft.`,
  });
  return {
    content: baselineDraft,
    patched: false,
    conflictCodes: Array.from(observedConflictCodes),
    patchErrors: observedPatchErrors,
  };
}
