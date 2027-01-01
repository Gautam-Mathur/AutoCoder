/**
 * @fileoverview Persistence repository helpers for VerificationRun database records.
 * Abstracts Prisma queries used to store and look up verification cycle outcomes per pipeline run.
 */
import { prisma } from '../../db';

/**
 * Retrieves the most recent VerificationRun record for a given conversation and pipeline run.
 */
export async function findLatestVerificationRun(conversationId: string, pipelineRunId: string) {
  return prisma.verificationRun.findFirst({
    where: { conversationId, pipelineRunId },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Persists a new VerificationRun record capturing cycle results, workspace hash, failures, and warnings.
 */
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
