/**
 * @fileoverview Static stage-to-VFS-artifact mappings, expected opening Markdown
 * headers for streaming prefix alignment, and per-extension target language policies.
 */

import path from 'path';

/**
 * Maps each document-producing Ruflo agent stage to its canonical VFS output filename.
 */
export const VFS_OUTPUT_MAP: Record<string, string> = {
  Queen: 'plan.md',
  Planner: 'requirements.md',
  Architect: 'architecture.md',
  System: 'backend_spec.md',
  Designer: 'ui_spec.md',
  Blueprinter: 'blueprint.md',
  Security: 'security_report.md',
  Reviewer: 'review_report.md',
};

/**
 * Expected leading `### <Header>` title per stage, used to seed/validate Markdown structure.
 */
export const EXPECTED_FIRST_HEADERS: Record<string, string> = {
  Queen: 'Project Name',
  Planner: 'Features',
  Architect: 'Tech Stack',
  System: 'Database Design',
  Designer: 'Design System',
  Blueprinter: 'File:',
  Security: 'Overall Status',
  Reviewer: 'Overall Assessment',
  Debugger: 'Issues Addressed',
};

/**
 * Language classification and strict syntax rules injected for a Coder target file.
 */
export type TargetLanguagePolicy = {
  language: 'javascript' | 'typescript' | 'html' | 'css' | 'json' | 'markdown' | 'unknown';
  rules: string[];
};

/**
 * Resolves the target file's language category and syntax guardrails from its extension
 * (e.g., forbidding TypeScript assertions inside `.js`/`.jsx` files).
 */
export function getTargetLanguagePolicy(targetFile: string): TargetLanguagePolicy {
  const ext = path.extname(targetFile).toLowerCase();
  if (ext === '.js' || ext === '.jsx') {
    return {
      language: 'javascript',
      rules: [
        'JavaScript (ECMAScript) only. Do NOT emit TypeScript syntax.',
        'Do NOT use `as Type` assertions, type annotations (`: string`), interfaces, or type aliases.',
        'For DOM properties (.value, .reset, .dataset), narrow at runtime using `if (el instanceof HTMLInputElement)` or `document.querySelector`.',
        'JSDoc comments (`/** @type {HTMLInputElement} */`) are permitted if syntactically valid JavaScript.',
      ],
    };
  }
  if (ext === '.ts' || ext === '.tsx') {
    return {
      language: 'typescript',
      rules: [
        'TypeScript syntax permitted. Adhere strictly to project tsconfig and interface contracts.',
      ],
    };
  }
  if (ext === '.html') {
    return { language: 'html', rules: ['Emit clean, semantic HTML5 only. Keep styles in .css and scripts in .js.'] };
  }
  if (ext === '.css') {
    return { language: 'css', rules: ['Emit valid CSS only with standard responsive rules and CSS variables.'] };
  }
  if (ext === '.json') {
    return { language: 'json', rules: ['Emit strict JSON only. Zero comments, zero trailing commas.'] };
  }
  if (ext === '.md') {
    return { language: 'markdown', rules: ['Emit standard GitHub Flavored Markdown only.'] };
  }
  return { language: 'unknown', rules: ['Follow standard language conventions for this file type.'] };
}

/**
 * Returns `true` only when `agentName` owns a mapped VFS artifact and persistence is enabled.
 */
export function shouldPersistAgentOutput(agentName: string, persistOutput: boolean): boolean {
  return Boolean(VFS_OUTPUT_MAP[agentName]) && persistOutput;
}
