/**
 * @module pipeline-lease
 * Implements distributed SQLite-backed execution leases for pipeline runs.
 * Prevents duplicate concurrent workers per conversation, detects dead server
 * processes via boot-ID prefixes, and maintains lease liveness via heartbeats.
 */

import { randomUUID } from 'crypto';
import { prisma } from '../../db';

/**
 * Duration (in milliseconds) granted on each lease acquisition or heartbeat renewal.
 */
// Keep per-renewal lease at 3 minutes (heartbeat renews every 15s); dead process leases are reclaimed immediately.
const LEASE_MS = 180_000;

/**
 * Global container caching the current server process's short boot identifier.
 */
const globalLeaseBoot = global as unknown as { __autocoderProcessBootId?: string };
if (!globalLeaseBoot.__autocoderProcessBootId) {
  globalLeaseBoot.__autocoderProcessBootId = randomUUID().slice(0, 8);
}

/**
 * Unique 8-character identifier for the current Node.js process boot lifetime,
 * embedded as a prefix in every `leaseOwner` string to detect crashed prior processes.
 */
export const PROCESS_BOOT_ID = globalLeaseBoot.__autocoderProcessBootId;

/**
 * Checks whether a stored `leaseOwner` (`<bootId>:<uuid>`) originated from a previous,
 * now-dead server process rather than the current process.
 *
 * @param leaseOwner - Lease owner string stored on `PipelineRun`.
 * @returns True if `leaseOwner` carries a boot prefix different from `PROCESS_BOOT_ID`.
 */
export function isDeadProcessLeaseOwner(leaseOwner: string | null | undefined): boolean {
  if (!leaseOwner || typeof leaseOwner !== 'string') return false;
  const sepIdx = leaseOwner.indexOf(':');
  if (sepIdx <= 0) return false;
  const bootPrefix = leaseOwner.slice(0, sepIdx);
  return bootPrefix !== PROCESS_BOOT_ID;
}

/**
 * Result of attempting to acquire an exclusive lease on a conversation's pipeline run.
 */
export interface PipelineLease {
  conversationId: string;
  ownerId: string;
  acquired: boolean;
}

/**
 * Atomically acquires or reclaims an exclusive execution lease for `conversationId`.
 *
 * Creates the `PipelineRun` row if absent, or claims it inside a transaction when
 * unowned, expired, owned by a dead process, in a non-running state, or `forceReclaim` is set.
 *
 * @param conversationId - Target conversation identifier.
 * @param options - Optional acquisition flags (`forceReclaim` bypasses active-lease checks).
 * @returns Lease handle indicating whether ownership was acquired.
 */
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

    // First run for this conversation: insert row and grant lease immediately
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

    // Lease can be claimed if unowned, expired, left by a dead process, or not actively running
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

/**
 * Extends `leaseExpiresAt` by `LEASE_MS` if `ownerId` still owns the `RUNNING` pipeline.
 *
 * @param conversationId - Target conversation identifier.
 * @param ownerId - Lease owner token claiming the renewal.
 * @returns True if exactly one matching `RUNNING` record was renewed.
 */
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

/**
 * Releases the pipeline lease held by `ownerId`, clearing lease fields and
 * optionally transitioning `PipelineRun.state` to `finalState`.
 *
 * @param conversationId - Target conversation identifier.
 * @param ownerId - Lease owner token being released.
 * @param finalState - Optional terminal or paused state (e.g. `'COMPLETED'`, `'CANCELLED'`, `'FAILED'`).
 */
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

/**
 * Verifies that `ownerId` still holds a valid lease for `conversationId`, throwing
 * if the run is missing, owned by another worker, or expired and unrenewable.
 *
 * @param conversationId - Target conversation identifier.
 * @param ownerId - Expected lease owner token.
 */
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

/**
 * Starts a background interval timer that periodically renews the pipeline lease
 * and invokes `onLeaseLost` if renewal fails because ownership was revoked.
 *
 * @param conversationId - Target conversation identifier.
 * @param ownerId - Active lease owner token to renew.
 * @param onLeaseLost - Optional callback triggered when the worker loses its lease.
 * @param intervalMs - Heartbeat renewal cadence in milliseconds (defaults to 15,000 ms).
 * @returns Cleanup function that stops the heartbeat interval.
 */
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

  // Unref timer so background heartbeats do not block graceful process shutdown
  if (typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }

  return () => clearInterval(timer);
}
