import type { AutonomyTier, RaidPromptMode } from './types';

/**
 * Static mode-level core guidelines kept inside systemPrompt so Ollama KV prefix cache
 * stays byte-identical across invocations for a given (agentName, mode, toolSignature).
 */
export function getCoreModeGuidelines(params: {
  mode: RaidPromptMode;
  autonomyTier?: AutonomyTier;
}): string {
  const { mode, autonomyTier } = params;

  if (mode === 'COLLABORATION') {
    return [
      'Talk naturally like a senior engineer collaborating around a whiteboard in crisp, concrete sentences.',
      'SOLUTION-FIRST RULE: Whenever raising a problem, risk, or challenge, include a concrete PROPOSED SOLUTION with implementation details, trade-offs, dependencies, and acceptance criteria.',
      'COLLECTIVE REASONING RULE: Read teammate points carefully; advance existing solutions or reply NO_CONTRIBUTION rather than repeating.',
      'EVIDENCE GROUNDING RULE: Strictly distinguish PROPOSED architecture/files from EXISTING files in VFS.',
      'If recommending a formal decision, optionally append one line: DECISION_PROPOSAL: <title> | <decision summary>.',
    ].join('\n');
  }

  switch (autonomyTier) {
    case 'scaffolded_7b':
      return 'Autonomy Tier (Scaffolded): follow the exact structured contract headings and machine-validated blocks closely to avoid omissions.';
    case 'balanced_14b':
      return 'Autonomy Tier (Balanced): exercise clear architectural judgment in prose while keeping file ownership, dependencies, and requirement IDs exact.';
    case 'autonomous_30b':
      return 'Autonomy Tier (High): explore workspace dependencies autonomously with tools, verify edge cases, and write complete production implementations cleanly.';
    case 'deterministic':
      return 'Deterministic stage: no LLM generation required.';
    default:
      return 'Follow structured stage expectations and keep machine-validated identifiers accurate.';
  }
}

/**
 * Dynamic per-invocation task guidelines placed strictly in userPrompt (D/A slot),
 * NEVER in systemPrompt so KV prefix caching stays intact across Coder file loops & retries.
 */
export function selectTaskGuidelines(params: {
  agentName: string;
  mode: RaidPromptMode;
  targetFile?: string;
  attempt?: number;
  isPatchMode?: boolean;
  isRepairMode?: boolean;
}): string[] {
  const { agentName, mode, targetFile, attempt = 1, isPatchMode, isRepairMode } = params;
  const rules: string[] = [];

  if (mode === 'EXECUTION' && targetFile) {
    rules.push(`Target file scope: "${targetFile}". All tool writes/diffs MUST target ONLY "${targetFile}".`);
    if (agentName === 'Coder') {
      rules.push(`If implementing "${targetFile}" using write_file or apply_diff, inspect direct local dependencies via read_file first and verify with check_syntax.`);
    }
  }

  if (targetFile && /\.(js|mjs|cjs|jsx)$/i.test(targetFile)) {
    rules.push(
      'JavaScript Syntax Rule: use pure standard ECMAScript only. NEVER emit TypeScript `as Type` casts or `: Type` type annotations (causes TS8010/TS8011 under checkJs). Use `instanceof` guards or JSDoc.'
    );
  }

  if (isPatchMode) {
    rules.push(
      'Incremental Patch Mode: emit minimal <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks with exact anchor lines; never rewrite unchanged sections.'
    );
  }

  if (isRepairMode || attempt > 1) {
    rules.push(
      `Retry / Repair Attempt #${attempt}: review prior validation diagnostics carefully and fix every root cause without regressing previously valid sections.`
    );
  }

  return rules;
}
