/**
 * @fileoverview Central Model Router mapping Ruflo agent names to concrete model
 * tiers and provider tags via `AGENT_DEFS`, preserving deterministic-only stages
 * and refusing silent fallback when an explicitly verified model tag is missing.
 */

import { AGENT_DEFS, type ModelTier } from '../agents';

/**
 * Resolved model routing decision for an agent invocation.
 */
export interface ModelRouteResolution {
  agentName: string;
  modelTier: ModelTier;
  provider: string;
  modelTag: string;
  deterministicOnly: boolean;
  reason?: string;
}

/**
 * Error thrown when an agent cannot be routed or its configured model is unavailable.
 */
export class ModelRoutingError extends Error {
  /**
   * Creates a `ModelRoutingError` with the provided diagnostic message.
   */
  constructor(message: string) {
    super(message);
    this.name = 'ModelRoutingError';
  }
}

/**
 * Section 13: Central Model Router.
 * - Maps agentName strictly via canonical AGENT_DEFS (never lets agents pick arbitrary models dynamically).
 * - Preserves deterministic-only agents (Tester -> modelTier: null).
 * - Refuses silent fallback when an explicitly verified installedModels list omits the configured tag.
 */
export function resolveAgentModelRoute(params: {
  agentName: string;
  provider: string;
  configuredModel: string;
  installedModels?: string[];
  tierModels?: Partial<Record<'7B' | '14B' | '30B', string>>;
  enableTierRouting?: boolean;
}): ModelRouteResolution {
  const {
    agentName,
    provider,
    configuredModel,
    installedModels,
    tierModels,
    enableTierRouting = process.env.AUTOCODER_TIER_ROUTING !== 'false',
  } = params;

  const def = AGENT_DEFS[agentName];
  if (!def) {
    throw new ModelRoutingError(`Unknown agent "${agentName}" cannot be routed through central model router.`);
  }

  // Default undefined tiers to 14B; null explicitly designates deterministic-only stages
  const tier: ModelTier = def.modelTier === undefined ? '14B' : def.modelTier;
  if (tier === null) {
    return {
      agentName,
      modelTier: null,
      provider,
      modelTag: 'deterministic',
      deterministicOnly: true,
      reason: 'deterministic-only agent (no LLM)',
    };
  }

  // Route Ollama models by execution tier when tier routing is enabled and a tier mapping exists
  let targetTag = configuredModel;
  let routeReason = 'configured fallback model';
  if (provider === 'ollama' && enableTierRouting) {
    if (tierModels && tierModels[tier]) {
      targetTag = tierModels[tier]!;
      routeReason = `execution tier ${tier}`;
    }
  } else if (provider === 'ollama' && !enableTierRouting) {
    routeReason = 'tier routing disabled';
  }

  if (!targetTag || !targetTag.trim()) {
    throw new ModelRoutingError(
      `Model Routing Error for agent "${agentName}" (tier ${tier}): no model configured for provider "${provider}".`
    );
  }

  // Strictly enforce configured model availability without silent fallback
  if (installedModels && installedModels.length > 0 && provider === 'ollama') {
    const exactOrBaseMatch = installedModels.some(
      (m) => m === targetTag || m.split(':')[0] === targetTag && !targetTag.includes(':')
    );
    if (!exactOrBaseMatch) {
      throw new ModelRoutingError(
        `Configured model "${targetTag}" for agent "${agentName}" (tier ${tier}, ${routeReason}) is not installed on Ollama. Installed models: [${installedModels.join(', ')}]. Silent fallback is disabled.`
      );
    }
  }

  return {
    agentName,
    modelTier: tier,
    provider,
    modelTag: targetTag,
    deterministicOnly: false,
    reason: routeReason,
  };
}
