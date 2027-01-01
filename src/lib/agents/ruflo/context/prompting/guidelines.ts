/**
 * @file Static core mode guidelines and dynamic per-invocation task guidelines for RAID+ prompts.
 * Separates autonomy-tier static guidance (placed in `systemPrompt`) from invocation-specific
 * target/syntax/retry rules (placed in `userPrompt`) to preserve KV-cache prefix hits.
 */
import type { AutonomyTier, RaidPromptMode } from './types';

/**
 * Static mode-level core guidelines kept inside systemPrompt so Ollama KV prefix cache
 * stays byte-identical across invocations for a given (agentName, mode, toolSignature).
 */
export function getCoreModeGuidelines(params: {
  mode: RaidPromptMode;
  autonomyTier?: AutonomyTier;
}): string {
  const { autonomyTier } = params;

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

  // Scope tool mutations strictly to the active target file when running in EXECUTION mode
  if (mode === 'EXECUTION' && targetFile) {
    rules.push(`Target file scope: "${targetFile}". All tool writes/diffs MUST target ONLY "${targetFile}".`);
    if (agentName === 'Coder') {
      rules.push(`If implementing "${targetFile}" using write_file or apply_diff, inspect direct local dependencies via read_file first and verify with check_syntax.`);
    }
  }

  // Enforce pure ECMAScript for JS/JSX files because tsc checkJs rejects TS type syntax (TS8010/TS8011)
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
