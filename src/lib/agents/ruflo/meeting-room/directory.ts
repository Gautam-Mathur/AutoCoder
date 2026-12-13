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

const AGENT_ROLE_METADATA: Record<string, { role: string; specialization: string }> = {
  Queen: {
    role: 'Technical Program Lead',
    specialization: 'Scope definition, constraints, risk assessment, and objective alignment',
  },
  Planner: {
    role: 'Product & Requirements Analyst',
    specialization: 'Feature decomposition, functional requirements, and acceptance criteria',
  },
  Architect: {
    role: 'Systems Architect',
    specialization: 'System topology, module ownership, dependency graph, and tech stack boundaries',
  },
  System: {
    role: 'Backend & Database Engineer',
    specialization: 'Database schemas, API contracts, data access, and authentication flows',
  },
  Designer: {
    role: 'UI/UX & Frontend Architect',
    specialization: 'Component hierarchy, design tokens, layout flows, and user interactions',
  },
  Blueprinter: {
    role: 'Specification Blueprint Engineer',
    specialization: 'File-level dependency mapping, interface signatures, and build ordering',
  },
  Coder: {
    role: 'Full-Stack Implementation Engineer',
    specialization: 'Source code synthesis, module implementation, and shared workspace authoring',
  },
  Tester: {
    role: 'Verification & QA Engineer',
    specialization: 'Static checks, build verification, DOM/Prisma/API validation, and runtime tests',
  },
  Debugger: {
    role: 'Surgical Debugging Specialist',
    specialization: 'Root-cause diagnostics, surgical patch diffs, and regression resolution',
  },
  Security: {
    role: 'Application Security Auditor',
    specialization: 'Vulnerability analysis, auth/DOM safety, secret hygiene, and gate compliance',
  },
  Reviewer: {
    role: 'Principal Code Reviewer',
    specialization: 'Architectural conformance, requirement coverage, and code quality review',
  },
};

/**
 * Derives the authoritative agent directory strictly from AutoCoder's existing AGENT_DEFS.
 * Never maintains a duplicate registry of agent definitions.
 */
export function getRegisteredAgentDirectory(): DirectoryAgentMetadata[] {
  return Object.entries(AGENT_DEFS).map(([agentName, def]) => {
    const meta = AGENT_ROLE_METADATA[agentName] || {
      role: `${agentName} Agent`,
      specialization: 'AutoCoder pipeline engineering specialist',
    };
    return {
      agentName,
      role: meta.role,
      specialization: meta.specialization,
      temperature: def.temperature,
      maxTokens: def.maxTokens,
      tools: [...def.tools],
      model: def.model,
      modelTier: def.modelTier ?? null,
      deterministicOnly: def.modelTier === null,
    };
  });
}

export function getRegisteredAgentMetadata(agentName: string): DirectoryAgentMetadata | null {
  const def = AGENT_DEFS[agentName];
  if (!def) return null;
  const meta = AGENT_ROLE_METADATA[agentName] || {
    role: `${agentName} Agent`,
    specialization: 'AutoCoder pipeline engineering specialist',
  };
  return {
    agentName,
    role: meta.role,
    specialization: meta.specialization,
    temperature: def.temperature,
    maxTokens: def.maxTokens,
    tools: [...def.tools],
    model: def.model,
  };
}

export function isRegisteredAgent(agentName: string): boolean {
  return Boolean(AGENT_DEFS[agentName]);
}
