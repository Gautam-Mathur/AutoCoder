import { prisma } from '../../db';

export async function findPipelineRunIdForConversation(conversationId: string): Promise<string | undefined> {
  const row = await prisma.pipelineRun.findUnique({
    where: { conversationId },
    select: { id: true },
  });
  return row?.id;
}

export async function cancelConversationPipelineState(conversationId: string): Promise<void> {
  const updated = await prisma.conversation.updateMany({
    where: { id: conversationId },
    data: { status: 'Cancelled' },
  });
  if (updated.count > 0) {
    await prisma.pipelineRun.upsert({
      where: { conversationId },
      update: { state: 'CANCELLED', leaseOwner: null, leaseExpiresAt: null },
      create: { conversationId, state: 'CANCELLED' },
    });
  }
}

export async function pauseConversationPipelineState(conversationId: string): Promise<void> {
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { status: 'Paused' },
  });
  await prisma.pipelineRun.updateMany({
    where: { conversationId },
    data: {
      state: 'PAUSED',
      leaseOwner: null,
      leaseExpiresAt: null,
    },
  });
}

export async function findFailedStageExecutionErrors(pipelineRunId: string, stageName: string) {
  return prisma.stageExecution.findMany({
    where: {
      pipelineRunId,
      stageName,
      state: 'FAILED',
      validationErrors: { not: null },
    },
    orderBy: { attempt: 'asc' },
    select: { validationErrors: true },
  });
}

export async function findAcceptedArtifactSummaries(conversationId: string, pipelineRunId?: string) {
  return prisma.artifactVersion.findMany({
    where: { conversationId, ...(pipelineRunId ? { pipelineRunId } : {}), state: 'ACCEPTED' },
    select: { id: true, filePath: true, version: true, contentHash: true },
    orderBy: { version: 'desc' },
  });
}
