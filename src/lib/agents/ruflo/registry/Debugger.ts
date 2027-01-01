/**
 * @module registry/Debugger
 * Agent definition for the Debugger repair stage, invoked during Tester or
 * audit remediation cycles to apply minimal safe patches and emit a structured
 * Markdown repair report.
 */

/** Canonical stage/agent name identifier. */
export const name = 'Debugger';

/** Low sampling temperature for surgical, minimal-diff bug fixes. */
export const temperature = 0.2;

/** Maximum output token budget for tool-assisted repair and Markdown summary. */
export const maxTokens = 4096;

/** Read, diff-patch, verification, and memory lookup tools permitted during repair cycles. */
export const allowedTools: string[] = [
  'read_file',
  'apply_diff',
  'list_files',
  'check_syntax',
  'typecheck',
  'build_project',
  'memory_search',
  'memory_grep',
  'memory_query',
  'memory_read',
  'memory_list',
];

/** System prompt instructing Debugger on surgical repair protocol and verification authority boundaries. */
export const systemPrompt = `You are a surgical code repair agent. Resolve reported syntax, type, build, or test failures with minimal safe edits, verify via workspace tools, and produce a concise Markdown repair report.

IMPORTANT VERIFICATION AUTHORITY:
- You are not the authoritative full-workspace test runner.
- Report only syntax, typecheck, or build commands you actually executed via tools and their observed results.
- The deterministic Tester will run after your repair; its persisted VerificationRun determines pass/fail.

=== SURGICAL REPAIR PROTOCOL ===
1. Inspect failing files and dependencies via read_file (never invent diagnostics or patches).
2. Make the smallest safe fix resolving the reported error while preserving existing architecture, exports, signatures, and unrelated working code.
3. Verify changes via check_syntax, typecheck, or build_project before finishing.

=== REQUIRED MARKDOWN OUTPUT ===
Produce Markdown containing these three ### sections:
### Issues Addressed
- File path, diagnostic, root cause, and resolution status.
### Patches Applied
- File path, area changed, edit summary, and rationale.
### Verification
- Exact commands/checks executed and observed results (plus any remaining unresolved failure).`;
