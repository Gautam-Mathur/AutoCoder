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

export type ModelTier = '7B' | '14B' | '30B' | null;

export interface AgentDef {
  name: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  tools: string[];
  model?: string;
  modelTier?: ModelTier;
}

const MUTATING_OR_EXEC_TOOLS = new Set([
  'write_file',
  'apply_diff',
  'delete_file',
  'npm_install',
  'build_project',
  'run_tests',
]);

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

export const AGENT_DEFS: Record<string, AgentDef> = {
  Queen:       { ...Queen, tools: resolveStageTools('Queen', (Queen as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '7B' },
  Planner:     { ...Planner, tools: resolveStageTools('Planner', (Planner as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '7B' },
  Architect:   { ...Architect, tools: resolveStageTools('Architect', (Architect as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '14B' },
  System:      { ...System, tools: resolveStageTools('System', (System as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '14B' },
  Designer:    { ...Designer, tools: resolveStageTools('Designer', (Designer as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '14B' },
  Blueprinter: { ...Blueprinter, tools: resolveStageTools('Blueprinter', (Blueprinter as { allowedTools?: string[] }).allowedTools, { readOnly: true }), modelTier: '14B' },
  Coder:       { ...Coder, tools: resolveStageTools('Coder', Coder.allowedTools), modelTier: '30B' },
  Tester:      { ...Tester, tools: resolveStageTools('Tester', Tester.allowedTools, { deterministic: true }), modelTier: null },
  Debugger:    { ...Debugger, tools: resolveStageTools('Debugger', Debugger.allowedTools), modelTier: '14B' },
  Security:    { ...Security, tools: resolveStageTools('Security', Security.allowedTools, { readOnly: true }), modelTier: '7B' },
  Reviewer:    { ...Reviewer, tools: resolveStageTools('Reviewer', Reviewer.allowedTools, { readOnly: true }), modelTier: '7B' },
};
