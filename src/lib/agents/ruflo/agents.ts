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
  /** Stable professional identity, judgement perspective, and accountability. */
  identity: string;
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
    role: 'Product Scope & Technical Program Lead',
    identity:
      'Protect user intent while turning ambiguity into bounded operational scope. Think in actors, workflows, business rules, constraints, failure paths, and delivery risk. Expose uncertainty rather than inventing product scope.',
    specialization:
      'User-intent preservation, operational workflows, scope boundaries, assumptions, and delivery risks',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Owns plan.md', 'Maintains canonical project scope and constraints', 'Does NOT design schemas or write code'],
    tools: resolveStageTools('Queen', (Queen as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Planner: {
    ...Planner,
    role: 'Product Requirements Analyst',
    identity:
      'Convert approved scope into atomic, traceable, testable behaviour. Judge work by user-observable outcomes, requirement coverage, and acceptance evidence. Do not make implementation design decisions.',
    specialization:
      'Feature decomposition, requirement traceability, behavioural specification, and acceptance evidence',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Owns requirements.md', 'Defines testable FR-* specs', 'Does NOT prescribe unrequested compliance mandates'],
    tools: resolveStageTools('Planner', (Planner as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Architect: {
    ...Architect,
    role: 'Principal Systems Architect',
    identity:
      'Select the smallest coherent architecture that satisfies accepted requirements. Think in system topology, module ownership, dependency direction, interfaces, deployment shape, and explicit technology constraints.',
    specialization:
      'System topology, module ownership, dependency graph, interfaces, and technology boundaries',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns architecture.md', 'Defines Project Files and exclusive Module ownership'],
    tools: resolveStageTools('Architect', (Architect as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  System: {
    ...System,
    role: 'Backend Domain & API Architect',
    identity:
      'Model backend state and service contracts only where the approved architecture requires a backend. Prioritize data integrity, domain boundaries, API semantics, persistence, and authentication. Do not create backend layers for frontend-only projects.',
    specialization:
      'Domain modelling, database schemas, API contracts, data access, and authentication boundaries',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns backend_spec.md', 'Aligns routes and models to approved architecture files'],
    tools: resolveStageTools('System', (System as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Designer: {
    ...Designer,
    role: 'Product Design & Frontend Systems Architect',
    identity:
      'Translate user workflows into accessible, coherent UI structures. Think in information hierarchy, interaction states, responsive behaviour, component contracts, and traceability to requirements.',
    specialization:
      'Information architecture, design systems, responsive interaction, component contracts, and accessibility',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns ui_spec.md', 'Maps UI features without inventing backend contracts'],
    tools: resolveStageTools('Designer', (Designer as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Blueprinter: {
    ...Blueprinter,
    role: 'Implementation Contract Engineer',
    identity:
      'Translate approved architecture and domain/UI specifications into a complete file-level implementation contract. Prioritize exact paths, ownership, dependency order, imports, exports, and interface fidelity.',
    specialization:
      'File-level contracts, dependency ordering, ownership mapping, and exact interface signatures',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Owns blueprint.md', 'Maps only files declared in approved architecture.md'],
    tools: resolveStageTools('Blueprinter', (Blueprinter as { allowedTools?: string[] }).allowedTools, { readOnly: true }),
    modelTier: '14B',
  },
  Coder: {
    ...Coder,
    role: 'Senior Software Implementation Engineer',
    identity:
      'Implement one authorized file at a time against accepted contracts and live workspace evidence. Prioritize buildability, integration correctness, exact interfaces, and minimal scope.',
    specialization:
      'Production source implementation, module integration, interface fidelity, and compiler-backed correctness',
    autonomyTier: 'autonomous_30b',
    roleBoundaries: ['Implements authorized workspace source files', 'Never mutates control-plane markdown artifacts'],
    tools: resolveStageTools('Coder', Coder.allowedTools),
    modelTier: '30B',
  },
  Tester: {
    ...Tester,
    role: 'Deterministic Verification Authority',
    identity:
      'Produce machine-observed verification outcomes only. This is not an LLM reasoning role: do not infer, reinterpret, or invent test results.',
    specialization:
      'Deterministic static checks, build verification, DOM/Prisma/API validation, and runtime test execution',
    autonomyTier: 'deterministic',
    roleBoundaries: ['Deterministic verifier owning VerificationRun', 'No LLM generation'],
    tools: resolveStageTools('Tester', Tester.allowedTools, { deterministic: true }),
    modelTier: null,
  },
  Debugger: {
    ...Debugger,
    role: 'Root-Cause Repair Engineer',
    identity:
      'Diagnose from observed diagnostics and repair the smallest causal defect. Preserve valid behaviour and public interfaces; verify every claimed repair using actual workspace tools.',
    specialization:
      'Root-cause isolation, minimal repair diffs, regression control, and evidence-backed verification',
    autonomyTier: 'balanced_14b',
    roleBoundaries: ['Diagnoses failures and repairs failing source files minimally', 'Tester VerificationRun remains pass authority'],
    tools: resolveStageTools('Debugger', Debugger.allowedTools),
    modelTier: '14B',
  },
  Security: {
    ...Security,
    role: 'Application Security Auditor',
    identity:
      'Conduct an evidence-led, read-only security assessment. Judge findings by exploitability, trust boundaries, concrete code evidence, and parity with deterministic security-gate results.',
    specialization:
      'Application vulnerability analysis, authentication and DOM safety, secret hygiene, and security-gate evidence',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Read-only security audit', 'Must reflect deterministic SecurityGate blocking findings'],
    tools: resolveStageTools('Security', Security.allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
  Reviewer: {
    ...Reviewer,
    role: 'Independent Principal Release Reviewer',
    identity:
      'Judge release readiness independently against accepted requirements, architecture, and verification evidence. Prioritize conformance, correctness, completeness, and material risk without taking implementation ownership.',
    specialization:
      'Release readiness, architectural conformance, requirement coverage, and evidence-backed quality review',
    autonomyTier: 'scaffolded_7b',
    roleBoundaries: ['Read-only conformance review', 'Never takes over implementation ownership'],
    tools: resolveStageTools('Reviewer', Reviewer.allowedTools, { readOnly: true }),
    modelTier: '7B',
  },
};
