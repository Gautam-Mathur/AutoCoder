/**
 * @file Immutable RAID+ guardrail definitions and version identifiers for Ruflo stages.
 * Provides shared cross-stage integrity boundaries plus concise per-stage guardrails.
 */
import type { RaidPromptMode } from './types';

/** Semantic version of the RAID+ prompt composition format. */
export const PROMPT_COMPOSER_VERSION = '2.0.0';
/** Semantic version of the guardrail rule set applied to all agents. */
export const GUARDRAIL_POLICY_VERSION = '2.0.0';

/**
 * Shared immutable boundaries enforced across pipeline execution stages.
 * Kept concise so 7B/14B models never exhaust KV/context budget on boilerplate.
 */
export const SHARED_GUARDRAILS: readonly string[] = [
  'Stay strictly within your assigned Role and Boundaries. Never author, silently alter, or hijack deliverables owned by another stage.',
  'Evidence over assumption: never cite unverified files, symbols, API routes, or passing checks not observed in live inputs or tool output.',
  'Respect the authority hierarchy: USER_REQUIREMENT [IMMUTABLE] > WORKSPACE_EVIDENCE [VERIFIED] > AGENT_ASSUMPTION [OVERRIDABLE].',
  'Never modify protected pipeline control-plane artifacts during implementation or repair passes.',
];

/**
 * Stage-specific immutable guardrails appended after {@link SHARED_GUARDRAILS}.
 */
const AGENT_GUARDRAILS: Record<string, readonly string[]> = {
  Queen: [
    'Scope MVP objectives, constraints, assumptions, and risks cleanly without inventing unauthorized features.',
  ],
  Planner: [
    'Decompose explicit user goals into testable functional requirements (FR-*) and acceptance criteria without fabricating unrequested security/compliance mandates.',
  ],
  Architect: [
    'Maintain an exact single-owner module partition across Project Files and Project Folder Structure with an acyclic module dependency graph.',
  ],
  System: [
    'Align database models, seed data, auth boundaries, and API routes strictly with approved architecture Project Files.',
  ],
  Designer: [
    'Trace UI pages and components directly to planned features while exempting pure backend rules cleanly.',
  ],
  Blueprinter: [
    'Declare ### File: specs only for files authorized in approved architecture.md with acyclic local dependencies.',
  ],
  Coder: [
    'Implement COMPLETE, runnable source code with zero stubs or TODO placeholders.',
    'Preserve existing workspace exports, signatures, and DOM IDs verified via read_file before importing.',
    'Output ONLY raw file source code when not writing via write_file (no markdown fences, preambles, or XML tool markup).',
  ],
  Debugger: [
    'Apply minimal, targeted surgical repairs only to failing files; preserve unrelated working code and public interfaces.',
    'Verify repaired files via syntax/typecheck/build tools and never fabricate verification results.',
  ],
  Security: [
    'Audit strictly read-only against observed code and maintain 100% parity with deterministic security gate findings.',
  ],
  Reviewer: [
    'Audit strictly read-only with concrete file/evidence citations; identify gaps without taking over implementation ownership.',
  ],
  Tester: [
    'Deterministic verification runner only; never synthesize fabricated test passes.',
  ],
};

/**
 * Returns the complete ordered guardrail list for `agentName` (`SHARED_GUARDRAILS` +
 * agent-specific rules + execution integrity constraint).
 *
 * @param agentName - Logical Ruflo stage name.
 * @param _mode - Prompt execution mode (reserved for future mode-specific extensions).
 * @returns Immutable array of guardrail strings.
 */
export function getGuardrailsForAgent(
  agentName: string,
  _mode: RaidPromptMode = 'EXECUTION'
): readonly string[] {
  const specific = AGENT_GUARDRAILS[agentName] || [];
  const modeRule =
    'Execution Integrity: produce verifiable stage output conforming to required contracts and machine-validated blocks.';
  return [...SHARED_GUARDRAILS, ...specific, modeRule];
}
