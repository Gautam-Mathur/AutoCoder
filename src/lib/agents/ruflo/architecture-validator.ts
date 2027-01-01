/**
 * @file Structural and contract validator for `architecture.md` artifacts.
 * Verifies module ownership uniqueness, orphan/unclaimed files, dependency graph
 * validity and acyclicity, Next.js route/public-asset rules, and upstream spec alignment.
 */
import type { ProjectContract } from './contracts';
import { parseArchitecture, parseArchitectureModulesSection } from './architecture-parser';
import { requiresModuleOwnership } from './architecture-file-policy';
import { isValidNextDynamicSegment } from './api-contract-validator';
import { extractProjectContract } from './spec-contract-extract';
import { validateProjectContract } from './spec-contract-validator';
import { readVirtualFile } from './vfs';

/**
 * Legacy-compatible shape for a parsed module block from `architecture.md`.
 */
export interface ParsedArchitectureModule {
  name: string;
  responsibility: string;
  ownedFiles: string[];
  dependsOn: string[];
  supportsFeatures: string[];
  startLine: number;
  endLine: number;
}

/**
 * Minimal parsed `architecture.md` projection for external callers.
 */
export interface ParsedArchitectureArtifact {
  treeFiles: string[];
  modules: ParsedArchitectureModule[];
  parserErrors: string[];
}

/**
 * Delegates module-section parsing to {@link parseArchitectureModulesSection}.
 *
 * @param architectureContent - Raw markdown text of `architecture.md`.
 * @returns Extracted module list and any parser errors.
 */
export function parseArchitectureModules(
  architectureContent: string
): {
  modules: ParsedArchitectureModule[];
  errors: string[];
} {
  return parseArchitectureModulesSection(architectureContent);
}

/**
 * Checks whether a `Depends On` token looks like a logical module identifier
 * rather than a file path, scoped package, or URL.
 *
 * @param value - Dependency token from a module's `Depends On` field.
 * @returns `true` if valid as an architecture module name.
 */
export function looksLikeArchitectureModuleName(value: string): boolean {
  const clean = value.trim();

  if (!clean) return false;

  if (
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('@') ||
    clean.includes('.') ||
    clean.includes(':')
  ) {
    return false;
  }

  return true;
}

/**
 * Runs a DFS over the module dependency graph to detect and report circular dependencies.
 *
 * @param modules - Map of lowercased module keys to module names and dependency names.
 * @returns Array of human-readable cycle error messages (empty when acyclic).
 */
export function detectModuleDependencyCycles(
  modules: Map<string, { name: string; deps: string[] }>
): string[] {
  const errors: string[] = [];

  // Track active recursion path (`visiting` + `stack`) separately from completed nodes (`visited`)
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (node: string) => {
    if (visiting.has(node)) {
      const cycleStart = stack.indexOf(node);
      const cycle =
        cycleStart >= 0
          ? [...stack.slice(cycleStart), node]
          : [...stack, node];

      errors.push(
        `Architecture Contract Error: Module dependency cycle detected: ${cycle.join(' -> ')}.`
      );

      return;
    }

    if (visited.has(node)) return;

    visiting.add(node);
    stack.push(node);

    const info = modules.get(node);

    if (info) {
      for (const dep of info.deps) {
        const depLower = dep.toLowerCase();

        if (modules.has(depLower)) {
          visit(depLower);
        }
      }
    }

    stack.pop();
    visiting.delete(node);
    visited.add(node);
  };

  for (const key of modules.keys()) {
    visit(key);
  }

  return errors;
}

/**
 * Ensures Next.js projects place static assets under root `public/` rather than `src/public/`.
 *
 * @param treeFiles - File paths extracted from `Project Folder Structure`.
 * @param framework - Target project framework identifier.
 * @returns Array of path violation errors (empty for non-Next.js projects or valid paths).
 */
export function validateNextPublicAssetPath(
  treeFiles: string[],
  framework: ProjectContract['framework']
): string[] {
  if (
    framework !== 'NEXT_APP_ROUTER' &&
    framework !== 'NEXT_PAGES_ROUTER'
  ) {
    return [];
  }

  const errors: string[] = [];

  for (const file of treeFiles) {
    const clean = file.replace(/\\/g, '/');

    if (/^src\/public\//i.test(clean)) {
      errors.push(
        `Next.js Architecture Error: Static public asset "${file}" must be placed under project-root "public/" rather than "src/public/".`
      );
    }
  }

  return errors;
}

/**
 * Validation outcome returned by {@link validateArchitectureArtifact}.
 */
export interface ArchitectureValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validates architecture.md artifact for folder tree alignment, module ownership uniqueness, and route validity.
 */
export function validateArchitectureArtifact(
  architectureContent: string,
  contract?: ProjectContract
): ArchitectureValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Backfill a synthetic ### Project Files section for legacy architecture drafts that only supply the folder tree
  let contentToParse = architectureContent;
  if (contentToParse && !/###\s*Project Files/i.test(contentToParse)) {
    const modulesIdx = contentToParse.search(/###\s*Modules/i);
    if (modulesIdx !== -1) {
      const treeMatch = contentToParse.match(/###\s*Project Folder Structure[\s\S]*?(?=###|$)/i);
      if (treeMatch) {
        const treeLines = treeMatch[0].split('\n').filter((l) => {
          const t = l.trim();
          return t && !t.startsWith('###') && !t.startsWith('Format:') && !t.startsWith('Rules') && !t.startsWith('-');
        });
        const treeFiles: string[] = [];
        const pathStack: { depth: number; path: string }[] = [];
        for (const line of treeLines) {
          const cleanName = line.replace(/^[\s│\|├└─\+\-\\]+/, '').replace(/[*`'"]/g, '').trim();
          if (!cleanName || cleanName.toLowerCase() === 'project-root/' || cleanName === '.') continue;
          const nameStartCol = line.indexOf(cleanName);
          const isDir = cleanName.endsWith('/');
          const nameWithoutSlash = cleanName.replace(/\/$/, '');
          while (pathStack.length > 0 && pathStack[pathStack.length - 1].depth >= nameStartCol) {
            pathStack.pop();
          }
          const parentPath = pathStack.length > 0 ? pathStack[pathStack.length - 1].path : '';
          const fullPath = parentPath ? `${parentPath}/${nameWithoutSlash}` : nameWithoutSlash;
          if (isDir) {
            pathStack.push({ depth: nameStartCol, path: fullPath });
          } else {
            treeFiles.push(fullPath);
          }
        }
        const pfSection = `### Project Files\n${treeFiles.map((f) => `- ${f}`).join('\n')}\n\n`;
        contentToParse = contentToParse.slice(0, modulesIdx) + pfSection + contentToParse.slice(modulesIdx);
      }
    }
  }

  const parsed = parseArchitecture(contentToParse);
  if (parsed.parserErrors.length > 0) {
    errors.push(...parsed.parserErrors);
    return { valid: false, errors, warnings };
  }

  const { treeFiles, ownership, moduleGraph } = parsed;
  const normalizedTreeFileSet = new Set(treeFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));

  const fileToModulesMap = ownership;
  const allModuleOwnedFiles = new Set(ownership.keys());

  // Check A: Duplicate file ownership
  for (const [lowerFile, mods] of fileToModulesMap.entries()) {
    if (mods.length > 1) {
      const origFile = treeFiles.find((f) => f.toLowerCase() === lowerFile) || lowerFile;
      errors.push(
        `Architecture Contract Error: File "${origFile}" is claimed by modules "${mods.join('" and "')}". Each file must have exactly one owning module.`
      );
    }
  }

  // Check B: Orphan module files (claimed by module but missing from tree)
  for (const lowerFile of allModuleOwnedFiles) {
    if (!normalizedTreeFileSet.has(lowerFile)) {
      const mods = fileToModulesMap.get(lowerFile) || [];
      errors.push(
        `Architecture Contract Error: Module "${mods[0]}" claims file "${lowerFile}" which is absent from Project Folder Structure tree.`
      );
    }
  }

  // Check C: Unclaimed tree files using centralized requiresModuleOwnership policy
  for (const treeFile of treeFiles) {
    const lowerFile = treeFile.toLowerCase();
    if (requiresModuleOwnership(treeFile)) {
      if (!allModuleOwnedFiles.has(lowerFile)) {
        errors.push(`Architecture Contract Error: File "${treeFile}" from Project Folder Structure is not claimed by any module.`);
      }
    }
  }

  // Check D: Module Dependency Graph Validation (Rule 1, Rule 2, & Cycle Detection)
  for (const [modLower, modInfo] of moduleGraph.entries()) {
    for (const depName of modInfo.deps) {
      const depLower = depName.toLowerCase();

      if (!looksLikeArchitectureModuleName(depName)) {
        errors.push(
          `Architecture Contract Error: Module "${modInfo.name}" has invalid dependency "${depName}". "Depends On" must contain declared architecture module names only, not files, packages, components, or technologies.`
        );
        continue;
      }

      if (depLower === modLower) {
        errors.push(
          `Architecture Contract Error: Module "${modInfo.name}" cannot depend on itself.`
        );
      } else if (!moduleGraph.has(depLower)) {
        errors.push(
          `Architecture Contract Error: Module "${modInfo.name}" depends on unknown module "${depName}".`
        );
      }
    }
  }

  errors.push(...detectModuleDependencyCycles(moduleGraph));

  // Check E: Next.js Unnamed Dynamic Segment Rule & Backend Entry Validation
  const techStackSection = parsed.sections?.techStack || architectureContent;
  const framework = contract?.framework || (/next\.js|nextjs|app router/i.test(techStackSection) ? 'NEXT_APP_ROUTER' : 'STATIC_HTML');

  errors.push(...validateNextPublicAssetPath(treeFiles, framework));

  for (const treeFile of treeFiles) {
    const segments = treeFile.split('/');
    for (const seg of segments) {
      if (seg.includes('[') || seg.includes(']')) {
        if (!isValidNextDynamicSegment(seg)) {
          errors.push(
            `Next.js Architecture Error: Invalid dynamic route segment "${seg}" in path "${treeFile}". Dynamic segments must be named (e.g., "[id]", "[...slug]", "[[...slug]]").`
          );
        }
      }
    }
  }

  const backendEntryMatch = architectureContent.match(/Backend Entry Point[s]?(?:\*\*)?:\s*([^\n]+)/i)?.[1]?.trim().replace(/[*`'"]/g, '');
  if (backendEntryMatch && !/^none\b/i.test(backendEntryMatch)) {
    const rawEntries = backendEntryMatch.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    for (const entry of rawEntries) {
      if (/^none\b/i.test(entry)) continue;
      if (/\/\[\s*\.\.\.\s*\]\//.test(entry) || /\/\[\s*\.\.\.\s*\]$/.test(entry) || entry.includes('[...]')) {
        errors.push(
          `Next.js Architecture Error: Invalid unnamed dynamic segment in Backend Entry Point "${entry}". Dynamic segments must be named (e.g., "[id]", "[...slug]", "[[...slug]]").`
        );
      } else if (framework === 'NEXT_APP_ROUTER') {
        const cleanEntry = entry.replace(/\\/g, '/').replace(/^\.\//, '');
        const isNextAppRouteHandler = /^(?:src\/)?app\/.+\/route\.(ts|tsx|js|jsx)$/i.test(cleanEntry);
        const isServerEntryFile = /^(?:src\/)?(?:server|api)\/(?:index|server|app)\.(ts|js)$/i.test(cleanEntry);
        if (!isNextAppRouteHandler && !isServerEntryFile) {
          errors.push(
            `Next.js Architecture Error: Backend Entry Point "${entry}" must be a valid Next.js App Router route handler (e.g., "src/app/api/[...slug]/route.ts").`
          );
        }
      }
    }
  }

  // Check F: Integration coverage (e.g. Stripe)
  if (contract?.integrations?.includes('stripe') || /\bStripe\b/i.test(architectureContent)) {
    const hasStripeLocation =
      treeFiles.some((f) => /stripe|payment|checkout/i.test(f)) ||
      Array.from(allModuleOwnedFiles).some((f) => /stripe|payment|checkout/i.test(f));

    if (!hasStripeLocation) {
      warnings.push(
        `Architecture Warning: Integration "stripe" was declared, but no dedicated Stripe/checkout file path (e.g. src/lib/stripe.ts or src/app/api/checkout/route.ts) was found in folder structure.`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Validates Architect candidate output against project specifications and architecture contracts.
 */
export async function validateArchitectOutput(
  conversationId: string,
  content: string
): Promise<{
  valid: boolean;
  contract?: ProjectContract;
  errors: string[];
  warnings: string[];
}> {
  const specContents: Record<string, string> = {
    'architecture.md': content,
  };

  const planContent = await readVirtualFile(conversationId, 'plan.md');
  if (planContent) specContents['plan.md'] = planContent;

  const reqContent = await readVirtualFile(conversationId, 'requirements.md');
  if (reqContent) specContents['requirements.md'] = reqContent;

  const backendContent = await readVirtualFile(conversationId, 'backend_spec.md');
  if (backendContent) specContents['backend_spec.md'] = backendContent;

  const uiContent = await readVirtualFile(conversationId, 'ui_spec.md');
  if (uiContent) specContents['ui_spec.md'] = uiContent;

  const contract = extractProjectContract(specContents);
  const specVal = validateProjectContract(contract);
  const archVal = validateArchitectureArtifact(content, contract);

  const errors = Array.from(new Set([...specVal.errors, ...archVal.errors]));
  const warnings = Array.from(new Set([...specVal.warnings, ...archVal.warnings]));

  return {
    valid: errors.length === 0,
    contract,
    errors,
    warnings,
  };
}
