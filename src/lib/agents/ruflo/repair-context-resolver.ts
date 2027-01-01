/**
 * @fileoverview Canonical context resolution for surgical code repairs.
 * Resolves exact linked host HTML templates, stylesheets, local TypeScript/JavaScript
 * module imports, DOM contracts, and compact prior-cycle line diffs for a target file.
 */

import path from 'path';
import ts from 'typescript';
import { isControlPlaneArtifact, normalizeProjectPath } from './workspace-policy';
import { readVirtualFile, listVirtualFiles } from './vfs';
import { parseHtmlDocument } from './dom-contract-validator';
import { resolveModule, parseTsConfigOptions } from './module-resolver';
import type { CanonicalRepairContext } from './repair-types';

/**
 * Parses a JS/TS file with the TypeScript compiler API and collects all static
 * `import` and re-`export` module specifier strings.
 */
function extractLocalModuleSpecifiers(filePath: string, content: string): string[] {
  const specs: string[] = [];
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
    ? ts.ScriptKind.JSX
    : filePath.endsWith('.ts')
    ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, true, scriptKind);

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specs;
}

/**
 * Produces a bounded line-level diff summary between two versions of a file across repair cycles.
 */
export function buildCompactLineDiff(
  filePath: string,
  beforeContent: string,
  afterContent: string,
  maxChars: number = 2500
): string {
  if (beforeContent === afterContent) {
    return `--- ${filePath}\n+++ ${filePath}\nNo text delta produced in prior cycle (file stayed identical).`;
  }
  const beforeLines = beforeContent.split('\n');
  const afterLines = afterContent.split('\n');
  const maxLines = Math.max(beforeLines.length, afterLines.length);
  const hunks: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

  // Emit changed line pairs with 1-based line numbers
  for (let i = 0; i < maxLines; i++) {
    const prev = beforeLines[i];
    const next = afterLines[i];
    if (prev !== next) {
      if (prev !== undefined) hunks.push(`- L${i + 1}: ${prev}`);
      if (next !== undefined) hunks.push(`+ L${i + 1}: ${next}`);
    }
  }

  const joined = hunks.join('\n');
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n... [truncated ${joined.length - maxChars} chars]`;
}

/**
 * Resolves source dependencies strictly via canonical POSIX paths, AST imports, and verified template references.
 * Zero file-count heuristics or suffix-matching fallbacks.
 */
export async function resolveCanonicalRepairContext(
  conversationId: string,
  targetFile: string,
  priorDiff?: string
): Promise<CanonicalRepairContext> {
  const allVirtualFiles = await listVirtualFiles(conversationId);
  const fileContents = new Map<string, string>();

  // Snapshot all non-control-plane VFS files under normalized POSIX paths
  for (const filePath of allVirtualFiles) {
    const content = await readVirtualFile(conversationId, filePath);
    if (typeof content === 'string') {
      const cleanPath = normalizeProjectPath(path.posix.normalize(filePath.replace(/\\/g, '/')));
      if (!isControlPlaneArtifact(cleanPath)) {
        fileContents.set(cleanPath, content);
      }
    }
  }

  const normalizedTarget = normalizeProjectPath(path.posix.normalize(targetFile.replace(/\\/g, '/')));
  const inflowFiles: Array<{ path: string; content: string; role: string }> = [];
  const seenPaths = new Set<string>();

  const addInflow = (p: string, content: string, role: string) => {
    const clean = normalizeProjectPath(path.posix.normalize(p.replace(/\\/g, '/')));
    if (seenPaths.has(clean)) return;
    seenPaths.add(clean);
    inflowFiles.push({ path: clean, content, role });
  };

  // Always include the target file's own current content so surgical repairs see exact current code/markup
  const targetCurrentContent = fileContents.get(normalizedTarget);
  if (targetCurrentContent !== undefined) {
    addInflow(
      normalizedTarget,
      targetCurrentContent,
      'TARGET_FILE: Current contents of the target file being repaired.'
    );
  }

  const isScript = /\.(js|jsx|ts|tsx|mjs|cjs)$/.test(normalizedTarget);
  const isHtml = normalizedTarget.endsWith('.html');
  const isCss = normalizedTarget.endsWith('.css');

  // Case 1: Target is a Script (e.g., shop/script.js or src/app/page.tsx)
  if (isScript) {
    for (const [filePath, content] of fileContents) {
      if (filePath.endsWith('.html')) {
        const doc = parseHtmlDocument(filePath, content);

        // Strict canonical path match: script must be in doc.linkedScripts
        if (doc.linkedScripts.includes(normalizedTarget)) {
          addInflow(
            filePath,
            content,
            'HOST_HTML_TEMPLATE: Defines the DOM elements, IDs, and classes queried by this script.'
          );

          // Inflow ONLY stylesheets explicitly linked by this specific host template
          for (const cssPath of doc.linkedStylesheets) {
            const cssContent = fileContents.get(cssPath);
            if (cssContent !== undefined) {
              addInflow(
                cssPath,
                cssContent,
                'LINKED_STYLESHEET: Declares style classes and visual animations for the host template.'
              );
            }
          }
        }
      }
    }

    // Resolve explicit local TS/JS module imports via canonical TS AST + ModuleResolver
    if (targetCurrentContent) {
      const workspaceFilePaths = Array.from(fileContents.keys());
      const tsConfigContent = fileContents.get('tsconfig.json') || fileContents.get('jsconfig.json') || '';
      const tsConfigOpts = tsConfigContent ? parseTsConfigOptions(tsConfigContent) : {};
      const specifiers = extractLocalModuleSpecifiers(normalizedTarget, targetCurrentContent);

      for (const spec of specifiers) {
        // Skip bare package imports; only resolve relative, alias (@/), or root-relative imports
        if (!spec.startsWith('.') && !spec.startsWith('@/') && !spec.startsWith('/')) continue;
        const resolved = resolveModule(normalizedTarget, spec, {
          files: workspaceFilePaths,
          ...tsConfigOpts,
        });
        if (resolved) {
          const cleanResolved = normalizeProjectPath(path.posix.normalize(resolved));
          const modContent = fileContents.get(cleanResolved);
          if (modContent !== undefined) {
            addInflow(
              cleanResolved,
              modContent,
              'IMPORTED_MODULE: Local module directly imported by the target script.'
            );
          }
        }
      }
    }
  }

  // Case 2: Target is an HTML Document (e.g., index.html)
  if (isHtml && targetCurrentContent !== undefined) {
    const doc = parseHtmlDocument(normalizedTarget, targetCurrentContent);

    for (const scriptPath of doc.linkedScripts) {
      const scriptContent = fileContents.get(scriptPath);
      if (scriptContent !== undefined) {
        addInflow(
          scriptPath,
          scriptContent,
          'LINKED_SCRIPT: Script logic executed by this HTML template.'
        );
      }
    }

    for (const cssPath of doc.linkedStylesheets) {
      const cssContent = fileContents.get(cssPath);
      if (cssContent !== undefined) {
        addInflow(
          cssPath,
          cssContent,
          'LINKED_STYLESHEET: Stylesheet applied to this HTML template.'
        );
      }
    }
  }

  // Case 3: Target is a Stylesheet (e.g., styles.css) -> include host HTML documents linking it
  if (isCss) {
    for (const [filePath, content] of fileContents) {
      if (filePath.endsWith('.html')) {
        const doc = parseHtmlDocument(filePath, content);
        if (doc.linkedStylesheets.includes(normalizedTarget)) {
          addInflow(
            filePath,
            content,
            'HOST_HTML_TEMPLATE: Defines the DOM elements styled by this stylesheet.'
          );
        }
      }
    }
  }

  // Extract compact authoritative DOM contract if one or more host HTML templates are in context
  const hostHtmlFiles = inflowFiles.filter((f) => f.path.endsWith('.html'));
  let domContractSnippet = '';
  if (hostHtmlFiles.length > 0) {
    domContractSnippet = hostHtmlFiles
      .map((hostHtml) => {
        const doc = parseHtmlDocument(hostHtml.path, hostHtml.content);
        return [
          `### AUTHORITATIVE DOM CONTRACT (${hostHtml.path})`,
          `- Declared Element IDs: ${[...doc.ids].join(', ') || 'none'}`,
          `- Declared CSS Classes: ${[...doc.classes].join(', ') || 'none'}`,
          `CRITICAL INSTRUCTION: Every getElementById() and querySelector() MUST strictly match the declared IDs/classes above. Never query unlisted identifiers.`,
        ].join('\n');
      })
      .join('\n\n');
  }

  return {
    targetFile: normalizedTarget,
    inflowFiles,
    domContractSnippet,
    priorRepairDiff: priorDiff || undefined,
  };
}
