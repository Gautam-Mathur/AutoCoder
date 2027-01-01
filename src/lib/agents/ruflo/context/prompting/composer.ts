/**
 * @file RAID+ prompt composer splitting static system instructions from dynamic user context.
 * Ensures byte-identical `systemPrompt` prefixes for LLM KV-cache reuse while tagging
 * dynamic user-turn data sections with explicit authority provenance tiers.
 */
import crypto from 'crypto';
import { getPrecompiledSystemPrompt } from '../prompt-prefix-cache';
import { getGuardrailsForAgent, GUARDRAIL_POLICY_VERSION, PROMPT_COMPOSER_VERSION } from './guardrails';
import { getCoreModeGuidelines } from './guidelines';
import type { ComposedRaidPrompt, ProvenanceTier, RaidPromptInput } from './types';

/**
 * Builds the stable professional identity section.
 * It contains no target file, user request, retry state, or invocation action.
 *
 * @param input - Stable identity metadata for the agent role.
 * @returns Formatted `[R — ROLE]` section string.
 */
export function buildRaidRoleHeader(
  input: Pick<RaidPromptInput, 'agentName' | 'role' | 'identity' | 'specialization' | 'roleBoundaries'>
): string {
  const boundariesLine =
    input.roleBoundaries && input.roleBoundaries.length > 0
      ? `Role Boundaries: ${input.roleBoundaries.join('; ')}`
      : '';

  return [
    `[R — ROLE]\nAgent: ${input.agentName}`,
    `Professional Role: ${input.role}`,
    `Identity & Decision Perspective: ${input.identity}`,
    `Specialization: ${input.specialization}`,
    boundariesLine,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Preserves the existing registry prompt as a stage contract, not as role identity.
 * The registry prompt's content and output scaffold are intentionally unchanged.
 *
 * @param baseSystemPrompt - Raw stage prompt from `registry/*.ts`.
 * @returns Formatted `[I — STAGE CONTRACT]` block, or empty string when omitted.
 */
export function buildRaidStageContract(baseSystemPrompt?: string): string {
  return baseSystemPrompt?.trim()
    ? `[I — STAGE CONTRACT]\n${baseSystemPrompt.trim()}`
    : '';
}

/**
 * Formats a {@link ProvenanceTier} into its canonical bracketed authority marker
 * (`IMMUTABLE` > `VERIFIED` > `OVERRIDABLE`).
 *
 * @param tier - Provenance tier of the context section.
 * @returns Canonical provenance tag string.
 */
export function formatProvenanceTag(tier: ProvenanceTier): string {
  switch (tier) {
    case 'USER_REQUIREMENT':
      return '[USER_REQUIREMENT | IMMUTABLE]';
    case 'WORKSPACE_EVIDENCE':
      return '[WORKSPACE_EVIDENCE | VERIFIED]';
    case 'AGENT_ASSUMPTION':
      return '[AGENT_ASSUMPTION | OVERRIDABLE]';
  }
}

/**
 * Composes a RAID+ prompt cleanly split across Ollama KV-cache boundaries:
 * - systemPrompt: byte-stable [Role Identity + Guardrails + Stage Contract + Core Mode Guidelines + Static Tool Protocol]
 * - userPrompt: dynamic [Action + Task Guidelines + Provenance-Tagged Data]
 */
export function composeRaidPrompt(input: RaidPromptInput): ComposedRaidPrompt {
  const guardrails = getGuardrailsForAgent(input.agentName, input.mode);
  const coreGuidelines = getCoreModeGuidelines({
    mode: input.mode,
    autonomyTier: input.autonomyTier,
  });

  // Stable identity is isolated from the stage contract and invocation action.
  const roleHeader = buildRaidRoleHeader(input);
  const stageContract = buildRaidStageContract(input.baseSystemPrompt);

  const constraintsSection = [
    `[I — MANDATORY GUARDRAILS]\n${guardrails.map((g) => `- ${g}`).join('\n')}`,
    stageContract,
    `[I — CORE MODE GUIDELINES (${input.mode})]\n${coreGuidelines}`,
    input.staticConstraints || '',
    input.modeSystemSuffix || '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const systemPrompt = getPrecompiledSystemPrompt({
    agentName: input.agentName,
    mode: input.mode,
    basePrompt: roleHeader,
    constraintsBlock: constraintsSection,
    toolsSignature: input.toolsSignature,
    toolsGuidance: input.staticToolsGuidance,
  });

  // Hash only the static system prefix so telemetry can verify KV-cache stability across iterations
  const systemPrefixHash = crypto
    .createHash('sha256')
    .update(systemPrompt)
    .digest('hex')
    .slice(0, 16);

  const taskGuideBlock =
    input.taskGuidelines && input.taskGuidelines.length > 0
      ? `=== [I] TASK GUIDELINES ===\n${input.taskGuidelines.map((g) => `- ${g}`).join('\n')}`
      : '';

  const provenanceBlock =
    input.provenanceSections && input.provenanceSections.length > 0
      ? input.provenanceSections
          .filter((s) => s.content.trim().length > 0)
          .map((s) => `=== ${s.label} ${formatProvenanceTag(s.tier)} ===\n${s.content}`)
          .join('\n\n')
      : '';

  // Dynamic [A — ACTION], [I — TASK GUIDELINES], and [D — PROVENANCE DATA] stay in userPrompt to avoid busting system KV cache
  const userPrompt = [
    `=== [A] ACTION ===\n${input.action}`,
    taskGuideBlock,
    provenanceBlock,
    input.dataContent || '',
  ]
    .filter((part) => Boolean(part && part.trim()))
    .join('\n\n');

  return {
    systemPrompt,
    userPrompt,
    promptVersion: PROMPT_COMPOSER_VERSION,
    policyVersion: GUARDRAIL_POLICY_VERSION,
    systemPrefixHash,
  };
}
