/**
 * @module pipeline-events
 * Provides sequenced persistence of pipeline events into SQLite via Prisma
 * transactions with retry-on-contention handling.
 */

import { prisma } from '../../db';

/**
 * Appends a monotonically sequenced `PipelineEvent` record for a pipeline run.
 *
 * Uses a Prisma transaction to read the latest sequence number and insert `latest + 1`,
 * retrying up to 5 times with linear backoff on transient sequence/lock collisions.
 *
 * @param params - Event metadata and JSON-serializable payload to persist.
 * @returns The created Prisma `PipelineEvent` record.
 */
export async function appendPipelineEvent(params: {
  conversationId: string;
  pipelineRunId: string;
  eventType: string;
  stageName?: string;
  payload: unknown;
}) {
  let attempts = 0;
  while (attempts < 5) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Determine the next per-run sequence number inside the transaction
        const latest = await tx.pipelineEvent.findFirst({
          where: {
            pipelineRunId: params.pipelineRunId,
          },
          orderBy: {
            sequence: 'desc',
          },
          select: {
            sequence: true,
          },
        });

        const sequence = (latest?.sequence ?? 0) + 1;

        return tx.pipelineEvent.create({
          data: {
            conversationId: params.conversationId,
            pipelineRunId: params.pipelineRunId,
            sequence,
            eventType: params.eventType,
            stageName: params.stageName,
            payload: JSON.stringify(params.payload),
          },
        });
      });
    } catch (err: any) {
      // Retry with brief backoff on concurrent write/SQLite lock contention
      attempts++;
      if (attempts >= 5) throw err;
      await new Promise((r) => setTimeout(r, 10 * attempts));
    }
  }
}
