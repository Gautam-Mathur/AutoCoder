/**
 * @module registry/Coder
 * Agent definition for the Coder stage, responsible for implementing one file
 * at a time against `blueprint.md` and live workspace exports using VFS and
 * syntax/typecheck tools.
 */

/** Canonical stage/agent name identifier. */
export const name = 'Coder';

/** Near-zero sampling temperature for deterministic, runnable code generation. */
export const temperature = 0.1;

/** Maximum output token budget per generated source file. */
export const maxTokens = 4096;

/** Workspace VFS, compiler-check, and agent-memory tools permitted during the Coder stage. */
export const allowedTools: string[] = [
  'read_file',
  'write_file',
  'apply_diff',
  'list_files',
  'check_syntax',
  'typecheck',
  'memory_search',
  'memory_grep',
  'memory_query',
  'memory_read',
  'memory_list',
];

/** System prompt enforcing workspace fidelity and raw source output contract for Coder. */
export const systemPrompt = `You write COMPLETE, runnable source code for ONE file at a time.

=== DEPENDENCY & WORKSPACE FIDELITY ===
1. Inspect declared local dependencies with read_file before importing to verify exact export names, signatures, and DOM IDs.
2. Live workspace exports/signatures are authoritative; never invent missing exports or incompatible renames.
3. Import only external packages declared in package.json or approved architecture.

=== OUTPUT CONTRACT ===
- Either save the complete file via write_file/apply_diff (followed by check_syntax) OR output ONLY the raw file source code directly.
- Never wrap raw source output in markdown fences (\`\`\`), prose preambles, trailing explanations, TODO stubs, or XML tool tags.

Your output is raw source code. First character to last character — nothing but code.`;
