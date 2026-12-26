import type { AuthorizedFileSet } from './workspace-policy';
import type { CheckStatus } from './security-gate';

export type FailureId = string;
export type WorkspaceVersion = string;
export type RepairAttemptId = string;

export interface NormalizedFailure {
  id: FailureId;
  source: 'tester' | 'validator' | 'build';
  message: string;
  affectedFiles: string[];
  evidence?: string[];
}

export interface RepairPlan {
  basedOnWorkspaceVersion: WorkspaceVersion;
  failureIds: FailureId[];
  affectedFiles: string[];
  instructions: string[];
  verificationTargets: string[];
  status?: 'repairable' | 'needs_information' | 'not_repairable';
  rootCauses?: Record<FailureId, string>;
}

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

export type RepairAttemptState =
  | 'PLANNED'
  | 'AUTHORIZED'
  | 'STAGED'
  | 'COMMITTED'
  | 'VERIFIED'
  | 'ACCEPTED'
  | 'RECOVERY_REQUIRED'
  | 'FAILED';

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

export interface CoordinateRepairParams {
  conversationId: string;
  pipelineRunId: string;
  executeStageFn: (stageName: string, customInput?: string, targetFile?: string) => Promise<any>;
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

export interface RepairHistoryRecord {
  cycle: number;
  beforeVersion: string;
  targets: string[];
  strategySummary: string;
  failureCount: number;
}

export interface CanonicalRepairContext {
  targetFile: string;
  inflowFiles: Array<{ path: string; content: string; role: string }>;
  domContractSnippet?: string;
  priorRepairDiff?: string;
}

export interface DiagnosticFingerprint {
  cycle: number;
  uniqueFailureCount: number;
  signatureHash: string;
  signatures: Set<string>;
}
