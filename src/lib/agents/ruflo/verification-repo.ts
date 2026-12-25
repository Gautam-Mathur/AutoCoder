import { prisma } from '../../db';

export async function findLatestVerificationRun(conversationId: string, pipelineRunId: string) {
  return prisma.verificationRun.findFirst({
    where: { conversationId, pipelineRunId },
    orderBy: { createdAt: 'desc' },
  });
}

export async function createVerificationRunRecord(params: {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  cycle: number;
  workspaceHash: string;
  success: boolean;
  failuresJson: string;
  warningsJson: string;
}) {
  return prisma.verificationRun.create({ data: params });
}
