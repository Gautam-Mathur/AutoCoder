/**
 * @module pipeline-lifecycle
 * Barrel facade re-exporting pipeline event bus, abort state/helpers,
 * infrastructure pause recovery, execution history logging, request
 * classification, and preview workspace utilities.
 */

export { pipelineEvents, type PipelineEventCallback } from './pipeline-event-bus';
export {
  activePipelines,
  pipelineAbortControllers,
  abortedBeforeRegistration,
  getPipelineAbortSignal,
  isPipelineAborted,
  abortPipelineExecution,
  isAbortError,
} from './pipeline-abort';
export {
  isInfrastructureError,
  handleInfrastructurePause,
} from './pipeline-infra-recovery';
export {
  writeHistoryLog,
  writeRichTelemetryLog,
} from './pipeline-history';
export { classifyIsSoftwareRequest } from './request-classifier';
export {
  previewProcesses,
  stopPreviewProcess,
  launchVSCodePreview,
} from './pipeline-preview';
