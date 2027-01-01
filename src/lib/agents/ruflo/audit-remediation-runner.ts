/**
 * @file Bounded post-audit remediation runner for `Security` and `Reviewer` stages.
 * Triggers `Debugger` fixes, refreshes `workspace.manifest.json`, re-verifies the workspace,
 * and re-runs affected audit stages up to a fixed round cap.
 */
import { refreshCoderWorkspaceManifest } from './artifact-store';
import { executeContractStage } from './contract-executor';
import type { StageName } from './contracts/registry';
import { parseReviewerOutput } from './contracts/schemas/reviewer';
import { parseSecurityOutput } from './contracts/schemas/security';
import type { StageLedger } from './memory';
import type { PipelineEventCallback } from './pipeline-event-bus';
import { verifyAndRepairWorkspace } from './repair-coordinator';
import { flushVfsToDisk } from './vfs';

/**
 * Input parameters for {@link runAuditRemediationLoop}.
 */
export interface RunAuditRemediationParams {
  conversationId: string;
  pipelineRunId: string;
  stageName: 'Security' | 'Reviewer';
  initialContent: string;
  userPrompt: string;
  ledger: StageLedger;
  leaseOwnerId: string;
  signal: AbortSignal;
  emit: PipelineEventCallback;
  onDebuggerExecuted: () => void;
}

/**
 * Bounded post-audit remediation loop when Security or Reviewer detects legitimate code/config defects.
 */
export async function runAuditRemediationLoop(params: RunAuditRemediationParams): Promise<string> {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    initialContent,
    userPrompt,
    ledger,
    leaseOwnerId,
    signal,
    emit,
    onDebuggerExecuted,
  } = params;

  let finalStageContent = initialContent;
  // Cap remediation cycles to prevent infinite Debugger <-> Audit oscillation
  const MAX_AUDIT_REPAIR_ROUNDS = 2;

  for (let auditRound = 1; auditRound <= MAX_AUDIT_REPAIR_ROUNDS; auditRound++) {
    let needsAuditRepair = false;
    let auditFindingsDirective = '';

    // Security fails remediation threshold on VULNERABLE/CRITICAL status or score < 80
    if (stageName === 'Security') {
      const { output: secOut } = parseSecurityOutput(finalStageContent);
      if (secOut && (secOut.status === 'VULNERABLE' || secOut.status === 'CRITICAL' || secOut.securityScore < 80)) {
        needsAuditRepair = true;
        auditFindingsDirective =
          `=== SECURITY AUDIT REMEDIATION (Round ${auditRound}/${MAX_AUDIT_REPAIR_ROUNDS}) ===\n` +
          `Security reported status=${secOut.status} (score=${secOut.securityScore}). Fix all concrete workspace vulnerabilities below without altering control-plane artifacts:\n\n` +
          `${secOut.vulnerabilities}\n\n${secOut.recommendations}`;
      }
    } else {
      const { output: revOut } = parseReviewerOutput(finalStageContent);
      if (revOut && (revOut.qualityScore < 80 || !revOut.architecturalConformance || !revOut.requirementCoverage)) {
        needsAuditRepair = true;
        auditFindingsDirective =
          `=== REVIEWER AUDIT REMEDIATION (Round ${auditRound}/${MAX_AUDIT_REPAIR_ROUNDS}) ===\n` +
          `Reviewer reported qualityScore=${revOut.qualityScore}, architecturalConformance=${revOut.architecturalConformance}, requirementCoverage=${revOut.requirementCoverage}.\n` +
          `Repair all concrete findings below:\n\n${revOut.findings.join('\n')}`;
      }
    }

    if (!needsAuditRepair) break;

    onDebuggerExecuted();
    const dbgRes = await executeContractStage({
      conversationId,
      pipelineRunId,
      stageName: 'Debugger',
      userPromptText: userPrompt,
      onEvent: emit,
      ledger,
      leaseOwnerId,
      signal,
      customUserContent: auditFindingsDirective,
    });
    await refreshCoderWorkspaceManifest(conversationId, pipelineRunId, dbgRes.stageExecution.id);

    await verifyAndRepairWorkspace(
      conversationId,
      pipelineRunId,
      async (targetStage: string, customInput?: string, targetFile?: string) => {
        const res = await executeContractStage({
          conversationId,
          pipelineRunId,
          stageName: targetStage as StageName,
          userPromptText: userPrompt,
          onEvent: emit,
          ledger,
          leaseOwnerId,
          signal,
          customUserContent: customInput,
          targetFile,
        });
        if (targetStage === 'Debugger') {
          await refreshCoderWorkspaceManifest(conversationId, pipelineRunId, res.stageExecution.id);
        }
        return res;
      },
      emit,
      { requirePersistedVerification: true }
    );
    await flushVfsToDisk(conversationId);

    // If Reviewer mutated the workspace, Security's embedded workspaceHash is now stale; re-run Security first.
    if (stageName === 'Reviewer') {
      await executeContractStage({
        conversationId,
        pipelineRunId,
        stageName: 'Security',
        userPromptText: userPrompt,
        onEvent: emit,
        ledger,
        leaseOwnerId,
        signal,
      });
    }

    const reAudit = await executeContractStage({
      conversationId,
      pipelineRunId,
      stageName,
      userPromptText: userPrompt,
      onEvent: emit,
      ledger,
      leaseOwnerId,
      signal,
    });
    finalStageContent = reAudit.content;
  }

  return finalStageContent;
}
