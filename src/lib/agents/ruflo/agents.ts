/**
 * @file Central registry of Ruflo pipeline agent definitions and stage tool policies.
 * Combines each stage module's base prompt/config with role metadata, autonomy tier,
 * model tier routing hints, and read-only / deterministic tool enforcement.
 */
import * as Queen from './registry/Queen';
import * as Planner from './registry/Planner';
import * as Architect from './registry/Architect';
import * as System from './registry/System';
import * as Designer from './registry/Designer';
import * as Blueprinter from './registry/Blueprinter';
import * as Coder from './registry/Coder';
import * as Tester from './registry/Tester';
import * as Debugger from './registry/Debugger';
import * as Security from './registry/Security';
import * as Reviewer from './registry/Reviewer';
import type { AutonomyTier } from './context/prompting/types';

/**
 * Target Ollama parameter tier assigned to an agent stage (`null` for deterministic stages).
 */
export type ModelTier = '7B' | '14B' | '30B' | null;

/**
 * Complete runtime definition for a registered Ruflo pipeline agent.
 */
export interface AgentDef {
  name: string;
  role: string;
  specialization: string;
  autonomyTier: AutonomyTier;
  roleBoundaries: string[];
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  tools: string[];
  model?: string;
  modelTier?: ModelTier;
}

/**
 * Tool names that mutate workspace files or execute package/build/test commands;
 * forbidden on stages marked `readOnly`.
 */
const MUTATING_OR_EXEC_TOOLS = new Set([
  'write_file',
  'apply_diff',
  'delete_file',
  'npm_install',
  'build_project',
  'run_tests',
]);

/**
 * Validates and clones a stage's declared tool allowlist against registry safety policies.
 *
 * @param stageName - Human-readable stage identifier for error diagnostics.
 * @param declared - Tool names declared by the stage module.
 * @param opts - Stage capability constraints (`deterministic` disallows all tools; `readOnly` blocks mutating/exec tools).
 * @returns Defensive copy of the validated tool allowlist.
 * @throws Error if a deterministic or read-only stage declares prohibited tools.
 */
export function resolveStageTools(
  stageName: string,
  declared: readonly string[] = [],
  opts?: { deterministic?: boolean; readOnly?: boolean }
): string[] {
  const cloned = [...declared];
  if (opts?.deterministic && cloned.length > 0) {
    throw new Error(
      `Registry Policy Error: Deterministic stage "${stageName}" cannot declare tools (${cloned.join(', ')}).`
    );
  }
  if (opts?.readOnly) {
    const forbidden = cloned.filter((t) => MUTATING_OR_EXEC_TOOLS.has(t));
    if (forbidden.length > 0) {
      throw new Error(
        `Registry Policy Error: Read-only stage "${stageName}" cannot declare mutating or execution tools (${forbidden.join(', ')}).`
      );
    }
  }
  return cloned;
}

/**
 * Canonical map of all Ruflo pipeline stage definitions keyed by stage name.
 */
export const AGENT_DEFS: Record<string, AgentDef> = {
  Queen: {
    ...Queen,
    role: 'Technical Program Lead',
    specialization: 'Scope definition, constraints, risk assessment, and objective alignment',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Owns plan.md', 'Maintains canonical project scope and constraints', 'Does NOT design schemas or write code'],
    tools: resolveStageTools('Queen', (Queen as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Planner: {
    ...Planner,
    role: 'Product & Requirements Analyst',
    specialization: 'Feature decomposition, functional requirements, and acceptance criteria',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Owns requirements.md', 'Defines testable FR-* specs', 'Does NOT prescribe unrequested compliance mandates'],
    tools: resolveStageTools('Planner', (Planner as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Architect: {
    ...Architect,
    role: 'Systems Architect',
    specialization: 'System topology, module ownership, dependency graph, and tech stack boundaries',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns architecture.md', 'Defines Project Files and exclusive Module ownership'],
    tools: resolveStageTools('Architect', (Architect as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  System: {
    ...System,
    role: 'Backend & Database Engineer',
    specialization: 'Database schemas, API contracts, data access, and authentication flows',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns backend_spec.md', 'Aligns routes and models to approved architecture files'],
    tools: resolveStageTools('System', (System as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Designer: {
    ...Designer,
    role: 'UI/UX & Frontend Architect',
    specialization: 'Component hierarchy, design tokens, layout flows, and user interactions',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns ui_spec.md', 'Maps UI features without inventing backend contracts'],
    tools: resolveStageTools('Designer', (Designer as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Blueprinter: {
    ...Blueprinter,
    role: 'Specification Blueprint Engineer',
    specialization: 'File-level dependency mapping, interface signatures, and build ordering',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns blueprint.md', 'Maps only files declared in approved architecture.md'],
    tools: resolveStageTools('Blueprinter', (Blueprinter as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Coder: {
    ...Coder,
    role: 'Full-Stack Implementation Engineer',
    specialization: 'Source code synthesis, module implementation, and shared workspace authoring',
    autonomyTier: 'autonomous_30b',
    roleBoundaries: ['Implements authorized workspace source files', 'Never mutates control-plane markdown artifacts'],
    tools: resolveStageTools('Coder', Coder.allowedTools),
    modelTier: '30B',
  },
  Tester: {
    ...Tester,
    role: 'Verification & QA Engineer',
    specialization: 'Static checks, build verification, DOM/Prisma/API validation, and runtime tests',
    autonomyTier: 'deterministic',
    roleBoundaries: ['Deterministic verifier owning VerificationRun', 'No LLM generation'],
    tools: resolveStageTools('Tester', Tester.allowedTools, { deterministic: true }),
    modelTier: null,
  },
  Debugger: {
    ...Debugger,
    role: 'Surgical Debugging Specialist',
    specialization: 'Root-cause diagnostics, surgical patch diffs, and regression resolution',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Diagnoses failures and repairs failing source files minimally', 'Tester VerificationRun remains pass authority'],
    tools: resolveStageTools('Debugger', Debugger.allowedTools),
    modelTier: '14B',
  },
  Security: {
    ...Security,
    role: 'Application Security Auditor',
    specialization: 'Vulnerability analysis, auth/DOM safety, secret hygiene, and gate compliance',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Read-only security audit', 'Must reflect deterministic SecurityGate blocking findings'],
    tools: resolveStageTools('Security', Security.allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Reviewer: {
    ...Reviewer,
    role: 'Principal Code Reviewer',
    specialization: 'Architectural conformance, requirement coverage, and code quality review',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Read-only conformance review', 'Never takes over implementation ownership'],
    tools: resolveStageTools('Reviewer', Reviewer.allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
};
