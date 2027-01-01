/**
 * @fileoverview Prompt context builder for audit and diagnostic stages (`Debugger`,
 * `Security`, `Reviewer`). Assembles verified workspace evidence bundles, workspace
 * fingerprint hashes, Debugger mutation allowlists, and deterministic SecurityGate
 * parity findings.
 */

import {
  buildWorkspaceEvidenceBundle,
  formatEvidenceBundleForPrompt,
} from '../contracts/evidence';
import { validateSecurityGate } from '../security-gate';
import { listAllVirtualFileRecords, loadAuthorizedFileSet } from '../vfs';
import { isControlPlaneArtifact, normalizeProjectPath } from '../workspace-policy';

/**
 * Assembled prompt context, active workspace fingerprint hash, and optional
 * mutation allowlist returned by `buildAuditStageContext`.
 */
export interface AuditStageContextResult {
  promptContext: string;
  workspaceHash: string;
  allowedMutationPaths?: string[];
}

/**
 * Builds verified workspace evidence, authorized scope paths, and deterministic SecurityGate
 * parity findings for Debugger, Security, and Reviewer audit stages.
 */
export async function buildAuditStageContext(params: {
  conversationId: string;
  pipelineRunId: string;
  stageName: 'Debugger' | 'Security' | 'Reviewer';
  rawCustomUserContent: string;
}): Promise<AuditStageContextResult> {
  const { conversationId, pipelineRunId, stageName, rawCustomUserContent } = params;

  let authorizedFilesForEvidence: string[] | undefined;
  let authorizedFilesForMutation: string[] | undefined;
  try {
    const authSet = await loadAuthorizedFileSet(conversationId, pipelineRunId);
    authorizedFilesForEvidence = authSet.authorizedFiles;
    authorizedFilesForMutation =
      authSet.coderAuthorizedFiles && authSet.coderAuthorizedFiles.length > 0
        ? authSet.coderAuthorizedFiles
        : authSet.authorizedFiles;
  } catch {
    // Optional if upstream not loaded
  }

  const evidenceBundle = await buildWorkspaceEvidenceBundle(conversationId, authorizedFilesForEvidence);
  const workspaceHash = evidenceBundle.workspaceHash;

  if (stageName !== 'Security') {
    const promptContext = [
      rawCustomUserContent,
      formatEvidenceBundleForPrompt(evidenceBundle),
      `Current Workspace Fingerprint Hash:\n${workspaceHash}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    return {
      promptContext,
      workspaceHash,
      ...(stageName === 'Debugger' && authorizedFilesForMutation
        ? { allowedMutationPaths: authorizedFilesForMutation }
        : {}),
    };
  }

  // Pre-compute deterministic AST + regex SecurityGate findings so Security never guesses blindly.
  const vfsRecordsForGate = await listAllVirtualFileRecords(conversationId);
  const vfsMapForSecurityPrompt: Record<string, string> = {};
  for (const vf of vfsRecordsForGate) {
    const norm = normalizeProjectPath(vf.filePath);
    if (!isControlPlaneArtifact(norm)) {
      vfsMapForSecurityPrompt[norm] = vf.content || '';
    }
  }
  const preGate = validateSecurityGate(vfsMapForSecurityPrompt, authorizedFilesForEvidence);
  const deterministicGateBlock =
    preGate.blocking.length > 0 || preGate.warnings.length > 0
      ? [
          '=== AUTHORITATIVE DETERMINISTIC SECURITY GATE SCAN (MANDATORY PARITY) ===',
          preGate.blocking.length > 0
            ? `BLOCKING FINDINGS (${preGate.blocking.length}) — You MUST report these under "### Vulnerabilities Found", set "### Overall Status" to VULNERABLE or CRITICAL (NEVER SECURE or SECURE_WITH_WARNINGS), and set "### Security Score" strictly below 80:\n` +
              preGate.blocking
                .map((b) => `- [${b.ruleId}] File: ${b.file} | Line: Line ${b.line} — ${b.message}`)
                .join('\n')
            : 'BLOCKING FINDINGS: None.',
          preGate.warnings.length > 0
            ? `WARNING FINDINGS (${preGate.warnings.length}):\n` +
              preGate.warnings
                .map((w) => `- [${w.ruleId}] File: ${w.file} | Line: Line ${w.line} — ${w.message}`)
                .join('\n')
            : '',
        ]
          .filter(Boolean)
          .join('\n\n')
      : '=== AUTHORITATIVE DETERMINISTIC SECURITY GATE SCAN ===\nZero deterministic blocking or warning findings detected.';

  const validFileListBlock =
    `Authorized Workspace Files (cite ONLY exact paths from this list in "### Vulnerabilities Found"):\n` +
    Object.keys(vfsMapForSecurityPrompt)
      .map((p) => `- ${p}`)
      .join('\n');

  const promptContext = [
    rawCustomUserContent,
    deterministicGateBlock,
    validFileListBlock,
    formatEvidenceBundleForPrompt(evidenceBundle),
    `Current Workspace Fingerprint Hash:\n${workspaceHash}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { promptContext, workspaceHash };
}
