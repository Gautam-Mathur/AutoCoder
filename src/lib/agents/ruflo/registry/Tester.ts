/**
 * @module registry/Tester
 * Agent definition stub for the deterministic Tester stage. The orchestrator
 * delegates Tester directly to `verifyAndRepairWorkspace` rather than invoking an LLM.
 */

/** Canonical stage/agent name identifier. */
export const name = 'Tester';

/** Zero temperature placeholder for type compatibility with registry agent exports. */
export const temperature = 0.0;

/** Minimal token budget placeholder for type compatibility. */
export const maxTokens = 512;

/** Empty tool allowlist; Tester runs deterministically outside LLM tool loops. */
export const allowedTools: string[] = [];

// Tester is fully deterministic — the orchestrator runs runLinter() directly.
// This prompt is never sent to the LLM. It exists only for type compatibility.
/** Placeholder system prompt retained solely for registry module interface compatibility. */
export const systemPrompt = `Tester stage. This prompt is unused. The orchestrator runs the deterministic linter directly.`;
