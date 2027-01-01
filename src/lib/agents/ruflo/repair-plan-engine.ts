/**
 * @fileoverview Repair plan normalization, extraction, validation, and trajectory analysis.
 * Converts Tester reports into `NormalizedFailure` records, parses Debugger output into
 * `RepairPlan` objects, validates target authorization against `AuthorizedFileSet`, and
 * detects oscillation or diminishing returns across repair cycles.
 */

import { createHash } from 'crypto';
import type { VerificationFailure } from './verification-types';
import {
  type AuthorizedFileSet,
  isControlPlaneArtifact,
  normalizeProjectPath,
} from './workspace-policy';
import { parseDebuggerOutput } from './contracts/schemas/debugger';
import type {
  DiagnosticFingerprint,
  NormalizedFailure,
  RepairPlan,
  RepairPlanValidation,
  WorkspaceVersion,
} from './repair-types';

/**
 * Normalizes Tester report string or failures array into stable NormalizedFailure records.
 */
export function normalizeFailures(
  testerOutput: string | VerificationFailure[]
): NormalizedFailure[] {
  const normalized: NormalizedFailure[] = [];

  if (Array.isArray(testerOutput)) {
    for (let idx = 0; idx < testerOutput.length; idx++) {
      const f = testerOutput[idx];
      // Treat synthetic bucket names (imports, project, tester) as workspace-wide rather than file paths
      const normFile = f.file && f.file !== 'imports' && f.file !== 'project' && f.file !== 'tester'
        ? normalizeProjectPath(f.file)
        : '';
      normalized.push({
        id: `FAIL-${String(idx + 1).padStart(3, '0')}`,
        source: f.code === 'build' ? 'build' : 'tester',
        message: f.message || 'Verification failure',
        affectedFiles: normFile ? [normFile] : [],
        evidence: [f.message],
      });
    }
    return normalized;
  }

  if (typeof testerOutput === 'string') {
    const lines = testerOutput.split('\n');
    let inFailuresSection = false;
    let failIdx = 1;
    let currentFailure: NormalizedFailure | null = null;

    // Parse only items inside the Markdown "### Failures" section
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('### Failures')) {
        inFailuresSection = true;
        currentFailure = null;
        continue;
      }
      if (inFailuresSection && line.startsWith('### ')) {
        inFailuresSection = false;
        currentFailure = null;
        continue;
      }
      if (!inFailuresSection) continue;

      if (line.startsWith('-')) {
        currentFailure = null;
        const match = line.match(/^-\s*\[([^\]]+)\]\s*(.*)$/);
        if (match) {
          const filePath = match[1].trim();
          const message = match[2].trim();
          const normFile = filePath !== 'imports' && filePath !== 'project' && filePath !== 'tester'
            ? normalizeProjectPath(filePath)
            : '';
          currentFailure = {
            id: `FAIL-${String(failIdx++).padStart(3, '0')}`,
            source: 'tester',
            message,
            affectedFiles: normFile ? [normFile] : [],
            evidence: [line],
          };
          normalized.push(currentFailure);
        } else {
          const msg = line.replace(/^-\s*/, '').trim();
          if (msg && !/^None\b/i.test(msg)) {
            currentFailure = {
              id: `FAIL-${String(failIdx++).padStart(3, '0')}`,
              source: 'tester',
              message: msg,
              affectedFiles: [],
              evidence: [line],
            };
            normalized.push(currentFailure);
          }
        }
      } else if (line && currentFailure) {
        // Append multi-line continuation details onto the active failure item
        currentFailure.message = currentFailure.message
          ? `${currentFailure.message}\n${line}`
          : line;
        currentFailure.evidence = [...(currentFailure.evidence || []), line];
      }
    }
  }

  return normalized;
}

/**
 * Validates repair-plan completeness, failure linkage, and file authorization (Section 20.4).
 */
export function validateRepairPlan(params: {
  plan: RepairPlan;
  failures: NormalizedFailure[];
  baseWorkspaceVersion: WorkspaceVersion;
  authorized: AuthorizedFileSet;
}): RepairPlanValidation {
  const { plan, failures, baseWorkspaceVersion, authorized } = params;
  const issues: Array<{ code: string; message: string; relatedFailureIds: string[] }> = [];
  const rejectedTargets: Array<{ path: string; reason: string }> = [];
  const authorizedTargets: string[] = [];

  const knownFailureIds = new Set(failures.map((f) => f.id));
  const planFailureIds = new Set(plan?.failureIds || []);
  const acceptedFailureIds: string[] = [];
  const unaddressedFailureIds: string[] = [];

  // 1. Structural and base version check
  if (!plan) {
    issues.push({ code: 'MISSING_PLAN', message: 'Repair plan is missing.', relatedFailureIds: [] });
    return { valid: false, acceptedFailureIds, unaddressedFailureIds, authorizedTargets, rejectedTargets, issues };
  }

  if (!plan.basedOnWorkspaceVersion) {
    issues.push({
      code: 'MISSING_BASE_VERSION',
      message: 'Repair plan is missing required basedOnWorkspaceVersion.',
      relatedFailureIds: [],
    });
  } else if (plan.basedOnWorkspaceVersion !== baseWorkspaceVersion) {
    issues.push({
      code: 'STALE_BASE_VERSION',
      message: `Repair plan base version (${plan.basedOnWorkspaceVersion}) does not match current workspace version (${baseWorkspaceVersion}).`,
      relatedFailureIds: [],
    });
  }

  // 2. Failure linkage
  if (!plan.failureIds || plan.failureIds.length === 0) {
    if (failures.length > 0) {
      issues.push({
        code: 'EMPTY_FAILURE_IDS',
        message: 'Repair plan does not reference any failure IDs.',
        relatedFailureIds: [],
      });
    }
  } else {
    for (const fId of plan.failureIds) {
      if (!knownFailureIds.has(fId)) {
        issues.push({
          code: 'UNKNOWN_FAILURE_ID',
          message: `Repair plan references unknown failure ID "${fId}".`,
          relatedFailureIds: [fId],
        });
      } else {
        acceptedFailureIds.push(fId);
      }
    }
  }

  for (const f of failures) {
    if (!planFailureIds.has(f.id)) {
      unaddressedFailureIds.push(f.id);
    }
  }

  // 3. Scope and authorization validation
  const authFiles =
    authorized.coderAuthorizedFiles && authorized.coderAuthorizedFiles.length > 0
      ? authorized.coderAuthorizedFiles
      : authorized.authorizedFiles || [];
  const authSet = new Set(authFiles.map((f) => f.toLowerCase()));

  if (!plan.affectedFiles || plan.affectedFiles.length === 0) {
    issues.push({
      code: 'NO_REPAIR_TARGETS',
      message: 'Repair plan specifies no affected files to repair.',
      relatedFailureIds: plan.failureIds || [],
    });
  } else {
    for (const rawPath of plan.affectedFiles) {
      const norm = normalizeProjectPath(rawPath);
      if (isControlPlaneArtifact(norm)) {
        rejectedTargets.push({ path: norm, reason: 'Target is a control-plane artifact.' });
        issues.push({
          code: 'CONTROL_PLANE_TARGET',
          message: `Repair target "${norm}" is a protected control-plane artifact.`,
          relatedFailureIds: plan.failureIds || [],
        });
      } else if (!authSet.has(norm.toLowerCase())) {
        rejectedTargets.push({ path: norm, reason: 'Target is not in authorized file set.' });
        issues.push({
          code: 'UNAUTHORIZED_TARGET',
          message: `Repair target "${norm}" is not in authorized blueprint file set.`,
          relatedFailureIds: plan.failureIds || [],
        });
      } else {
        authorizedTargets.push(norm);
      }
    }
  }

  const valid = issues.length === 0 && authorizedTargets.length > 0;

  return {
    valid,
    acceptedFailureIds,
    unaddressedFailureIds,
    authorizedTargets: valid ? authorizedTargets : [],
    rejectedTargets,
    issues,
  };
}

/**
 * Extracts a structured RepairPlan from Debugger Markdown report or structured response.
 */
export function extractRepairPlanFromDebuggerOutput(
  debuggerContent: string,
  baseWorkspaceVersion: string,
  normalizedFailures: NormalizedFailure[],
  authorized?: AuthorizedFileSet
): RepairPlan {
  const parsed = parseDebuggerOutput(debuggerContent);
  const failureIds = normalizedFailures.map((f) => f.id);
  const affectedFilesSet = new Set<string>();

  // Extract file paths prioritizing Patches Applied section (avoiding noise in diagnostic explanations)
  const patchTextToScan = `${parsed.output?.patchesApplied || ''}`;

  // Match "- File: <path>", "**File: <path>**", "1. **<path>**", "### File: <path>", "- Target: <path>", or "- Path: <path>"
  const explicitMatches = patchTextToScan.matchAll(
    /(?:(?:[-*#]+|\d+\.)\s*)?(?:\*\*)?(?:File|Target|Path)?\s*:?\s*(?:\*\*)?\s*[`'"]?([a-zA-Z0-9_\-\.\/]+\.(?:tsx|ts|jsx|json|js|html|css|prisma|sql|md)\b)[`'"]?\*?\*?/gi
  );
  for (const match of explicitMatches) {
    const raw = match[1].replace(/[*`'"]/g, '').trim();
    if (raw) {
      const norm = normalizeProjectPath(raw);
      if (!norm.includes('node_modules') && !norm.endsWith('.d.ts')) {
        affectedFilesSet.add(norm);
      }
    }
  }

  // Also match general project paths within patchesApplied if no explicit matches found
  if (affectedFilesSet.size === 0) {
    const pathTokens = patchTextToScan.match(
      /\b(?:(?:src|app|pages|server|components|lib|utils|public|config|styles)[\/\w\-\[\].]+\.(?:tsx|ts|jsx|json|js|html|css|prisma|sql|md)|(?:package\.json|tsconfig\.json|vite\.config\.ts|index\.html|README\.md))\b/gi
    ) || [];
    for (const token of pathTokens) {
      const norm = normalizeProjectPath(token);
      if (!norm.includes('node_modules') && !norm.endsWith('.d.ts')) {
        affectedFilesSet.add(norm);
      }
    }
  }

  // Fallback: if Patches Applied yielded no targets, scan Issues Addressed as last resort
  if (affectedFilesSet.size === 0 && parsed.output?.issuesAddressed) {
    const issueText = `${parsed.output.issuesAddressed}`;
    const issueMatches = issueText.matchAll(
      /(?:(?:[-*#]+|\d+\.)\s*)?(?:\*\*)?(?:File|Target|Path)?\s*:?\s*(?:\*\*)?\s*[`'"]?([a-zA-Z0-9_\-\.\/]+\.(?:tsx|ts|jsx|json|js|html|css|prisma|sql|md)\b)[`'"]?\*?\*?/gi
    );
    for (const match of issueMatches) {
      const raw = match[1].replace(/[*`'"]/g, '').trim();
      if (raw) {
        const norm = normalizeProjectPath(raw);
        if (!norm.includes('node_modules') && !norm.endsWith('.d.ts')) {
          affectedFilesSet.add(norm);
        }
      }
    }
    if (affectedFilesSet.size === 0) {
      const pathTokens = issueText.match(
        /\b(?:(?:src|app|pages|server|components|lib|utils|public|config|styles)[\/\w\-\[\].]+\.(?:tsx|ts|jsx|json|js|html|css|prisma|sql|md)|(?:package\.json|tsconfig\.json|vite\.config\.ts|index\.html|README\.md))\b/gi
      ) || [];
      for (const token of pathTokens) {
        const norm = normalizeProjectPath(token);
        if (!norm.includes('node_modules') && !norm.endsWith('.d.ts')) {
          affectedFilesSet.add(norm);
        }
      }
    }
  }

  // If authorized set is provided, filter affectedFiles to ensure only authorized files are targeted
  let affectedFiles = Array.from(affectedFilesSet);
  if (authorized) {
    const validAuth = new Set(
      (authorized.coderAuthorizedFiles && authorized.coderAuthorizedFiles.length > 0
        ? authorized.coderAuthorizedFiles
        : authorized.authorizedFiles || []
      ).map((f) => f.toLowerCase())
    );
    const filtered = affectedFiles.filter((f) => validAuth.has(f.toLowerCase()));
    if (filtered.length > 0) {
      affectedFiles = filtered;
    }
  }

  // Extract base workspace version if explicitly specified in Debugger report
  const versionMatch = debuggerContent.match(/(?:Base Workspace Version|Workspace Version|Workspace Hash)[:\s]+([a-f0-9]{32,64})/i);
  const planVersion = versionMatch ? versionMatch[1] : baseWorkspaceVersion;

  const instructions: string[] = [];
  if (parsed.output?.patchesApplied) {
    instructions.push(parsed.output.patchesApplied);
  }

  return {
    basedOnWorkspaceVersion: planVersion,
    failureIds,
    affectedFiles,
    instructions,
    verificationTargets: failureIds,
    status: 'repairable',
  };
}

/**
 * Builds a canonical deduplication signature from a failure's file, code, and whitespace-normalized message prefix.
 */
function createNormalizedFailureSignature(failure: VerificationFailure): string {
  const normMsg = failure.message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${failure.file}:${failure.code || 'NO_CODE'}:${normMsg}`;
}

/**
 * Hashes the sorted unique failure signatures for a repair cycle to support trajectory analysis.
 */
export function computeDiagnosticFingerprint(
  cycle: number,
  failures: VerificationFailure[]
): DiagnosticFingerprint {
  const signatures = new Set(failures.map(createNormalizedFailureSignature));
  const sorted = [...signatures].sort().join('|');
  const signatureHash = createHash('sha256').update(sorted).digest('hex').slice(0, 16);

  return {
    cycle,
    uniqueFailureCount: signatures.size,
    signatureHash,
    signatures,
  };
}

/**
 * Analyzes the repair trajectory with strict precedence:
 * 1. True Oscillation Check (exact signature recurrence after an intervening state: A -> B -> A)
 * 2. Diminishing Returns Check (failure count non-decreasing over 3 consecutive cycles)
 * 3. Budget Cap Check (cycle count threshold)
 */
export function analyzeRepairTrajectory(
  history: DiagnosticFingerprint[],
  current: DiagnosticFingerprint,
  maxAllowedCycles = 10
): { shouldHalt: boolean; reason?: 'OSCILLATION_DETECTED' | 'DIMINISHING_RETURNS' | 'BUDGET_EXCEEDED' } {
  // CHECK 1: True Oscillation Check (recurrence after visiting a different state: A -> B -> A)
  // Requires at least one intervening cycle with a DIFFERENT signatureHash (so A -> A -> A falls through to Diminishing Returns)
  for (let i = 0; i < history.length - 1; i++) {
    if (history[i].signatureHash === current.signatureHash) {
      const hasInterveningChange = history
        .slice(i + 1)
        .some((prev) => prev.signatureHash !== current.signatureHash);
      if (hasInterveningChange) {
        return { shouldHalt: true, reason: 'OSCILLATION_DETECTED' };
      }
    }
  }

  // CHECK 2: Diminishing returns (Unique failure count non-decreasing over 3 consecutive cycles)
  if (history.length >= 3) {
    const prev1 = history[history.length - 1];
    const prev2 = history[history.length - 2];
    const prev3 = history[history.length - 3];
    if (
      current.uniqueFailureCount >= prev1.uniqueFailureCount &&
      prev1.uniqueFailureCount >= prev2.uniqueFailureCount &&
      prev2.uniqueFailureCount >= prev3.uniqueFailureCount
    ) {
      return { shouldHalt: true, reason: 'DIMINISHING_RETURNS' };
    }
  }

  // CHECK 3: Budget cap threshold
  if (current.cycle >= maxAllowedCycles) {
    return { shouldHalt: true, reason: 'BUDGET_EXCEEDED' };
  }

  return { shouldHalt: false };
}
