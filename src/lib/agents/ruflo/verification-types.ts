export interface VerificationFailure {
  file: string;
  message: string;
  code?: string;
}

export interface ValidatorDiagnostic {
  name: string;
  applicable: boolean;
  executed: boolean;
  status: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  errors: string[];
  warnings: string[];
}

export interface VerificationTelemetry {
  staticStatus: 'PASS' | 'FAIL' | 'NOT_EXECUTED';
  buildStatus: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  runtimeStatus: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EXECUTED';
  overallStatus: 'PASS' | 'FAIL' | 'INCOMPLETE';
  validators: ValidatorDiagnostic[];
  notes: string[];
}

export interface VerificationResult {
  runId: string;
  cycle: number;
  workspaceFingerprint: string;
  success: boolean;
  failures: VerificationFailure[];
  telemetry?: VerificationTelemetry;
}
