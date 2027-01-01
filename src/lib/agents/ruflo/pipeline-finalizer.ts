/**
 * @module pipeline-finalizer
 * Runs final release validation gates (deterministic security scan and final
 * pipeline quality gate), flushes generated files to disk, records GateDecision
 * audit rows, and transitions completed pipeline state.
 */

import { prisma } from '../../db';
import { evaluateFinalPipelineGate } from './final-gate';
import { assertPipelineLease } from './pipeline-lease';
import { launchVSCodePreview, type PipelineEventCallback } from './pipeline-lifecycle';
import { validateSecurityGate } from './security-gate';
import { flushVfsToDisk } from './vfs';

/**
 * Executes final release gates and marks a conversation pipeline as completed.
 *
 * Flushes the Virtual File System to disk, verifies lease ownership, records
 * deterministic `SECURITY_GATE` and `QUALITY_GATE` decisions, prepares the
 * sandboxed preview workspace, and atomically updates Conversation/PipelineRun status.
 *
 * @param params - Conversation, run, lease owner, and event emitter context.
 */
export async function finalizePipelineRelease(params: {
  conversationId: string;
  pipelineRunId: string;
  leaseOwnerId: string;
  emit: PipelineEventCallback;
}): Promise<void> {
  const { conversationId, pipelineRunId, leaseOwnerId, emit } = params;

  // Flush VFS and confirm lease ownership before running final release checks
  await flushVfsToDisk(conversationId);
  await assertPipelineLease(conversationId, leaseOwnerId);

  // Materialize VFS files for deterministic security gate inspection
  const vfsRecordsForGate = await prisma.virtualFile.findMany({ where: { conversationId } });
  const vfsMapForGate: Record<string, string> = {};
  for (const vf of vfsRecordsForGate) {
    vfsMapForGate[vf.filePath] = vf.content;
  }

  // Record deterministic security gate decision in audit log
  const securityGateRes = validateSecurityGate(vfsMapForGate);
  if (pipelineRunId) {
    await prisma.gateDecision.create({
      data: {
        conversationId,
        pipelineRunId,
        stageName: 'Security',
        gateName: 'SECURITY_GATE',
        decision: securityGateRes.passed ? 'PASSED' : 'BLOCKED',
        actor: 'SYSTEM',
        reason: securityGateRes.passed
          ? 'DETERMINISTIC_SCAN_CLEAN'
          : `SECURITY_HARD_BLOCK: ${securityGateRes.blocking.map((b) => b.message).join('; ')}`,
      },
    });
  }

  // Evaluate holistic final pipeline gate across artifacts, verification, and security
  const finalGate = await evaluateFinalPipelineGate(conversationId, pipelineRunId, leaseOwnerId);
  if (!finalGate.valid) {
    if (pipelineRunId) {
      await prisma.gateDecision.create({
        data: {
          conversationId,
          pipelineRunId,
          stageName: 'Reviewer',
          gateName: 'QUALITY_GATE',
          decision: 'BLOCKED',
          actor: 'SYSTEM',
          reason: finalGate.errors.join('; '),
        },
      });
    }
    const gateErr = `Final Pipeline Gate Validation Failed: ${finalGate.errors.join('; ')}`;
    emit({ type: 'PIPELINE_ERROR', message: gateErr });
    throw new Error(gateErr);
  }

  if (pipelineRunId) {
    await prisma.gateDecision.create({
      data: {
        conversationId,
        pipelineRunId,
        stageName: 'Reviewer',
        gateName: 'QUALITY_GATE',
        decision: 'PASSED',
        actor: 'SYSTEM',
        reason: 'FINAL_GATE_PASSED',
      },
    });
  }

  // Prepare disk workspace preview notice before marking run completed
  await launchVSCodePreview(conversationId, emit);

  /**
   * Terminal status string stored on the Conversation record upon successful release.
   */
  const PIPELINE_COMPLETED_STATUS = 'Completed';
  // Atomically commit terminal Completed/COMPLETED states across Conversation and PipelineRun
  await prisma.$transaction([
    prisma.conversation.update({
      where: { id: conversationId },
      data: { status: PIPELINE_COMPLETED_STATUS },
    }),
    prisma.pipelineRun.update({
      where: { id: pipelineRunId },
      data: { state: 'COMPLETED' },
    }),
  ]);

  emit({
    type: 'PIPELINE_COMPLETE',
    message: '🎉 AutoCoder Hybrid v2 Pipeline executed successfully!',
  });
}
