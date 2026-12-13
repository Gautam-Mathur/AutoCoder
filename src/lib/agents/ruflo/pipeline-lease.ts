import { randomUUID } from 'crypto';
import { prisma } from '../../db';

// Keep per-renewal lease at 3 minutes (heartbeat renews every 15s); dead process leases are reclaimed immediately.
const LEASE_MS = 180_000;

const globalLeaseBoot = global as unknown as { __autocoderProcessBootId?: string };
if (!globalLeaseBoot.__autocoderProcessBootId) {
  globalLeaseBoot.__autocoderProcessBootId = randomUUID().slice(0, 8);
}
export const PROCESS_BOOT_ID = globalLeaseBoot.__autocoderProcessBootId;

export function isDeadProcessLeaseOwner(leaseOwner: string | null | undefined): boolean {
  if (!leaseOwner || typeof leaseOwner !== 'string') return false;
  const sepIdx = leaseOwner.indexOf(':');
  if (sepIdx <= 0) return false;
  const bootPrefix = leaseOwner.slice(0, sepIdx);
  return bootPrefix !== PROCESS_BOOT_ID;
}

export interface PipelineLease {
  conversationId: string;
  ownerId: string;
  acquired: boolean;
}

export async function acquirePipelineLease(
  conversationId: string,
  options?: { forceReclaim?: boolean }
): Promise<PipelineLease> {
  const ownerId = `${PROCESS_BOOT_ID}:${randomUUID()}`;
  const now = new Date();
  const expires = new Date(now.getTime() + LEASE_MS);

  const acquired = await prisma.$transaction(async (tx) => {
    const run = await tx.pipelineRun.findUnique({
      where: { conversationId },
    });

    if (!run) {
      await tx.pipelineRun.create({
        data: {
          conversationId,
          state: 'RUNNING',
          leaseOwner: ownerId,
          leaseExpiresAt: expires,
        },
      });

      return true;
    }

    const leaseExpired =
      !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= now.getTime();
    const deadProcess = isDeadProcessLeaseOwner(run.leaseOwner);

    const available =
      options?.forceReclaim === true ||
      run.leaseOwner === null ||
      leaseExpired ||
      deadProcess ||
      run.state === 'QUEUED' ||
      run.state === 'PAUSED' ||
      run.state === 'FAILED' ||
      run.state === 'COMPLETED';

    if (!available) return false;

    await tx.pipelineRun.update({
      where: { conversationId },
      data: {
        state: 'RUNNING',
        leaseOwner: ownerId,
        leaseExpiresAt: expires,
        attempt: { increment: 1 },
      },
    });

    return true;
  });

  return {
    conversationId,
    ownerId,
    acquired,
  };
}

export async function renewPipelineLease(
  conversationId: string,
  ownerId: string
): Promise<boolean> {
  const now = new Date();
  const expires = new Date(now.getTime() + LEASE_MS);

  const updated = await prisma.pipelineRun.updateMany({
    where: {
      conversationId,
      leaseOwner: ownerId,
      state: 'RUNNING',
    },
    data: {
      leaseExpiresAt: expires,
    },
  });

  return updated.count === 1;
}

export async function releasePipelineLease(
  conversationId: string,
  ownerId: string,
  finalState?: string
): Promise<void> {
  await prisma.pipelineRun.updateMany({
    where: {
      conversationId,
      leaseOwner: ownerId,
    },
    data: {
      leaseOwner: null,
      leaseExpiresAt: null,
      ...(finalState ? { state: finalState } : {}),
    },
  });
}

export async function assertPipelineLease(
  conversationId: string,
  ownerId: string
): Promise<void> {
  const now = new Date();
  const run = await prisma.pipelineRun.findUnique({
    where: { conversationId },
  });

  if (!run) {
    throw new Error(`Pipeline lease assertion failed: no pipeline run found for conversation ${conversationId}`);
  }

  if (run.leaseOwner !== ownerId) {
    throw new Error(`Pipeline lease assertion failed: worker ${ownerId} is not lease owner (${run.leaseOwner})`);
  }

  if (run.leaseExpiresAt && run.leaseExpiresAt.getTime() <= now.getTime()) {
    // Self-healing renewal attempt: if the current worker is still running and is the designated leaseOwner,
    // extend the lease instead of throwing a fatal error.
    const renewed = await renewPipelineLease(conversationId, ownerId);
    if (!renewed) {
      throw new Error(`Pipeline lease assertion failed: lease for worker ${ownerId} expired at ${run.leaseExpiresAt.toISOString()}`);
    }
  }
}

export function startLeaseHeartbeat(
  conversationId: string,
  ownerId: string,
  onLeaseLost?: () => void,
  intervalMs = 15_000
): () => void {
  const timer = setInterval(async () => {
    try {
      const renewed = await renewPipelineLease(conversationId, ownerId);
      if (!renewed) {
        clearInterval(timer);
        if (onLeaseLost) onLeaseLost();
      }
    } catch (e) {
      console.error(`Lease heartbeat renewal error for ${conversationId}:`, e);
    }
  }, intervalMs);

  if (typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }

  return () => clearInterval(timer);
}
