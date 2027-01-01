/**
 * @module pipeline-event-bus
 * Shared in-memory EventEmitter bus and callback type used to stream real-time
 * pipeline lifecycle, stage, and model residency events to subscribers.
 */

import { EventEmitter } from 'events';

/**
 * Callback signature for consuming structured pipeline lifecycle and agent events.
 */
export type PipelineEventCallback = (event: {
  type: string;
  agent?: string;
  message: string;
  data?: any;
}) => void;

/**
 * Global EventEmitter instance keyed by `event:<conversationId>` for live SSE/UI streaming.
 */
export const pipelineEvents = new EventEmitter();
// Allow up to 100 concurrent SSE/listener subscriptions before Node warns about listener leaks
pipelineEvents.setMaxListeners(100);
