/**
 * @module pipeline-recovery
 * Coordinates safe pipeline startup and automatic crash/restart recovery for
 * `Active` conversations whose in-process worker died or was orphaned.
 */

import { prisma } from '../../db';
import { runOrchestrator } from './orchestrator';
import { acquirePipelineLease, releasePipelineLease } from './pipeline-lease';
import {
  abortedBeforeRegistration,
  activePipelines,
  type PipelineEventCallback,
} from './pipeline-lifecycle';

/**
 * Global singleton state tracking throttled recovery scans and in-flight pipeline launches.
 */
const globalRecoveryState = global as unknown as {
  __autocoderRecoveryState?: {
    inFlight?: Promise<string[]>;
    lastScanAt: number;
  };
  __autocoderLaunchingPipelines?: Set<string>;
};

if (!globalRecoveryState.__autocoderRecoveryState) {
  globalRecoveryState.__autocoderRecoveryState = { lastScanAt: 0 };
}
if (!globalRecoveryState.__autocoderLaunchingPipelines) {
  globalRecoveryState.__autocoderLaunchingPipelines = new Set<string>();
}

/**
 * Set of conversation IDs currently transitioning through lease acquisition and orchestrator launch.
 */
const launchingPipelines = globalRecoveryState.__autocoderLaunchingPipelines;

/**
 * Launches the pipeline orchestrator in the background if the conversation is not
 * already aborted, active, or launching in this process and a lease can be claimed.
 *
 * @param conversationId - Target conversation identifier.
 * @param userPrompt - Prompt text passed to the orchestrator.
 * @param onEvent - Optional event callback for initial attachment/stage messages.
 * @param startStage - Optional stage name to resume from.
 * @param options - Optional launch flags (`reclaimIfUnownedInProcess` defaults to `true`).
 * @returns Object indicating whether a new background orchestrator execution was started.
 */
export async function startPipelineIfUnowned(
  conversationId: string,
  userPrompt: string,
  onEvent?: PipelineEventCallback,
  startStage?: string,
  options?: { reclaimIfUnownedInProcess?: boolean }
): Promise<{ started: boolean }> {
  if (
    abortedBeforeRegistration.has(conversationId) ||
    activePipelines.has(conversationId) ||
    launchingPipelines.has(conversationId)
  ) {
    return { started: false };
  }

  launchingPipelines.add(conversationId);
  try {
    // Because activePipelines + launchingPipelines are globalThis-backed singletons,
    // if neither tracks conversationId, any leftover DB leaseOwner belongs to a dead server process.
    const forceReclaim = options?.reclaimIfUnownedInProcess ?? true;
    const lease = await acquirePipelineLease(conversationId, { forceReclaim });
    if (!lease.acquired) {
      return { started: false };
    }

    // Fire-and-forget orchestrator loop; release lease as FAILED if an unhandled rejection escapes
    runOrchestrator(
      conversationId,
      userPrompt,
      onEvent || (() => {}),
      undefined,
      startStage,
      lease.ownerId
    ).catch(async () => {
      await releasePipelineLease(conversationId, lease.ownerId, 'FAILED');
    });

    return { started: true };
  } finally {
    launchingPipelines.delete(conversationId);
  }
}

/**
 * Automatically resumes any `Active` conversation whose background pipeline worker died
 * (e.g. after a server restart or crash), preventing pipelines from stalling silently.
 *
 * @param options - Optional filter specifying a single `targetConversationId` to inspect immediately.
 * @returns List of conversation IDs whose stalled pipelines were resumed.
 */
export async function recoverStalledActivePipelines(options?: {
  targetConversationId?: string;
}): Promise<string[]> {
  if (process.env.MOCK_INFERENCE === 'true') {
    return [];
  }

  const recState = globalRecoveryState.__autocoderRecoveryState!;
  const targetId = options?.targetConversationId;

  // Coalesce concurrent global scans and throttle broad scans to at most once every 10 seconds
  if (!targetId) {
    if (recState.inFlight) return recState.inFlight;
    if (Date.now() - recState.lastScanAt < 10_000) return [];
  }

  const runScan = async (): Promise<string[]> => {
    recState.lastScanAt = Date.now();
    const resumed: string[] = [];
    try {
      const candidates = await prisma.conversation.findMany({
        where: {
          status: 'Active',
          ...(targetId ? { id: targetId } : {}),
        },
        include: { pipelineRun: true },
        orderBy: { updatedAt: 'desc' },
        take: targetId ? 1 : 5,
      });

      for (const conv of candidates) {
        if (
          abortedBeforeRegistration.has(conv.id) ||
          activePipelines.has(conv.id) ||
          launchingPipelines.has(conv.id)
        ) {
          continue;
        }
        // Skip conversations whose PipelineRun already reached a terminal state
        const run = conv.pipelineRun;
        if (run && (run.state === 'CANCELLED' || run.state === 'COMPLETED')) {
          continue;
        }

        const promptText = conv.originalPrompt || conv.title || 'Software development request';
        const resumeStage = conv.currentStage && conv.currentStage !== 'Queen' ? conv.currentStage : undefined;
        const launch = await startPipelineIfUnowned(conv.id, promptText, undefined, resumeStage, {
          reclaimIfUnownedInProcess: true,
        });
        if (launch.started) {
          resumed.push(conv.id);
          console.log(
            `[Recovery] Auto-resumed stalled Active pipeline "${conv.id}" at stage ${conv.currentStage || 'Queen'}.`
          );
        }
      }
    } catch (err) {
      console.error('[Recovery] Stalled pipeline scan failed:', err);
    }
    return resumed;
  };

  if (targetId) {
    return runScan();
  }

  recState.inFlight = runScan().finally(() => {
    recState.inFlight = undefined;
  });
  return recState.inFlight;
}
