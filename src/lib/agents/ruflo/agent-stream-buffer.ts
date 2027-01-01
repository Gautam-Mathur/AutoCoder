/**
 * @file Streaming output buffer and SSE/draft-staging dispatcher for Ruflo agents.
 * Accumulates incremental model tokens, emits throttled progress events with
 * speculative entity/route extraction, and flushes live code previews to SSD staging.
 */
import { extractLiveStreamingCode } from './code-sanitizer';
import { renderLiveIncrementalPreview } from './contracts/incremental-patcher';
import { writeStagingDraft } from './draft-staging';
import { pipelineEvents, type PipelineEventCallback } from './pipeline-event-bus';

/**
 * Configuration parameters for {@link createAgentStreamChunkHandler}.
 */
export interface AgentStreamBufferParams {
  conversationId: string;
  agentName: string;
  budget: number;
  canonicalTargetFile?: string;
  targetFile?: string;
  fileIndex?: number;
  totalFiles?: number;
  allFiles?: string[];
  patchBaselineContent?: string;
  onEvent: PipelineEventCallback;
}

/**
 * Buffers live token output, emits throttled SSE AGENT_STREAM_PROGRESS events (80ms),
 * and flushes partial previews out-of-band to SSD draft staging every 2.5s (never VirtualFile).
 */
export function createAgentStreamChunkHandler(params: AgentStreamBufferParams): (chunk: string) => void {
  const {
    conversationId,
    agentName,
    budget,
    canonicalTargetFile,
    targetFile,
    fileIndex,
    totalFiles,
    allFiles,
    patchBaselineContent,
    onEvent,
  } = params;

  let tokenCount = 0;
  let chunkBuffer = '';
  let fullAccumulatedText = '';
  let lastEmittedTime = Date.now();
  let lastDraftFlushTime = 0;
  let hasEmittedOutflowStart = false;

  return (chunk: string) => {
    // Approximate token progress (~4 chars/token) and maintain a rolling 4KB tail window for regex previewing
    tokenCount += Math.max(1, Math.round(chunk.length / 4));
    chunkBuffer += chunk;
    fullAccumulatedText += chunk;
    if (chunkBuffer.length > 4000) {
      chunkBuffer = chunkBuffer.slice(-4000);
    }

    // Emit AGENT_OUTFLOW_STARTING once on the first streamed chunk
    if (!hasEmittedOutflowStart) {
      hasEmittedOutflowStart = true;
      const evtOutflow = {
        type: 'AGENT_OUTFLOW_STARTING',
        agent: agentName,
        message:
          canonicalTargetFile && fileIndex && totalFiles
            ? `📤 Synthesizing Outflow into "${canonicalTargetFile}" (${fileIndex}/${totalFiles})...`
            : `📤 Synthesizing Outflow into ${canonicalTargetFile || agentName}...`,
        data: {
          targetFile: canonicalTargetFile,
          fileIndex,
          totalFiles,
          allFiles,
        },
      };
      onEvent(evtOutflow);
      pipelineEvents.emit(`event:${conversationId}`, evtOutflow);
    }

    // Render either an incremental patch preview over baselineContent or extract clean code from raw output
    const liveCode = patchBaselineContent
      ? renderLiveIncrementalPreview({
          baseContent: patchBaselineContent,
          rawStreamingText: fullAccumulatedText,
        })
      : extractLiveStreamingCode(fullAccumulatedText, canonicalTargetFile || targetFile);

    // Flush live preview to SSD draft staging at most once every 2.5s (isolated from authoritative VFS)
    const now = Date.now();
    if (now - lastDraftFlushTime > 2500 && liveCode && liveCode.trim().length > 0 && (canonicalTargetFile || targetFile)) {
      lastDraftFlushTime = now;
      void writeStagingDraft({
        conversationId,
        filePath: canonicalTargetFile || targetFile!,
        stageName: agentName,
        content: liveCode,
      }).catch(() => {});
    }

    // Throttle UI progress events to ~12.5 Hz (80ms) and extract speculative routes, models, and file mentions
    if (now - lastEmittedTime > 80) {
      lastEmittedTime = now;

      // Match HTTP route declarations (e.g., "GET /api/users") in recent output window
      const speculativeApis = Array.from(chunkBuffer.matchAll(/(GET|POST|PUT|DELETE|PATCH)\s+(\/[a-zA-Z0-9_\-\/]+)/gi))
        .map((m) => ({ method: m[1].toUpperCase(), route: m[2] }));
      // Match PascalCase data entity names following model/entity/table/struct keywords
      const speculativeEntities = Array.from(chunkBuffer.matchAll(/(?:model|entity|table|struct)\s+([A-Z][a-zA-Z0-9]+)/gi))
        .map((m) => m[1]);
      // Match referenced source/config/doc file paths with common extensions
      const speculativeFiles = Array.from(chunkBuffer.matchAll(/(?:File:|Path:|`)([a-zA-Z0-9_\-\/]+\.(?:html|css|js|ts|jsx|tsx|json|md))/gi))
        .map((m) => m[1]);

      const evt = {
        type: 'AGENT_STREAM_PROGRESS',
        agent: agentName,
        message:
          canonicalTargetFile && fileIndex && totalFiles
            ? `Streaming agent output for "${canonicalTargetFile}" (${fileIndex}/${totalFiles})...`
            : `Streaming agent output for ${canonicalTargetFile || agentName}...`,
        data: {
          tokenCount,
          maxTokens: budget,
          latestText: chunkBuffer,
          fullText: fullAccumulatedText,
          liveCode,
          targetFile: canonicalTargetFile,
          fileIndex,
          totalFiles,
          allFiles,
          apis: speculativeApis.slice(-5),
          entities: Array.from(new Set(speculativeEntities)).slice(-6),
          files: Array.from(new Set(speculativeFiles)).slice(-8),
        },
      };
      onEvent(evt);
    }
  };
}
