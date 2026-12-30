import { AGENT_DEFS } from '../agents';
import { getStageContract } from '../contracts/registry';
import { SECURITY_BOUNDARY_NOTICE } from '../meeting-room/config';
import type { ContextSourceRef } from './context-types';
import type { InteractionMode } from '../continuity/agent-continuity';

export type ContextGateStatus =
  | 'PASS'
  | 'PASS_WITH_WARNINGS'
  | 'REBUILD_REQUIRED'
  | 'BLOCKED';

export interface ContextIntegrityReport {
  status: ContextGateStatus;
  checksPassed: string[];
  warnings: string[];
  rebuildReasons: string[];
  blockers: string[];
}

export interface ValidateContextIntegrityInput {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode: InteractionMode;
  stageName?: string;
  assignment: string;
  systemContext: string;
  userContext: string;
  sourceRefs: ContextSourceRef[];
  estimatedInputTokens: number;
  maxInputTokens: number;
  mandatoryReqCodes: string[];
  requiredArtifactNames: string[];
  expectedArtifactHashes: Record<string, string>;
  committedDecisionTitles: string[];
  cacheHit: boolean;
  expectedScopeHash?: string;
  actualScopeHash?: string;
}

/**
 * Section 8: Mandatory deterministic 14-point Context Integrity Gate
 * executed BEFORE inference receives assembled context.
 */
export function evaluateContextIntegrity(
  input: ValidateContextIntegrityInput
): ContextIntegrityReport {
  const checksPassed: string[] = [];
  const warnings: string[] = [];
  const rebuildReasons: string[] = [];
  const blockers: string[] = [];

  // 1. Correct agent identity
  if (!input.agentName || !AGENT_DEFS[input.agentName]) {
    blockers.push(`Unknown or missing agent identity: "${input.agentName}".`);
  } else {
    checksPassed.push('agent_identity');
  }

  // 2. Correct pipeline and conversation + scope isolation
  if (!input.conversationId || !input.pipelineRunId) {
    blockers.push('Missing authoritative conversationId or pipelineRunId.');
  } else if (input.expectedScopeHash && input.actualScopeHash && input.expectedScopeHash !== input.actualScopeHash) {
    blockers.push('Authorization scope mismatch detected on context pack.');
  } else {
    checksPassed.push('pipeline_and_scope');
  }

  // 3. Correct task assignment
  if (!input.assignment || !input.assignment.trim()) {
    blockers.push('Empty task assignment in context.');
  } else {
    checksPassed.push('task_assignment');
  }

  // 4. Required contract present for EXECUTION stage
  if (input.mode === 'EXECUTION' && input.stageName) {
    try {
      getStageContract(input.stageName);
      checksPassed.push('stage_contract_present');
    } catch {
      warnings.push(`No registered stage contract for "${input.stageName}".`);
    }
  } else {
    checksPassed.push('stage_contract_present');
  }

  // 5. Mandatory requirements represented
  const missingReqs = input.mandatoryReqCodes.filter(
    (code) => !input.userContext.includes(code)
  );
  if (missingReqs.length > 0) {
    rebuildReasons.push(`Missing mandatory requirement(s) in context: ${missingReqs.join(', ')}`);
  } else {
    checksPassed.push('mandatory_requirements_represented');
  }

  // 6. Required accepted upstream artifacts present
  if (input.mode === 'EXECUTION') {
    const missingArts = input.requiredArtifactNames.filter(
      (name) => !input.sourceRefs.some((r) => (r.kind === 'ARTIFACT' || r.kind === 'VFS_FILE') && r.id === name)
    );
    if (missingArts.length > 0) {
      warnings.push(`Upstream artifact(s) not present yet: ${missingArts.join(', ')}`);
    }
  }
  checksPassed.push('required_upstream_artifacts_checked');

  // 7. Committed decisions included when relevant
  const missingCommitted = input.committedDecisionTitles.filter(
    (title) => !input.userContext.includes(title)
  );
  if (missingCommitted.length > 0) {
    rebuildReasons.push(`Committed decision(s) missing from context: ${missingCommitted.join(', ')}`);
  } else {
    checksPassed.push('committed_decisions_included');
  }

  // 8 & 10. Artifact versions/hashes fresh (no stale cache hits)
  for (const ref of input.sourceRefs) {
    if ((ref.kind === 'ARTIFACT' || ref.kind === 'VFS_FILE') && ref.contentHash) {
      const expected = input.expectedArtifactHashes[ref.id];
      if (expected && expected !== ref.contentHash) {
        rebuildReasons.push(
          `Stale artifact hash for "${ref.id}" (context=${ref.contentHash.slice(0, 8)}, live=${expected.slice(0, 8)}).`
        );
      }
    }
  }
  if (rebuildReasons.length === 0) {
    checksPassed.push('artifact_hashes_and_cache_fresh');
  }

  // 9. Source provenance completeness
  const incompleteProvenance = input.sourceRefs.some((r) => !r.kind || !r.id);
  if (incompleteProvenance) {
    blockers.push('Incomplete source provenance reference in assembled context.');
  } else {
    checksPassed.push('provenance_complete');
  }

  // 11. Token budget compliance
  if (input.estimatedInputTokens > input.maxInputTokens) {
    blockers.push(
      `Estimated input tokens (${input.estimatedInputTokens}) exceeds maxInputTokens (${input.maxInputTokens}).`
    );
  } else {
    checksPassed.push('token_budget_within_limit');
  }

  // 12 & 14. Security & system instructions present + untrusted context boundary
  if (!input.systemContext || !input.systemContext.trim()) {
    blockers.push('System instructions missing from assembled context.');
  } else if (
    input.mode === 'COLLABORATION' &&
    !input.systemContext.includes(SECURITY_BOUNDARY_NOTICE) &&
    !input.userContext.includes(SECURITY_BOUNDARY_NOTICE)
  ) {
    blockers.push('Untrusted context security boundary notice missing in COLLABORATION mode.');
  } else {
    checksPassed.push('security_instructions_and_boundaries_intact');
  }

  // 13. No uncommitted PROPOSAL or raw meeting discussion leaks into EXECUTION authority
  if (
    input.mode === 'EXECUTION' &&
    (/\[(?:PROPOSED|UNDER_DISCUSSION)[^\]]*BINDING EXECUTION AUTHORITY\]/i.test(input.userContext) ||
      /\[(?:PROPOSED|UNDER_DISCUSSION)\s*[—-]\s*ADVISORY DISCUSSION ONLY\]/i.test(input.userContext) ||
      /^Relevant Recent Discussion:/m.test(input.userContext))
  ) {
    blockers.push('Authority leak: uncommitted proposal or raw meeting discussion injected into EXECUTION context.');
  } else {
    checksPassed.push('decision_authority_clean');
  }

  // 15. Provenance-tier separation: assumptions must never masquerade inside immutable requirements,
  // and untrusted discussions must never appear inside binding committed decision sections in EXECUTION mode.
  const mandatoryReqBlock = input.userContext.match(
    /=== MANDATORY REQUIREMENTS ===([\s\S]*?)(?=\n===|\n*$)/
  )?.[1] || '';
  const committedDecBlock = input.userContext.match(
    /=== COMMITTED DECISIONS \(BINDING EXECUTION AUTHORITY\) ===([\s\S]*?)(?=\n===|\n*$)/
  )?.[1] || '';
  if (
    /\[AGENT_ASSUMPTION\s*\|\s*OVERRIDABLE\]/i.test(mandatoryReqBlock) ||
    (input.mode === 'EXECUTION' && /\[UNRESOLVED_DISCUSSION\s*\|\s*UNTRUSTED\]/i.test(committedDecBlock))
  ) {
    blockers.push(
      'Provenance violation: overridable assumption or untrusted discussion leaked into immutable/binding execution block.'
    );
  } else {
    checksPassed.push('provenance_tier_separation_intact');
  }

  const status: ContextGateStatus =
    blockers.length > 0
      ? 'BLOCKED'
      : rebuildReasons.length > 0
      ? 'REBUILD_REQUIRED'
      : warnings.length > 0
      ? 'PASS_WITH_WARNINGS'
      : 'PASS';

  return {
    status,
    checksPassed,
    warnings,
    rebuildReasons,
    blockers,
  };
}
