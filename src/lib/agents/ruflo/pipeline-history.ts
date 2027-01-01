/**
 * @module pipeline-history
 * Provides best-effort persistence helpers for writing stage execution logs
 * and structured JSON telemetry into SQLite `ExecutionHistory`.
 */

import { prisma } from '../../db';
import type { PipelineEventCallback } from './pipeline-event-bus';

/**
 * Persists a plain-text stage execution log entry to `ExecutionHistory`.
 * Errors are logged and swallowed so telemetry failures never abort the pipeline.
 *
 * @param conversationId - Target conversation identifier.
 * @param stage - Stage or component name emitting the log.
 * @param status - Execution status string (e.g. `'Completed'`, `'Failed'`).
 * @param message - Human-readable log message.
 */
export async function writeHistoryLog(conversationId: string, stage: string, status: string, message: string) {
  try {
    await prisma.executionHistory.create({
      data: {
        conversationId,
        stage,
        status,
        logs: message,
      },
    });
  } catch (e) {
    console.error('Failed to write history log:', e);
  }
}

/**
 * Persists structured JSON telemetry for an agent execution into `ExecutionHistory`.
 * Errors are logged and swallowed to keep telemetry non-fatal.
 *
 * @param params - Telemetry metadata and optional rich log payload.
 */
export async function writeRichTelemetryLog(params: {
  conversationId: string;
  agentName: string;
  status: string;
  richLog?: any;
  onEvent?: PipelineEventCallback;
}): Promise<void> {
  try {
    await prisma.executionHistory.create({
      data: {
        conversationId: params.conversationId,
        stage: params.agentName,
        status: params.status,
        logs: JSON.stringify(params.richLog || {}),
      },
    });
  } catch (e) {
    console.error('Failed to write rich telemetry log:', e);
  }
}
