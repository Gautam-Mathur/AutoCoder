import { AGENT_DEFS, type ModelTier } from '../agents';

export interface ModelRouteResolution {
  agentName: string;
  modelTier: ModelTier;
  provider: string;
  modelTag: string;
  deterministicOnly: boolean;
  reason?: string;
}

export class ModelRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelRoutingError';
  }
}

/**
 * Section 13: Central Model Router.
 * - Maps agentName strictly via canonical AGENT_DEFS (never lets agents pick arbitrary models dynamically).
 * - Preserves deterministic-only agents (Tester -> modelTier: null).
 * - Enforces configured 7B minimum tier for COLLABORATION unless OLLAMA_COLLAB_MODEL is explicitly overridden.
 * - Refuses silent fallback when an explicitly verified installedModels list omits the configured tag.
 */
export function resolveAgentModelRoute(params: {
  agentName: string;
  provider: string;
  configuredModel: string;
  installedModels?: string[];
  tierModels?: Partial<Record<'7B' | '14B' | '30B', string>>;
  enableTierRouting?: boolean;
  mode?: 'EXECUTION' | 'COLLABORATION';
  explicitCollabModel?: string;
}): ModelRouteResolution {
  const {
    agentName,
    provider,
    configuredModel,
    installedModels,
    tierModels,
    enableTierRouting = process.env.AUTOCODER_TIER_ROUTING !== 'false',
    mode = 'EXECUTION',
    explicitCollabModel,
  } = params;

  const def = AGENT_DEFS[agentName];
  if (!def) {
    throw new ModelRoutingError(`Unknown agent "${agentName}" cannot be routed through central model router.`);
  }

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

  let targetTag = configuredModel;
  let routeReason = 'configured fallback model';
  if (provider === 'ollama' && enableTierRouting) {
    if (mode === 'COLLABORATION') {
      const explicitOverride = explicitCollabModel?.trim();
      if (explicitOverride) {
        targetTag = explicitOverride;
        routeReason = 'explicit OLLAMA_COLLAB_MODEL override';
      } else if (tierModels?.['7B']) {
        targetTag = tierModels['7B']!;
        routeReason = '7B minimum floor for COLLABORATION';
      } else if (tierModels?.[tier]) {
        targetTag = tierModels[tier]!;
        routeReason = `execution tier ${tier} (no 7B tag configured)`;
      }
    } else if (tierModels && tierModels[tier]) {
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
