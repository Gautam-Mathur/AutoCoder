/**
 * @file Telemetry and persistence helpers for Ruflo agent executions.
 * Emits RAID+ prompt composition X-Ray events and commits post-inference VFS/draft
 * outputs, rich telemetry logs, SML records, executive memory, and StageLedger state.
 */
import { writeAgentOutput } from '../sml';
import type { AgentDef } from './agents';
import type { ContextIntegrityReport, ComposedRaidPrompt } from './context';
import { StageLedger, OWNERSHIP, writeExecutiveMemoryRecord } from './memory';
import { appendPipelineEvent } from './pipeline-events';
import { writeHistoryLog, writeRichTelemetryLog } from './pipeline-history';
import { findPipelineRunIdForConversation } from './pipeline-state-repo';
import { writeStagingDraft } from './draft-staging';
import { writeVirtualFile } from './vfs';
import type { ToolCallLogEntry } from './tool-loop';

/**
 * Extracts a bounded preview slice of a specific RAID+ section (delimited by the next `[R/I/A/D —` marker).
 *
 * @param src - Full composed system or user prompt text.
 * @param marker - Exact RAID+ section header prefix to locate.
 * @param maxLen - Maximum character length of the returned preview (default `1200`).
 * @returns Trimmed section slice, or empty string if the marker is absent.
 */
function extractRaidBlock(src: string, marker: string, maxLen = 1200): string {
  const idx = src.indexOf(marker);
  if (idx < 0) return '';
  const rest = src.slice(idx);
  // Stop at the start of the next RAID+ block header (e.g. "\n[I —", "\n[A —", "\n[D —")
  const nextIdx = rest.slice(marker.length).search(/\n\[(?:R|I|A|D)\s*—/);
  const slice = nextIdx >= 0 ? rest.slice(0, marker.length + nextIdx) : rest;
  return slice.trim().slice(0, maxLen);
}

/**
 * Emits RAID+ prompt composition & integrity X-Ray telemetry without cluttering agent-runner.
 */
export function emitRaidPromptTelemetry(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  agentDef: AgentDef;
  resolvedModelTag: string;
  canonicalTargetFile?: string;
  raidPrompt: ComposedRaidPrompt;
  userContent: string;
  postCompositionReport: ContextIntegrityReport;
  cacheHit: boolean;
  estimatedInputTokens: number | null;
}): void {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    agentDef,
    resolvedModelTag,
    canonicalTargetFile,
    raidPrompt,
    userContent,
    postCompositionReport,
    cacheHit,
    estimatedInputTokens,
  } = params;

  // Detect active provenance tag categories and top-level `=== SECTION ===` headers present in userContent
  const provenanceTags = ['USER_REQUIREMENT', 'WORKSPACE_EVIDENCE', 'AGENT_ASSUMPTION'].filter((tag) =>
    userContent.includes(`[${tag} |`)
  );
  const dataSections = Array.from(
    new Set(Array.from(userContent.matchAll(/^===\s*([^=\n]+?)\s*===$/gm)).map((m) => m[1].trim()))
  ).slice(0, 16);

  void appendPipelineEvent({
    conversationId,
    pipelineRunId,
    eventType: 'RAID_PROMPT_COMPOSED',
    stageName: agentName,
    payload: {
      agentName,
      role: agentDef.role,
      autonomyTier: agentDef.autonomyTier,
      modelTag: resolvedModelTag,
      mode: 'EXECUTION',
      targetFile: canonicalTargetFile || null,
      systemPromptHash: raidPrompt.systemPrefixHash,
      promptVersion: raidPrompt.promptVersion,
      policyVersion: raidPrompt.policyVersion,
      provenanceTags,
      dataSections,
      integrityStatus: postCompositionReport.status,
      integrityChecksPassed: postCompositionReport.checksPassed,
      integrityWarnings: postCompositionReport.warnings,
      cacheHit,
      estimatedInputTokens,
      rolePreview: extractRaidBlock(raidPrompt.systemPrompt, '[R — ROLE]', 600),
      guardrailsPreview: extractRaidBlock(raidPrompt.systemPrompt, '[I — MANDATORY GUARDRAILS]', 1200),
      guidelinesPreview: [
        extractRaidBlock(raidPrompt.systemPrompt, '[I — CORE MODE GUIDELINES', 800),
        extractRaidBlock(raidPrompt.userPrompt, '[I — TASK GUIDELINES]', 800),
      ]
        .filter(Boolean)
        .join('\n\n'),
      actionPreview: extractRaidBlock(raidPrompt.userPrompt, '[A — ACTION]', 800),
      dataPreview: userContent.slice(0, 2000),
    },
  }).catch(() => {});
}

/**
 * Parameters required by {@link persistAgentRunOutcome} to commit outputs and emit run telemetry.
 */
export interface PersistAgentOutcomeParams {
  conversationId: string;
  pipelineRunId?: string;
  agentName: string;
  targetFile?: string;
  canonicalTargetFile?: string;
  outputFilename?: string;
  shouldCommitPersistence: boolean;
  systemInstructions: string;
  userContent: string;
  contextTelemetry: Record<string, unknown>;
  rawResponse: string;
  finalContent: string;
  resolvedModelTag: string;
  budget: number;
  timeoutMs: number;
  durationMs: number;
  estimatedTokens: number;
  attempt: number;
  toolIterations: number;
  toolExecutions: ToolCallLogEntry[];
  mutatedFiles: string[];
  correlationId: string;
  ledger: StageLedger;
  fileIndex?: number;
  totalFiles?: number;
}

/**
 * Handles post-inference VFS/draft persistence, Inflow/Thought/Outflow rich telemetry logging,
 * AgentOutput & ExecutiveMemory commit (only when unbuffered), and in-memory StageLedger sync.
 */
export async function persistAgentRunOutcome(params: PersistAgentOutcomeParams): Promise<string> {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    targetFile,
    canonicalTargetFile,
    outputFilename,
    shouldCommitPersistence,
    systemInstructions,
    userContent,
    contextTelemetry,
    rawResponse,
    finalContent,
    resolvedModelTag,
    budget,
    timeoutMs,
    durationMs,
    estimatedTokens,
    attempt,
    toolIterations,
    toolExecutions,
    mutatedFiles,
    correlationId,
    ledger,
    fileIndex,
    totalFiles,
  } = params;

  // Write authoritative VFS artifact when unbuffered; otherwise stage to draft SSD area for pre-commit inspection
  if (outputFilename && shouldCommitPersistence) {
    const runId =
      pipelineRunId || (await findPipelineRunIdForConversation(conversationId)) || 'system-run';
    await writeVirtualFile(conversationId, outputFilename, finalContent, {
      pipelineRunId: runId,
      allowControlPlane: true,
    });
  } else if (!shouldCommitPersistence && (canonicalTargetFile || outputFilename)) {
    void writeStagingDraft({
      conversationId,
      filePath: canonicalTargetFile || outputFilename!,
      stageName: agentName,
      content: finalContent,
    }).catch(() => {});
  }

  const stageTelemetryStatus = shouldCommitPersistence ? 'Completed' : 'CandidateGenerated';
  const summarySuffix = `in ${durationMs}ms (${finalContent.length} bytes generated${
    toolExecutions.length > 0 ? `, ${toolExecutions.length} tool call(s)` : ''
  }). Estimated tokens: ${estimatedTokens}`;
  const historyMsg = canonicalTargetFile
    ? `Agent ${agentName} ${shouldCommitPersistence ? 'completed' : 'generated candidate for'} file "${canonicalTargetFile}"${
        fileIndex && totalFiles ? ` (${fileIndex} of ${totalFiles})` : ''
      } ${summarySuffix}`
    : `Agent ${agentName} ${shouldCommitPersistence ? 'completed' : 'generated candidate'} ${summarySuffix}`;

  const [, , inferenceId] = await Promise.all([
    writeRichTelemetryLog({
      conversationId,
      agentName,
      status: stageTelemetryStatus,
      richLog: {
        telemetryType: 'rich_step_log',
        correlationId,
        executionMemory: {
          stage: agentName,
          status: stageTelemetryStatus,
          buffered: !shouldCommitPersistence,
        },
        orchestration: {
          attempt,
          model: resolvedModelTag,
          budget,
          timeoutMs,
          durationMs,
          toolIterations,
          toolCallCount: toolExecutions.length,
          mutatedFiles,
        },
        inflow: { systemInstructions, userContent, context: contextTelemetry },
        thought: rawResponse || finalContent,
        outflow: {
          artifact: canonicalTargetFile || outputFilename || agentName,
          targetFile: canonicalTargetFile || null,
          status: shouldCommitPersistence ? 'COMMITTED' : 'CANDIDATE_STAGED',
          content: finalContent,
          bytes: finalContent.length,
        },
        ...(toolExecutions.length > 0 ? { toolExecutions } : {}),
        model: resolvedModelTag,
        budget,
        timeoutMs,
      },
    }),
    shouldCommitPersistence
      ? writeAgentOutput({
          conversationId,
          agentName,
          stage: agentName,
          schemaVersion: '2.0.0',
          model: resolvedModelTag,
          validatedJson: { content: finalContent },
          executionTime: durationMs,
          tokenUsage: estimatedTokens,
          attempt,
        })
      : Promise.resolve(null),
    shouldCommitPersistence
      ? writeExecutiveMemoryRecord({
          conversationId,
          agentName,
          contentMd: finalContent,
          filePath: targetFile,
          tokenCount: estimatedTokens,
          durationMs,
          consumedInferenceIds: [],
        })
      : Promise.resolve('buffered'),
    writeHistoryLog(conversationId, agentName, stageTelemetryStatus, historyMsg),
  ]);

  // Mirror committed outputs into the in-memory StageLedger for downstream stages in the same run
  const fieldName = (OWNERSHIP as Record<string, readonly string[]>)[agentName]?.[0];
  if (fieldName && ledger && shouldCommitPersistence) {
    const rawState = ledger.getState() as unknown as Record<string, unknown>;
    if (agentName === 'Coder' && targetFile) {
      const currentCoder = ledger.read('coder') || {};
      currentCoder[targetFile] = { content: finalContent };
      rawState.coder = currentCoder;
    } else {
      rawState[fieldName] = { content: finalContent };
    }
  }

  return inferenceId || 'ok';
}
