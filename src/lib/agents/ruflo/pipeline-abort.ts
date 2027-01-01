/**
 * @module pipeline-abort
 * Manages in-process pipeline cancellation state, AbortControllers, early-abort
 * race tracking, and abort-error classification across active conversation runs.
 */

import { cancelConversationPipelineState } from './pipeline-state-repo';
import { stopOllamaKeepAlive } from '../inference';
import { stopPreviewProcess } from './pipeline-preview';

/**
 * Global singleton container preserving pipeline abort state across Next.js hot reloads.
 */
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

/**
 * Set of conversation IDs with currently executing in-process pipeline workers.
 */
export const activePipelines = globalLifecycle.__autocoderPipelineAbortState.activePipelines;

/**
 * Map from conversation ID to the internal AbortController governing its active run.
 */
export const pipelineAbortControllers = globalLifecycle.__autocoderPipelineAbortState.pipelineAbortControllers;

/**
 * Set of conversation IDs aborted before their orchestrator registered an AbortController.
 */
export const abortedBeforeRegistration = globalLifecycle.__autocoderPipelineAbortState.abortedBeforeRegistration;

/**
 * Returns the active AbortSignal for a conversation's pipeline run, if registered.
 *
 * @param conversationId - Target conversation identifier.
 * @returns The run's AbortSignal, or undefined if no active controller exists.
 */
export function getPipelineAbortSignal(conversationId: string): AbortSignal | undefined {
  return pipelineAbortControllers.get(conversationId)?.signal;
}

/**
 * Checks whether a conversation pipeline has been aborted via signal, early-abort flag,
 * or its registered controller.
 *
 * @param conversationId - Target conversation identifier.
 * @param signal - Optional caller-supplied AbortSignal to check first.
 * @returns True if the pipeline should treat execution as aborted.
 */
export function isPipelineAborted(conversationId: string, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (abortedBeforeRegistration.has(conversationId)) return true;
  return Boolean(pipelineAbortControllers.get(conversationId)?.signal?.aborted);
}

/**
 * Aborts an active or pending pipeline run, stops its preview process and Ollama
 * keep-alive (when no runs remain), and persists `Cancelled` state in SQLite.
 *
 * @param conversationId - Target conversation identifier to cancel.
 */
export async function abortPipelineExecution(conversationId: string): Promise<void> {
  // Record early-abort marker in case orchestrator startup is still awaiting lease acquisition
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

  // Persist cancellation state across Conversation and PipelineRun records
  try {
    await cancelConversationPipelineState(conversationId);
  } catch (e) {
    console.error(`Failed to update database status to Cancelled for ${conversationId}:`, e);
  }
}

/**
 * Determines whether a thrown error represents an explicit abort/cancellation
 * rather than a network/request timeout or runtime failure.
 *
 * @param err - Caught error value.
 * @param signal - Optional AbortSignal associated with the cancelled execution.
 * @returns True when the error corresponds to pipeline cancellation.
 */
export function isAbortError(err: any, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err) return false;
  // Explicitly exclude timeout errors so transient inference timeouts are not misclassified as user aborts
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
