/**
 * @fileoverview Durable repair attempt tracking, commit receipt reconciliation, and
 * global repair budget accounting. Implements crash recovery semantics and strict
 * resource limits (wall clock, attempts, conflict retries, model/tool calls).
 */

import { createContentHash } from './contracts/fingerprints';
import type {
  CommitReceipt,
  DurableRepairAttempt,
  FailureId,
  RepairBudget,
  WorkspaceVersion,
} from './repair-types';

/**
 * Initializes a new durable repair attempt in the `PLANNED` state with a
 * deterministic idempotency key derived from run, attempt, revision, and sorted targets.
 */
export function createDurableRepairAttempt(params: {
  workspaceId: string;
  pipelineRunId: string;
  baseRevision: WorkspaceVersion;
  normalizedFailureIds: FailureId[];
  planDigest: string;
  authorizedTargets: string[];
  attemptNumber?: number;
}): DurableRepairAttempt {
  const attemptNumber = params.attemptNumber ?? 1;
  const attemptId = `ATTEMPT-${params.pipelineRunId.slice(0, 8)}-${attemptNumber}-${Date.now()}`;
  const idempotencyKey = createContentHash(
    `${params.pipelineRunId}:${attemptId}:${params.baseRevision}:${params.authorizedTargets.sort().join(',')}`
  );

  return {
    attemptId,
    idempotencyKey,
    workspaceId: params.workspaceId,
    pipelineRunId: params.pipelineRunId,
    baseRevision: params.baseRevision,
    normalizedFailureIds: params.normalizedFailureIds,
    planDigest: params.planDigest,
    authorizedTargets: params.authorizedTargets,
    state: 'PLANNED',
  };
}

/**
 * Records an authoritative commit receipt for a repair attempt and transitions its state to `COMMITTED`.
 */
export function recordCommitReceipt(
  attempt: DurableRepairAttempt,
  committedRevision: WorkspaceVersion,
  contentHash: string
): { attempt: DurableRepairAttempt; receipt: CommitReceipt } {
  const commitReceiptId = `RECEIPT-${attempt.attemptId}`;
  const receipt: CommitReceipt = {
    commitReceiptId,
    attemptId: attempt.attemptId,
    idempotencyKey: attempt.idempotencyKey,
    committedRevision,
    contentHash,
    timestamp: Date.now(),
  };

  const updatedAttempt: DurableRepairAttempt = {
    ...attempt,
    state: 'COMMITTED',
    committedRevision,
    commitReceiptId,
  };

  return { attempt: updatedAttempt, receipt };
}

/**
 * Reconciles repair attempt state after a worker crash or restart (Section 22.1 / Gate 2A).
 * Idempotently determines whether a commit occurred or whether partial recovery is required.
 */
export function reconcileRepairAttemptCrash(
  attempt: DurableRepairAttempt,
  backendReceipts: Map<string, CommitReceipt>
): {
  action: 'resume_verification' | 'safe_to_retry' | 'recovery_required';
  reconciledAttempt: DurableRepairAttempt;
  reason: string;
} {
  const matchingReceipt = backendReceipts.get(attempt.idempotencyKey);

  // 1. If backend has an authoritative commit receipt matching idempotencyKey
  if (matchingReceipt) {
    const reconciledAttempt: DurableRepairAttempt = {
      ...attempt,
      state: 'COMMITTED',
      committedRevision: matchingReceipt.committedRevision,
      commitReceiptId: matchingReceipt.commitReceiptId,
      recoveryNote: `Reconciled from backend commit receipt ${matchingReceipt.commitReceiptId}. Do not re-apply patch.`,
    };
    return {
      action: 'resume_verification',
      reconciledAttempt,
      reason: 'Commit was confirmed in storage. Resuming verification without reapplying patch.',
    };
  }

  // 2. If crash occurred before commit (state was PLANNED or AUTHORIZED)
  if (attempt.state === 'PLANNED' || attempt.state === 'AUTHORIZED') {
    const reconciledAttempt: DurableRepairAttempt = {
      ...attempt,
      recoveryNote: 'Crash occurred before commit. No workspace mutation was applied.',
    };
    return {
      action: 'safe_to_retry',
      reconciledAttempt,
      reason: 'No mutations were committed to storage. Safe to retry within budget.',
    };
  }

  // 3. If crash occurred during staging or in an ambiguous state without a receipt
  const reconciledAttempt: DurableRepairAttempt = {
    ...attempt,
    state: 'RECOVERY_REQUIRED',
    recoveryNote: 'Ambiguous mutation state: attempted staging/commit without authoritative receipt.',
  };
  return {
    action: 'recovery_required',
    reconciledAttempt,
    reason: 'Ambiguous commit state requires operator inspection or backend journal rollback.',
  };
}

/**
 * Allocates an active global `RepairBudget` with default caps (2h wall-clock,
 * 3 repair attempts, 2 conflict retries, 10 model calls, 20 tool calls) unless overridden.
 */
export function createRepairBudget(params: {
  pipelineRunId: string;
  repairOperationId?: string;
  maxWallClockMs?: number;
  maxRepairAttempts?: number;
  maxConflictRetries?: number;
  maxModelInvocations?: number;
  maxToolInvocations?: number;
}): RepairBudget {
  const now = Date.now();
  const maxWallClockMs = params.maxWallClockMs ?? 7200_000;
  return {
    pipelineRunId: params.pipelineRunId,
    repairOperationId: params.repairOperationId ?? `REPAIR-OP-${params.pipelineRunId}`,
    deadlineAt: now + maxWallClockMs,
    maxRepairAttempts: params.maxRepairAttempts ?? 3,
    repairAttemptsUsed: 0,
    maxConflictRetries: params.maxConflictRetries ?? 2,
    conflictRetriesUsed: 0,
    maxModelInvocations: params.maxModelInvocations ?? 10,
    modelInvocationsUsed: 0,
    maxToolInvocations: params.maxToolInvocations ?? 20,
    toolInvocationsUsed: 0,
    state: 'ACTIVE',
  };
}

/**
 * Validates that the budget is still active, within its wall-clock deadline, and has
 * sufficient remaining headroom for optional projected model/tool call counts.
 * Marks the budget `EXHAUSTED` and throws on any violation.
 */
export function assertBudgetAvailable(
  budget: RepairBudget,
  cost?: { modelCalls?: number; toolCalls?: number }
): void {
  if (budget.state === 'EXHAUSTED') {
    throw new Error(`BUDGET_EXHAUSTED: Repair operation ${budget.repairOperationId} has exhausted its budget.`);
  }
  if (budget.state === 'CANCELLED') {
    throw new Error(`OPERATION_CANCELLED: Repair operation ${budget.repairOperationId} was cancelled.`);
  }
  if (Date.now() > budget.deadlineAt) {
    budget.state = 'EXHAUSTED';
    throw new Error(`BUDGET_EXHAUSTED: Wall-clock deadline exceeded for repair operation ${budget.repairOperationId}.`);
  }
  if (cost?.modelCalls && budget.modelInvocationsUsed + cost.modelCalls > budget.maxModelInvocations) {
    budget.state = 'EXHAUSTED';
    throw new Error(`BUDGET_EXHAUSTED: Maximum model invocations limit (${budget.maxModelInvocations}) reached.`);
  }
  if (cost?.toolCalls && budget.toolInvocationsUsed + cost.toolCalls > budget.maxToolInvocations) {
    budget.state = 'EXHAUSTED';
    throw new Error(`BUDGET_EXHAUSTED: Maximum tool invocations limit (${budget.maxToolInvocations}) reached.`);
  }
}

/**
 * Pre-checks budget availability and deducts consumed attempts, conflict retries,
 * model invocations, and tool invocations, marking the budget `EXHAUSTED` if exceeded.
 */
export function consumeRepairBudget(
  budget: RepairBudget,
  cost: {
    attempts?: number;
    conflicts?: number;
    modelCalls?: number;
    toolCalls?: number;
  }
): void {
  // Fail fast if deadline or model/tool invocation caps would be violated
  assertBudgetAvailable(budget, cost);

  if (cost.attempts) {
    budget.repairAttemptsUsed += cost.attempts;
    if (budget.repairAttemptsUsed > budget.maxRepairAttempts) {
      budget.state = 'EXHAUSTED';
      throw new Error(`BUDGET_EXHAUSTED: Maximum repair attempts (${budget.maxRepairAttempts}) exceeded.`);
    }
  }

  if (cost.conflicts) {
    budget.conflictRetriesUsed += cost.conflicts;
    if (budget.conflictRetriesUsed > budget.maxConflictRetries) {
      budget.state = 'EXHAUSTED';
      throw new Error(`BUDGET_EXHAUSTED: Maximum conflict retries (${budget.maxConflictRetries}) exceeded.`);
    }
  }

  if (cost.modelCalls) budget.modelInvocationsUsed += cost.modelCalls;
  if (cost.toolCalls) budget.toolInvocationsUsed += cost.toolCalls;
}
