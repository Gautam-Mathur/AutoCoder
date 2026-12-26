import { EventEmitter } from 'events';

export type PipelineEventCallback = (event: {
  type: string;
  agent?: string;
  message: string;
  data?: any;
}) => void;

export const pipelineEvents = new EventEmitter();
pipelineEvents.setMaxListeners(100);
