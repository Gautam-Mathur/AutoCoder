import { prisma } from '../db';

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
