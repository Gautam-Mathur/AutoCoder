/**
 * @fileoverview Persistence helper for writing validated stage outputs to the
 * Shared Memory Layer (`AgentOutput` table) inside a Prisma transaction.
 */

import { prisma } from '../db';

/**
 * Parameters required to persist a validated agent stage output record.
 */
export interface WriteAgentOutputParams {
  conversationId: string;
  agentName: string;
  stage: string;
  schemaVersion: string;
  model: string;
  validatedJson: Record<string, any>;
  executionTime: number;
  tokenUsage: number;
  attempt: number;
}

/**
 * Serializes `validatedJson` and stores an `AgentOutput` record inside a database transaction.
 *
 * @param params - Stage execution metadata and validated JSON payload.
 * @returns The created Prisma `AgentOutput` row.
 */
export async function writeAgentOutput(params: WriteAgentOutputParams) {
  const {
    conversationId,
    agentName,
    stage,
    schemaVersion,
    model,
    validatedJson,
    executionTime,
    tokenUsage,
    attempt,
  } = params;

  const jsonStr = JSON.stringify(validatedJson);

  return await prisma.$transaction(async (tx) => {
    // 1. Save main output
    const output = await tx.agentOutput.create({
      data: {
        conversationId,
        agentName,
        stage,
        schemaVersion,
        model,
        validatedJson: jsonStr,
        executionTime,
        tokenUsage,
        attempt,
      },
    });

    return output;
  });
}
