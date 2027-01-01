/**
 * @module pipeline-infra-recovery
 * Detects transient LLM host/network infrastructure failures and transitions
 * affected pipelines into a resumable `Paused` state with user-facing diagnostics.
 */

import type { PipelineEventCallback } from './pipeline-event-bus';
import { writeHistoryLog } from './pipeline-history';
import { pauseConversationPipelineState } from './pipeline-state-repo';

/**
 * Lowercase error message substrings indicating a transient LLM host or socket outage.
 */
const INFRA_ERROR_SIGNATURES = [
  'ollama is not running',
  'connect econnrefused',
  'enotfound',
  'terminated',
  'other side closed',
  'und_err_socket',
  'fetch failed',
  'socket hung up',
  'econnreset',
] as const;

/**
 * Checks whether an error represents a transient infrastructure/connectivity failure
 * (e.g., Ollama daemon unreachable or socket dropped) rather than a logic/contract fault.
 *
 * @param err - Caught error object or value.
 * @returns True if message, cause, or error code matches a known infrastructure signature.
 */
export function isInfrastructureError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code ?? '').toLowerCase();
  const causeMsg = String(err?.cause?.message || '').toLowerCase();
  return (
    INFRA_ERROR_SIGNATURES.some((sig) => msg.includes(sig) || causeMsg.includes(sig)) ||
    code === 'und_err_socket' ||
    code === 'econnreset' ||
    code === 'econnrefused'
  );
}

/**
 * Pauses a pipeline after an infrastructure interruption, emitting a recoverable
 * `PIPELINE_ERROR` notification and persisting both DB pause state and history logs.
 *
 * @param conversationId - Target conversation identifier.
 * @param onEvent - Callback used to broadcast the pause notice to connected clients.
 * @param errorMessage - Underlying infrastructure error message.
 */
export async function handleInfrastructurePause(
  conversationId: string,
  onEvent: PipelineEventCallback,
  errorMessage: string
): Promise<void> {
  onEvent({
    type: 'PIPELINE_ERROR',
    message:
      `⚠️ INFRASTRUCTURE INTERRUPTION: LLM host connection interrupted.\n` +
      `Error: ${errorMessage}\n` +
      `Pipeline paused. All progress saved. Click Resume Pipeline to continue.`,
  });
  // Release lease and mark conversation Paused so progress can be resumed cleanly
  await pauseConversationPipelineState(conversationId);
  await writeHistoryLog(
    conversationId,
    'System',
    'Failed',
    `Pipeline paused due to infrastructure interruption: ${errorMessage}`
  );
}
