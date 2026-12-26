import type { InferenceOptions, InferenceTurnResult, Message } from '../../inference';

export type CollaborationInferenceFn = (
  messages: Message[],
  options?: InferenceOptions
) => Promise<InferenceTurnResult>;

export type RequirementCategory =
  | 'EXPLICIT_USER'
  | 'NECESSARY_TECHNICAL'
  | 'OPTIONAL_ENHANCEMENT'
  | 'ASSUMPTION'
  | 'RECOMMENDATION';

export type RequirementStatus =
  | 'NOT_ANALYSED'
  | 'UNDER_DISCUSSION'
  | 'APPROVED'
  | 'IMPLEMENTED'
  | 'VERIFIED'
  | 'FAILED'
  | 'DEFERRED';

export type IssueStatus =
  | 'OPEN'
  | 'DISCUSSING'
  | 'PROPOSED_SOLUTION'
  | 'CHALLENGED'
  | 'REVISED'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'DEFERRED'
  | 'BLOCKED';

export type EvidenceStatus = 'VERIFIED' | 'INFERRED' | 'ASSUMED' | 'UNVERIFIED';
export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type ReviewerAssessmentStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export type ExpertReadinessStatus =
  | 'READY'
  | 'READY_WITH_DOCUMENTED_LIMITATIONS'
  | 'NOT_READY'
  | 'BLOCKED';
