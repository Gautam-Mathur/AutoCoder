/**
 * @fileoverview Dynamic token budget and stage timeout calculator for Ruflo pipeline agents.
 * Scales output token budgets and execution timeouts based on upstream ledger complexity
 * (feature counts, planned file counts, or generated codebase size).
 */
import { StageLedger } from './memory';
import { AGENT_DEFS } from './agents';

/**
 * Result returned by {@link calculateTokenBudget}, including the capped token limit,
 * corresponding stage timeout in milliseconds, and diagnostic formula metadata.
 */
export interface TokenBudgetResult {
  budget: number;
  timeoutMs: number;
  breakdown: {
    featuresCount?: number;
    fileCount?: number;
    totalCodeChars?: number;
    formulaApplied: string;
  };
}

/**
 * Default per-stage execution timeout baselines (in milliseconds), tuned to accommodate
 * local CPU inference prefill and generation latency on large models.
 */
export const DEFAULT_STAGE_TIMEOUT_MS: Record<string, number> = {
  Queen: 3600_000,       // 60 minutes (CPU local inference prefill + generation on 30B models)
  Planner: 3600_000,     // 60 minutes
  Architect: 3600_000,   // 60 minutes
  System: 3600_000,      // 60 minutes
  Designer: 3600_000,    // 60 minutes
  Blueprinter: 3600_000, // 60 minutes
  Coder: 7200_000,       // 120 minutes
  Tester: 1800_000,      // 30 minutes
  Debugger: 7200_000,    // 120 minutes (large CPU context prefill & repair)
  Security: 3600_000,    // 60 minutes
  Reviewer: 3600_000,    // 60 minutes
};

/**
 * Counts bulleted or numbered list items under a specific markdown heading (h1-h4).
 * Used to estimate specification complexity from `Features` or `Project Folder Structure` sections.
 */
export function countSectionItems(markdown: string, sectionName: string): number {
  if (!markdown) return 0;
  // Escape regex metacharacters in the target section heading before building the pattern
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = markdown.match(
    new RegExp(`^#{1,4}\\s*${escaped}\\s*$([\\s\\S]*?)(?=^#{1,4}\\s+|$)`, 'im')
  );
  if (!match) return 0;
  return match[1].split('\n').filter((line) => /^\s*(?:[-*]|\d+\.)\s+/.test(line)).length;
}

/**
 * Computes the adaptive output token budget and timeout for a given pipeline agent
 * using artifacts recorded in the shared {@link StageLedger}.
 */
export function calculateTokenBudget(
  agentName: string,
  ledger: StageLedger
): TokenBudgetResult {
  let budget = 16384;
  const breakdown: {
    featuresCount?: number;
    fileCount?: number;
    totalCodeChars?: number;
    formulaApplied: string;
  } = {
    formulaApplied: 'base_default',
  };

  if (agentName === 'Planner') {
    const taskSpec = ledger.read('taskSpec');
    const featuresCount = countSectionItems(typeof taskSpec === 'string' ? taskSpec : taskSpec?.content || '', 'Features') || 3;
    budget = 16384 + featuresCount * 1024;
    breakdown.featuresCount = featuresCount;
    breakdown.formulaApplied = '16384 + (featuresCount * 1024)';
  } else if (agentName === 'Architect') {
    const planner = ledger.read('planner');
    const featuresCount = countSectionItems(typeof planner === 'string' ? planner : planner?.content || '', 'Features') || 3;
    budget = 16384 + featuresCount * 1024;
    breakdown.featuresCount = featuresCount;
    breakdown.formulaApplied = '16384 + (featuresCount * 1024)';
  } else if (agentName === 'System' || agentName === 'Designer') {
    const planner = ledger.read('planner');
    const featuresCount = countSectionItems(typeof planner === 'string' ? planner : planner?.content || '', 'Features') || 3;
    const architect = ledger.read('architect');
    const fileCount = countSectionItems(typeof architect === 'string' ? architect : architect?.content || '', 'Project Folder Structure') || 5;
    budget = 16384 + featuresCount * 1024 + fileCount * 1024;
    breakdown.featuresCount = featuresCount;
    breakdown.fileCount = fileCount;
    breakdown.formulaApplied = '16384 + (featuresCount * 1024) + (fileCount * 1024)';
  } else if (agentName === 'Coder') {
    const architect = ledger.read('architect');
    const fileCount = countSectionItems(typeof architect === 'string' ? architect : architect?.content || '', 'Project Folder Structure') || 5;
    budget = 32768 + fileCount * 2048;
    breakdown.fileCount = fileCount;
    breakdown.formulaApplied = '32768 + (fileCount * 2048)';
  } else if (agentName === 'Debugger' || agentName === 'Tester') {
    const coderState = ledger.read('coder') || {};
    let totalChars = 0;
    Object.values(coderState).forEach((code: any) => {
      const codeStr = typeof code === 'string' ? code : code?.content ?? '';
      totalChars += codeStr.length;
    });
    // Approximate 4 characters per token and size budget to half of total codebase tokens
    const totalTokens = Math.round(totalChars / 4);
    budget = Math.max(16384, Math.round(totalTokens * 0.5));
    breakdown.totalCodeChars = totalChars;
    breakdown.formulaApplied = 'max(16384, round((totalCodeChars / 4) * 0.5))';
  } else if (agentName === 'Security' || agentName === 'Reviewer') {
    budget = 8192;
    breakdown.formulaApplied = 'fixed_8192_for_audit_agents';
  } else {
    const def = AGENT_DEFS[agentName];
    if (def && typeof def.maxTokens === 'number') {
      budget = Math.max(16384, def.maxTokens);
    }
    breakdown.formulaApplied = 'agent_def_max_tokens_fallback';
  }

  // Enforce hard upper caps (64k for heavy generation/repair stages, 32k otherwise)
  const MAX_BUDGET = agentName === 'Coder' || agentName === 'Debugger' ? 65536 : 32768;
  budget = Math.min(budget, MAX_BUDGET);

  const baseTimeout = DEFAULT_STAGE_TIMEOUT_MS[agentName] || 600_000;
  // Ensure timeout scales at least 50ms per budgeted token when budget exceeds baseline
  const timeoutMs = Math.max(baseTimeout, Math.round(budget * 50));

  return {
    budget,
    timeoutMs,
    breakdown,
  };
}
