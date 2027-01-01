/**
 * @fileoverview Shared TypeScript interfaces for the Ruflo workspace verification subsystem.
 * Defines failure records, per-validator diagnostics, aggregate verification telemetry,
 * and final run results consumed by the verification loop and repair coordinator.
 */

/**
 * Represents a single failure detected during static, semantic, build, or runtime verification.
 */
export interface VerificationFailure {
  file: string;
  message: string;
  code?: string;
}

/**
 * Diagnostic summary for an individual semantic or structural validator executed during verification.
 */
export interface ValidatorDiagnostic {
  name: string;
  applicable: boolean;
  executed: boolean;
  status: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  errors: string[];
  warnings: string[];
}

/**
 * Multi-tier verification telemetry tracking static analysis, production build,
 * runtime smoke testing, and overall pass/fail/incomplete state.
 */
export interface VerificationTelemetry {
  staticStatus: 'PASS' | 'FAIL' | 'NOT_EXECUTED';
  buildStatus: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  runtimeStatus: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  overallStatus: 'PASS' | 'FAIL' | 'INCOMPLETE';
  validators: ValidatorDiagnostic[];
  notes: string[];
}

/**
 * Complete outcome of a single workspace verification cycle tied to a deterministic workspace fingerprint.
 */
export interface VerificationResult {
  runId: string;
  cycle: number;
  workspaceFingerprint: string;
  success: boolean;
  failures: VerificationFailure[];
  telemetry?: VerificationTelemetry;
}
