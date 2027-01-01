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
 * - systemPrompt: byte-stable [Role + Guardrails + Core Mode Guidelines + Base Prompt + Static Tool Protocol]
 * - userPrompt: dynamic [Action + Task Guidelines + Provenance-Tagged Data]
 */
export function composeRaidPrompt(input: RaidPromptInput): ComposedRaidPrompt {
  const guardrails = getGuardrailsForAgent(input.agentName, input.mode);
  const coreGuidelines = getCoreModeGuidelines({
    mode: input.mode,
    autonomyTier: input.autonomyTier,
  });

  // [R — ROLE] + [I — MANDATORY GUARDRAILS / CORE MODE GUIDELINES] live in systemPrompt (static per agent/mode/tools)
  const boundariesLine =
    input.roleBoundaries && input.roleBoundaries.length > 0
      ? `Role Boundaries: ${input.roleBoundaries.join('; ')}`
      : '';

  const roleHeader = [
    `[R — ROLE]\nYou are ${input.agentName} (${input.role}).`,
    `Specialization: ${input.specialization}`,
    boundariesLine,
    input.baseSystemPrompt ? `Stage Charter:\n${input.baseSystemPrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const constraintsSection = [
    `[I — MANDATORY GUARDRAILS]\n${guardrails.map((g) => `- ${g}`).join('\n')}`,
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
