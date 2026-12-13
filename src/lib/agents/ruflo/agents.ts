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
  schema?: any;
  getContext?: (ledger: any, targetFile?: string) => Promise<string>;
  tools: string[];
  model?: string;
  modelTier?: ModelTier;
}

export const AGENT_DEFS: Record<string, AgentDef> = {
  Queen:       { ...Queen, tools: [], modelTier: '7B' },
  Planner:     { ...Planner, tools: [], modelTier: '7B' },
  Architect:   { ...Architect, tools: [], modelTier: '14B' },
  System:      { ...System, tools: [], modelTier: '14B' },
  Designer:    { ...Designer, tools: [], modelTier: '14B' },
  Blueprinter: { ...Blueprinter, tools: [], modelTier: '14B' },
  Coder:       { ...Coder, tools: Coder.allowedTools, modelTier: '30B' },
  Tester:      { ...Tester, tools: [], modelTier: null },
  Debugger:    { ...Debugger, tools: Debugger.allowedTools, modelTier: '14B' },
  Security:    { ...Security, tools: [], modelTier: '7B' },
  Reviewer:    { ...Reviewer, tools: [], modelTier: '7B' },
};
