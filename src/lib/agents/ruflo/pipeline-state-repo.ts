/**
 * @module pipeline-state-repo
 * Repository of Prisma queries and state mutations for pipeline runs,
 * conversation pause/cancel transitions, failed stage diagnostics, and accepted artifacts.
 */

import { prisma } from '../../db';

/**
 * Looks up the `PipelineRun.id` associated with a conversation, if one exists.
 *
 * @param conversationId - Target conversation identifier.
 * @returns The `PipelineRun` ID or undefined when no run exists.
 */
export async function findPipelineRunIdForConversation(conversationId: string): Promise<string | undefined> {
  const row = await prisma.pipelineRun.findUnique({
    where: { conversationId },
    select: { id: true },
  });
  return row?.id;
}

/**
 * Marks a conversation as `Cancelled` and clears any active lease on its `PipelineRun`.
 *
 * @param conversationId - Target conversation identifier.
 */
export async function cancelConversationPipelineState(conversationId: string): Promise<void> {
  const updated = await prisma.conversation.updateMany({
    where: { id: conversationId },
    data: { status: 'Cancelled' },
  });
  // Only upsert PipelineRun if the parent Conversation row exists (respects foreign key constraints)
  if (updated.count > 0) {
    await prisma.pipelineRun.upsert({
      where: { conversationId },
      update: { state: 'CANCELLED', leaseOwner: null, leaseExpiresAt: null },
      create: { conversationId, state: 'CANCELLED' },
    });
  }
}

/**
 * Transitions a conversation to `Paused` and releases its `PipelineRun` lease.
 *
 * @param conversationId - Target conversation identifier.
 */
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

/**
 * Retrieves recorded validation error strings from failed attempts of a stage,
 * ordered chronologically by attempt number.
 *
 * @param pipelineRunId - Pipeline run identifier.
 * @param stageName - Stage name to inspect.
 * @returns Array of objects containing non-null `validationErrors` payloads.
 */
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

/**
 * Lists metadata summaries for all `ACCEPTED` artifact versions in a conversation,
 * optionally scoped to a specific `pipelineRunId`.
 *
 * @param conversationId - Target conversation identifier.
 * @param pipelineRunId - Optional pipeline run identifier filter.
 * @returns Accepted artifact summaries ordered newest version first.
 */
export async function findAcceptedArtifactSummaries(conversationId: string, pipelineRunId?: string) {
  return prisma.artifactVersion.findMany({
    where: { conversationId, ...(pipelineRunId ? { pipelineRunId } : {}), state: 'ACCEPTED' },
    select: { id: true, filePath: true, version: true, contentHash: true },
    orderBy: { version: 'desc' },
  });
}
