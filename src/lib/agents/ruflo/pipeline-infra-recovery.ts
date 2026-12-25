import type { PipelineEventCallback } from './pipeline-event-bus';
import { writeHistoryLog } from './pipeline-history';
import { pauseConversationPipelineState } from './pipeline-state-repo';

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
  await pauseConversationPipelineState(conversationId);
  await writeHistoryLog(
    conversationId,
    'System',
    'Failed',
    `Pipeline paused due to infrastructure interruption: ${errorMessage}`
  );
}
