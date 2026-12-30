import crypto from 'crypto';
import { getPrecompiledSystemPrompt } from '../prompt-prefix-cache';
import { getGuardrailsForAgent, GUARDRAIL_POLICY_VERSION, PROMPT_COMPOSER_VERSION } from './guardrails';
import { getCoreModeGuidelines } from './guidelines';
import type { ComposedRaidPrompt, ProvenanceTier, RaidPromptInput } from './types';

export function formatProvenanceTag(tier: ProvenanceTier): string {
  switch (tier) {
    case 'USER_REQUIREMENT':
      return '[USER_REQUIREMENT | IMMUTABLE]';
    case 'WORKSPACE_EVIDENCE':
      return '[WORKSPACE_EVIDENCE | VERIFIED]';
    case 'COMMITTED_DECISION':
      return '[COMMITTED_DECISION | BINDING]';
    case 'AGENT_ASSUMPTION':
      return '[AGENT_ASSUMPTION | OVERRIDABLE]';
    case 'UNRESOLVED_DISCUSSION':
      return '[UNRESOLVED_DISCUSSION | UNTRUSTED]';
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
