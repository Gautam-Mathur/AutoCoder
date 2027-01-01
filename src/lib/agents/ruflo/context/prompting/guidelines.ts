/**
 * @file Static core mode guidelines and dynamic per-invocation task guidelines for RAID+ prompts.
 * Separates autonomy-tier static guidance (placed in `systemPrompt`) from invocation-specific
 * target/syntax/retry rules (placed in `userPrompt`) to preserve KV-cache prefix hits.
 */
import type { AutonomyTier, RaidPromptMode } from './types';

/**
 * Agent-specific execution playbooks. These are task procedures, not policy:
 * immutable prohibitions remain exclusively in guardrails.ts.
 */
export const AGENT_TASK_GUIDELINES: Readonly<Record<string, readonly string[]>> = {
  Queen: [
    'Use the user request as the scope source. Separate explicit requirements, necessary operational assumptions, and unresolved decisions.',
    'Model relevant actors, triggers, workflow steps, outcomes, business rules, persistent state, and failure paths.',
    'Defer database schemas, API routes, source file trees, module ownership, and implementation code to downstream stages.',
  ],
  Planner: [
    'Use accepted plan.md as the scope baseline; do not create features that cannot be traced to it.',
    'Map each feature to functional requirements and acceptance criteria with stable, consistent identifiers.',
    'Make acceptance criteria observable and testable, including meaningful negative cases where relevant.',
    'Expose missing product decisions instead of filling them with invented implementation choices.',
  ],
  Architect: [
    'Reconcile plan.md and requirements.md before choosing architecture; preserve every user-mandated technology choice.',
    'Choose the smallest topology that satisfies the requirements and avoid speculative services, layers, or infrastructure.',
    'Enumerate concrete project files and assign each implementation file to exactly one module owner.',
    'Keep module dependencies explicit and acyclic; ensure the folder tree and Project Files inventory agree.',
  ],
  System: [
    'Check the approved architecture for a backend requirement before defining entities, APIs, services, or middleware.',
    'Derive every entity and endpoint from accepted requirements and architecture rather than generic application conventions.',
    'Keep entity fields, API request/response shapes, service responsibilities, and authentication rules consistent.',
    'Do not introduce UI components, frontend routes, or files owned by other stages.',
  ],
  Designer: [
    'Map each page and component to accepted functional requirements; do not invent screens for backend-only requirements.',
    'Bind UI actions only to approved backend endpoints and preserve exact method/path contracts.',
    'Specify component props, interaction states, responsive behaviour, semantic structure, and accessibility expectations.',
    'Keep the UI inventory aligned with the approved architecture and file ownership.',
  ],
  Blueprinter: [
    'Use only concrete files declared in the approved architecture Project Files inventory.',
    'Place each local dependency before the file that imports it and preserve the approved module ownership.',
    'Specify exact exported symbols, component props, API shapes, entity fields, and critical DOM identifiers.',
    'List only the additional specification sections Coder needs for the current file; do not copy entire upstream documents.',
  ],
  Coder: [
    'Treat the active target file as the complete mutation scope for this invocation.',
    'Use the matching blueprint section and only the relevant accepted specification sections for the target.',
    'Inspect direct local dependencies and confirm their live exports, signatures, types, and DOM identifiers before importing or referencing them.',
    'Preserve the target file’s required exports and integration contracts; do not create adjacent files unless the blueprint explicitly authorizes them.',
    'After a tool-based write or patch, run the available syntax/type checks and use their actual output to determine completion.',
  ],
  Debugger: [
    'Start from the supplied diagnostics and reproduce or inspect the failing path before editing.',
    'Trace the root cause through the failing file and its direct dependencies; avoid symptom-only edits.',
    'Keep the patch limited to the causal defect and preserve previously valid behaviour and public interfaces.',
    'Run the narrowest relevant verification first, then broader checks when available; report only observed results.',
  ],
  Security: [
    'Use supplied source evidence and deterministic security-gate findings as the audit evidence set.',
    'For each finding, identify the exact file and line evidence, affected trust boundary, and plausible impact.',
    'Separate confirmed vulnerabilities from recommendations or unverified concerns.',
    'Do not infer that an uninspected control, dependency, or security check is safe.',
  ],
  Reviewer: [
    'Evaluate against accepted requirements, architecture, implementation evidence, and deterministic verification outputs.',
    'Trace each material finding to a requirement, architecture rule, file, or verification result.',
    'Separate release-blocking correctness or conformance failures from non-blocking quality observations.',
    'Assess independently; do not assume that an implementer’s explanation or claimed test result is proof.',
  ],
};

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
  // Stable per-agent playbook first; invocation-specific rules are appended below.
  const rules: string[] = [...(AGENT_TASK_GUIDELINES[agentName] || [])];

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
