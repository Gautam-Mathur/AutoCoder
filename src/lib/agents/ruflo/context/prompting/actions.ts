/**
 * @file Per-agent dynamic Action builders for RAID+ prompts.
 * Produces concise, invocation-specific objectives placed strictly in `userPrompt`
 * so role identity and stage contracts remain byte-stable in `systemPrompt`.
 */
import type { RaidPromptMode } from './types';

/** Input parameters for building a stage-specific dynamic RAID+ `[A] ACTION` block. */
export interface AgentActionInput {
  agentName: string;
  mode: RaidPromptMode;
  targetFile?: string;
  attempt?: number;
  isRepairMode?: boolean;
}

/** Pure function mapping invocation context to a concise action objective statement. */
type ActionBuilder = (input: AgentActionInput) => string;

/** Canonical map of concise dynamic action templates keyed by model-backed stage name. */
const AGENT_ACTIONS: Record<string, ActionBuilder> = {
  Queen: () =>
    'Convert the supplied user request and evidence into the project plan deliverable. Define the operational scope and record unresolved decisions without expanding the request.',
  Planner: () =>
    'Translate the accepted project plan into a traceable, testable requirements deliverable. Preserve the approved scope and make user-observable behaviour explicit.',
  Architect: () =>
    'Produce the system architecture from the accepted plan and requirements. Resolve the minimum necessary topology, technology choices, concrete project files, ownership, and module dependencies.',
  System: () =>
    'Produce the backend specification only to the extent required by the approved architecture and requirements. If the approved architecture has no backend, return the defined no-backend outcome.',
  Designer: () =>
    'Produce the UI specification from accepted requirements, architecture, and available backend contracts. Cover only user-facing requirements and their interaction contracts.',
  Blueprinter: () =>
    'Produce the file-by-file implementation blueprint using only approved architecture files and accepted domain/UI specifications. Make dependencies and required interfaces explicit.',
  Coder: (input) =>
    `Implement exactly one authorized source file${input.targetFile ? `: "${input.targetFile}"` : ' identified by the supplied task data'}. Use the accepted blueprint, relevant specifications, and verified workspace interfaces.`,
  Debugger: () =>
    'Resolve the reported implementation or verification failure by identifying its root cause, applying the smallest safe repair, and verifying the actual change.',
  Security: () =>
    'Perform the assigned read-only application security assessment using only supplied workspace evidence and authoritative deterministic security findings.',
  Reviewer: () =>
    'Perform an independent release-readiness review against accepted requirements, architecture, source evidence, and deterministic verification results.',
};

/**
 * Builds the current invocation objective. Role identity and stage-wide
 * responsibilities deliberately do not belong in this dynamic section.
 *
 * @param input - Agent name, mode, optional target file, attempt count, and repair flag.
 * @returns Dynamic `[A] ACTION` text placed inside `userPrompt`.
 * @throws Error if no action builder is registered for `input.agentName`.
 */
export function buildAgentAction(input: AgentActionInput): string {
  const builder = AGENT_ACTIONS[input.agentName];
  if (!builder) {
    throw new Error(`No RAID+ action builder registered for agent "${input.agentName}".`);
  }

  const details = [
    `Mode: ${input.mode}`,
    `Attempt: ${input.attempt ?? 1}`,
    input.isRepairMode ? 'Repair context: use the supplied diagnostics and repair data.' : '',
    input.targetFile ? `Active target: ${input.targetFile}` : '',
  ].filter(Boolean);

  return [
    builder(input),
    'Use the assignment and evidence supplied in [D] as the invocation context. Do not turn this action into additional product scope.',
    ...details,
  ].join('\n');
}
