import { cancelConversationPipelineState } from './pipeline-state-repo';
import { stopOllamaKeepAlive } from '../inference';
import { stopPreviewProcess } from './pipeline-preview';

const globalLifecycle = global as unknown as {
  __autocoderPipelineAbortState?: {
    activePipelines: Set<string>;
    pipelineAbortControllers: Map<string, AbortController>;
    abortedBeforeRegistration: Set<string>;
  };
};

if (!globalLifecycle.__autocoderPipelineAbortState) {
  globalLifecycle.__autocoderPipelineAbortState = {
    activePipelines: new Set<string>(),
    pipelineAbortControllers: new Map<string, AbortController>(),
    abortedBeforeRegistration: new Set<string>(),
  };
}

export const activePipelines = globalLifecycle.__autocoderPipelineAbortState.activePipelines;
export const pipelineAbortControllers = globalLifecycle.__autocoderPipelineAbortState.pipelineAbortControllers;
export const abortedBeforeRegistration = globalLifecycle.__autocoderPipelineAbortState.abortedBeforeRegistration;

export function getPipelineAbortSignal(conversationId: string): AbortSignal | undefined {
  return pipelineAbortControllers.get(conversationId)?.signal;
}

export function isPipelineAborted(conversationId: string, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (abortedBeforeRegistration.has(conversationId)) return true;
  return Boolean(pipelineAbortControllers.get(conversationId)?.signal?.aborted);
}

export async function abortPipelineExecution(conversationId: string): Promise<void> {
  abortedBeforeRegistration.add(conversationId);
  stopPreviewProcess(conversationId);
  const controller = pipelineAbortControllers.get(conversationId);
  if (controller) {
    controller.abort();
    pipelineAbortControllers.delete(conversationId);
  }
  activePipelines.delete(conversationId);
  if (activePipelines.size === 0) {
    stopOllamaKeepAlive();
  }

  try {
    await cancelConversationPipelineState(conversationId);
  } catch (e) {
    console.error(`Failed to update database status to Cancelled for ${conversationId}:`, e);
  }
}

export function isAbortError(err: any, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err) return false;
  if (err.name === 'TimeoutError') return false;
  if (err.name === 'DOMException' && String(err.message || '').toLowerCase().includes('timeout')) return false;
  const msg = String(err.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('timed out')) return false;
  if (err.name === 'AbortError') return true;
  if (err.name === 'DOMException' && msg.includes('abort')) return true;
  return (
    msg.includes('aborted by signal') ||
    msg.includes('the user aborted a request') ||
    msg.includes('aborted during tool execution') ||
    msg.includes('aborted before inference') ||
    (msg.includes('operation was aborted') && !msg.includes('timeout'))
  );
}
