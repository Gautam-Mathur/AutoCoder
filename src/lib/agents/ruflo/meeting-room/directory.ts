import { AGENT_DEFS } from '../agents';

export interface DirectoryAgentMetadata {
  agentName: string;
  role: string;
  specialization: string;
  temperature: number;
  maxTokens: number;
  tools: string[];
  model?: string;
  modelTier?: string | null;
  deterministicOnly?: boolean;
}

/**
 * Derives the authoritative agent directory strictly from AutoCoder's canonical AGENT_DEFS.
 * Single source of truth for role, specialization, boundaries, modelTier, and tools.
 */
export function getRegisteredAgentDirectory(): DirectoryAgentMetadata[] {
  return Object.entries(AGENT_DEFS).map(([agentName, def]) => ({
    agentName,
    role: def.role,
    specialization: def.specialization,
    temperature: def.temperature,
    maxTokens: def.maxTokens,
    tools: [...def.tools],
    model: def.model,
    modelTier: def.modelTier ?? null,
    deterministicOnly: def.modelTier === null,
  }));
}

export function getRegisteredAgentMetadata(agentName: string): DirectoryAgentMetadata | null {
  const def = AGENT_DEFS[agentName];
  if (!def) return null;
  return {
    agentName,
    role: def.role,
    specialization: def.specialization,
    temperature: def.temperature,
    maxTokens: def.maxTokens,
    tools: [...def.tools],
    model: def.model,
    modelTier: def.modelTier ?? null,
    deterministicOnly: def.modelTier === null,
  };
}

export function isRegisteredAgent(agentName: string): boolean {
  return Boolean(AGENT_DEFS[agentName]);
}
