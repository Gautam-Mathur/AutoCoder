/**
 * @fileoverview Core domain types, state definitions, and evidence predicates for
 * the Ruflo workspace repair subsystem. Defines normalized failures, repair plans,
 * durable attempt tracking, global repair budgets, and repair context structures.
 */

import type { AuthorizedFileSet } from './workspace-policy';
import type { CheckStatus } from './security-gate';

/** Unique identifier assigned to a normalized verification failure. */
export type FailureId = string;
/** Content-addressed or revision-based fingerprint representing a workspace state. */
export type WorkspaceVersion = string;
/** Unique identifier for a single durable repair attempt. */
export type RepairAttemptId = string;

/**
 * Standardized representation of a failure emitted by verification stages.
 */
export interface NormalizedFailure {
  id: FailureId;
  source: 'tester' | 'validator' | 'build';
  message: string;
  affectedFiles: string[];
  evidence?: string[];
}

/**
 * Actionable repair plan produced by the Debugger and validated against workspace policy.
 */
export interface RepairPlan {
  basedOnWorkspaceVersion: WorkspaceVersion;
  failureIds: FailureId[];
  affectedFiles: string[];
  instructions: string[];
  verificationTargets: string[];
  status?: 'repairable' | 'needs_information' | 'not_repairable';
  rootCauses?: Record<FailureId, string>;
}

/**
 * Validation outcome checking repair plan completeness, failure coverage, and file authorization.
 */
export interface RepairPlanValidation {
  valid: boolean;
  acceptedFailureIds: string[];
  unaddressedFailureIds: string[];
  authorizedTargets: string[];
  rejectedTargets: Array<{ path: string; reason: string }>;
  issues: Array<{
    code: string;
    message: string;
    relatedFailureIds: string[];
  }>;
}

/**
 * Evidence bundle required to prove that a repair cycle resolved all defects safely.
 */
export interface RepairEvidence {
  planValid: boolean;
  allChangesAuthorized: boolean;
  testerWorkspaceVersion: string;
  postRepairWorkspaceVersion: string;
  requiredChecks: Array<{ name: string; status: CheckStatus }>;
  unresolvedOriginalFailureIds: string[];
  acceptedRunId: string;
  pipelineRunId: string;
  acceptedWorkspaceVersion: string;
}

/**
 * Outcome summary of an executed repair attempt across before/after workspace versions.
 */
export interface RepairAttemptResult {
  attemptId: RepairAttemptId;
  status: 'repaired' | 'retryable' | 'conflict' | 'failed';
  beforeVersion: WorkspaceVersion;
  afterVersion?: WorkspaceVersion;
  resolvedFailureIds: FailureId[];
  unresolvedFailureIds: FailureId[];
  changedFiles: string[];
  reason?: string;
}

/**
 * Strict 6-condition evidence conjunction governing repair success (Section 18.2).
 * Verifies plan validity, target authorization, workspace version alignment,
 * passing required checks, zero unresolved failures, and matching run provenance.
 */
export function isRepairSuccessful(evidence: RepairEvidence): boolean {
  return (
    evidence.planValid &&
    evidence.allChangesAuthorized &&
    evidence.testerWorkspaceVersion === evidence.postRepairWorkspaceVersion &&
    evidence.requiredChecks.every((check) => check.status === 'passed') &&
    evidence.unresolvedOriginalFailureIds.length === 0 &&
    evidence.acceptedRunId === evidence.pipelineRunId &&
    evidence.acceptedWorkspaceVersion === evidence.postRepairWorkspaceVersion
  );
}

/**
 * Lifecycle states for a crash-recoverable durable repair attempt.
 */
export type RepairAttemptState =
  | 'PLANNED'
  | 'AUTHORIZED'
  | 'STAGED'
  | 'COMMITTED'
  | 'VERIFIED'
  | 'ACCEPTED'
  | 'RECOVERY_REQUIRED'
  | 'FAILED';

/**
 * Persistent record of a repair attempt including idempotency key, target scope, and commit receipt.
 */
export interface DurableRepairAttempt {
  attemptId: RepairAttemptId;
  idempotencyKey: string;
  workspaceId: string;
  pipelineRunId: string;
  baseRevision: WorkspaceVersion;
  normalizedFailureIds: FailureId[];
  planDigest: string;
  authorizedTargets: string[];
  state: RepairAttemptState;
  committedRevision?: WorkspaceVersion;
  commitReceiptId?: string;
  recoveryNote?: string;
}

/**
 * Authoritative storage receipt confirming a repair mutation was durably committed.
 */
export interface CommitReceipt {
  commitReceiptId: string;
  attemptId: RepairAttemptId;
  idempotencyKey: string;
  committedRevision: WorkspaceVersion;
  contentHash: string;
  timestamp: number;
}

/**
 * Section 22.2: Global Budget Model
 * Tracks wall-clock deadline and consumption counters for attempts, conflict retries,
 * model invocations, and tool invocations across a repair operation.
 */
export interface RepairBudget {
  pipelineRunId: string;
  repairOperationId: string;
  deadlineAt: number; // Unix timestamp ms
  maxRepairAttempts: number;
  repairAttemptsUsed: number;
  maxConflictRetries: number;
  conflictRetriesUsed: number;
  maxModelInvocations: number;
  modelInvocationsUsed: number;
  maxToolInvocations: number;
  toolInvocationsUsed: number;
  state: 'ACTIVE' | 'EXHAUSTED' | 'CANCELLED' | 'COMPLETED';
}

/**
 * Input parameters for orchestrating a repair loop via `coordinateRepair`.
 */
export interface CoordinateRepairParams {
  conversationId: string;
  pipelineRunId: string;
  executeStageFn: (
    stageName: string,
    customInput?: string,
    targetFile?: string,
    runtimeOverrides?: { allowedMutationPaths?: string[] }
  ) => Promise<any>;
  emit: (evt: any) => void;
  maxCycles?: number;
  /**
   * Optional direct dependency injection of the authorized file set.
   * Preserves legitimate isolated-test behavior without database fixtures.
   */
  authorizedFileSet?: AuthorizedFileSet;
  /**
   * Optional custom loader for authorized file set.
   */
  loadAuthorizedFileSetFn?: (conversationId: string, pipelineRunId: string) => Promise<AuthorizedFileSet>;
  /**
   * Optional repair budget to enforce limits.
   */
  budget?: RepairBudget;
  /**
   * When true (enabled in production pipeline orchestration), requires a persisted
   * Prisma VerificationRun matching the active workspace hash and report status on every Tester cycle.
   */
  requirePersistedVerification?: boolean;
}

/**
 * Summary record of a past repair cycle used to guide subsequent Debugger planning.
 */
export interface RepairHistoryRecord {
  cycle: number;
  beforeVersion: string;
  targets: string[];
  strategySummary: string;
  failureCount: number;
}

/**
 * Deterministic source and contract context assembled for repairing a single target file.
 */
export interface CanonicalRepairContext {
  targetFile: string;
  inflowFiles: Array<{ path: string; content: string; role: string }>;
  domContractSnippet?: string;
  priorRepairDiff?: string;
}

/**
 * Deduplicated diagnostic signature snapshot for detecting oscillation or diminishing returns.
 */
export interface DiagnosticFingerprint {
  cycle: number;
  uniqueFailureCount: number;
  signatureHash: string;
  signatures: Set<string>;
}
