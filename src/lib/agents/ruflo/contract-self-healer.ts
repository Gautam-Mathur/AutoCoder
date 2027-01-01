/**
 * @fileoverview Self-healing contract failure memory, deterministic document repair,
 * and cross-stage recovery loop for Ruflo stage executions.
 *
 * Persists failure history across retries and resumed runs (`ContractFailureMemory`),
 * applies safe zero-LLM repairs to markdown specification artifacts (`attemptDeterministicDocumentRepair`),
 * and wraps stage execution in `executeWithSelfHealingThrowLoop` to recover from
 * recoverable contract and cross-stage blueprint/architecture mismatches.
 */
import crypto from 'crypto';
import { findFailedStageExecutionErrors } from './pipeline-state-repo';
import { StageName } from './contracts/registry';
import { parseArchitecture } from './architecture-parser';
import { normalizeProjectPath } from './workspace-policy';

/**
 * Single failure event captured during stage validation or execution.
 */
export interface FailureRecord {
  attempt: number;
  source: 'PRIOR_EXECUTION' | 'CANDIDATE' | 'THROWN';
  errors: string[];
  candidatePreview?: string;
}

/**
 * Outcome returned by `attemptDeterministicDocumentRepair` summarizing any fixes applied.
 */
export interface DeterministicRepairResult {
  repaired: boolean;
  content: string;
  appliedFixes: string[];
}

/**
 * Tracks all contract failures across retries, resumed runs, and thrown stage errors
 * so subsequent attempts remember every prior failure and never repeat them.
 */
export class ContractFailureMemory {
  private readonly records: FailureRecord[] = [];
  private readonly uniqueErrors = new Set<string>();

  /**
   * Appends a new failure record and merges its deduplicated error messages into memory.
   */
  recordFailure(
    attempt: number,
    source: FailureRecord['source'],
    errors: string[],
    candidateContent?: string
  ): void {
    const cleaned = errors.map((e) => e.trim()).filter(Boolean);
    if (cleaned.length === 0) return;

    for (const err of cleaned) {
      this.uniqueErrors.add(err);
    }

    // Truncate oversized drafts to 12,000 chars so retry feedback stays within prompt budgets.
    const preview =
      candidateContent && candidateContent.trim().length > 0
        ? candidateContent.length > 12000
          ? `${candidateContent.slice(0, 12000)}\n... [truncated ${candidateContent.length - 12000} chars]`
          : candidateContent
        : undefined;

    this.records.push({
      attempt,
      source,
      errors: cleaned,
      candidatePreview: preview,
    });
  }

  /**
   * Returns all distinct validation error messages accumulated across recorded attempts.
   */
  getAllUniqueErrors(): string[] {
    return Array.from(this.uniqueErrors);
  }

  /**
   * Returns `true` if at least one contract failure has been recorded.
   */
  hasFailures(): boolean {
    return this.uniqueErrors.size > 0;
  }

  /**
   * Returns the most recent non-empty candidate draft preview stored in memory, if any.
   */
  getLatestCandidatePreview(): string | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) {
      if (this.records[i].candidatePreview) {
        return this.records[i].candidatePreview;
      }
    }
    return undefined;
  }

  /**
   * Builds structured retry feedback containing:
   * 1. All accumulated contract errors from prior attempts (anti-repeat memory).
   * 2. The latest failed candidate draft so the agent can surgically fix the document.
   * 3. Stage-specific correction directives.
   */
  buildRetryFeedback(stageName: string, latestErrors: string[]): string {
    const allErrors = this.getAllUniqueErrors();
    const priorOnly = allErrors.filter((e) => !latestErrors.includes(e));

    const parts: string[] = [];
    parts.push(`[CRITICAL CORRECTION REQUIRED FROM PREVIOUS FAILED VALIDATION ATTEMPT]:`);
    parts.push(`Your previous response failed contract validation with the following errors:`);
    parts.push(latestErrors.map((e) => `- ${e}`).join('\n'));

    if (priorOnly.length > 0) {
      parts.push('');
      parts.push(`[ACCUMULATED FAILURE MEMORY — DO NOT REPEAT THESE EARLIER CONTRACT VIOLATIONS]:`);
      parts.push(priorOnly.map((e) => `- ${e}`).join('\n'));
    }

    parts.push('');
    parts.push(
      `You MUST fix all of the above errors while strictly preserving all required sections and formatting. Do NOT re-introduce any previously fixed error.`
    );

    if (
      stageName === 'Blueprinter' &&
      latestErrors.some(
        (e) => e.includes('ARCHITECTURE_REVISION_REQUIRED') || e.includes('UNAUTHORIZED_BLUEPRINT_FILE')
      )
    ) {
      parts.push(
        `IMPORTANT: Do NOT invent or reference files absent from approved architecture.md. Map every ### File: section and Dependencies entry strictly to the approved architecture project files.`
      );
    }

    if (
      stageName === 'Architect' &&
      latestErrors.some((e) => e.includes('is not claimed by any module'))
    ) {
      parts.push(
        `IMPORTANT: Every implementation/framework/stylesheet file in Project Folder Structure (including src/styles/globals.css, src/app/globals.css, layout.tsx, page.tsx, route.ts) MUST appear in exactly ONE module's "Owned Files" list.`
      );
    }

    const latestDraft = this.getLatestCandidatePreview();
    if (latestDraft && stageName !== 'Coder') {
      parts.push('');
      parts.push(`[PREVIOUS GENERATED DOCUMENT TO REPAIR]:`);
      parts.push(latestDraft);
    }

    return parts.join('\n');
  }
}

/**
 * Loads prior failed StageExecution errors from the database for this pipelineRunId & stageName
 * so resumed runs remember why the stage previously failed.
 */
export async function loadPriorStageFailures(
  pipelineRunId: string,
  stageName: StageName
): Promise<string[]> {
  try {
    const failedExecs = await findFailedStageExecutionErrors(pipelineRunId, stageName);

    const errors: string[] = [];
    for (const row of failedExecs) {
      if (!row.validationErrors) continue;
      for (const part of row.validationErrors.split('; ')) {
        const trimmed = part.trim();
        if (trimmed && !errors.includes(trimmed)) {
          errors.push(trimmed);
        }
      }
    }
    return errors;
  } catch {
    return [];
  }
}

/**
 * First canonical `###` heading expected per specification stage, used to trim
 * conversational LLM preambles safely.
 */
const EXPECTED_FIRST_HEADING: Partial<Record<string, RegExp>> = {
  Queen: /^###\s+Project Name\b/im,
  Planner: /^###\s+Features\b/im,
  Architect: /^###\s+Tech Stack\b/im,
  System: /^###\s+(?:Database Schema|No Backend Required|API Endpoints)\b/im,
  Designer: /^###\s+(?:Design System|Layout|Page Layouts|Pages|Component Hierarchy)\b/im,
  Blueprinter: /^###\s+File:/im,
};

/**
 * Strips an outer wrapping markdown fence and any non-section conversational preamble
 * preceding the first canonical heading for `stageName`.
 */
function stripOuterFenceAndPreamble(stageName: string, content: string): { content: string; fixes: string[] } {
  let out = content.trim();
  const fixes: string[] = [];

  // 1. Strip outer markdown code fence wrapping the entire document
  const fenceMatch = out.match(/^```(?:markdown|md|json)?\s*\n([\s\S]*?)\n```\s*$/i);
  if (fenceMatch) {
    out = fenceMatch[1].trim();
    fixes.push('Stripped outer markdown code fence');
  }

  // 2. Strip conversational preamble before the first expected ### heading
  const headingRegex = EXPECTED_FIRST_HEADING[stageName];
  if (headingRegex) {
    const match = headingRegex.exec(out);
    if (match && match.index > 0) {
      const preamble = out.slice(0, match.index).trim();
      if (preamble.length > 0 && !preamble.startsWith('###')) {
        out = out.slice(match.index).trim();
        fixes.push(`Stripped conversational preamble before first ${stageName} heading`);
      }
    }
  }

  return { content: out, fixes };
}

/**
 * Heuristically selects a unique best-matching owning module for an unclaimed or
 * contested `filePath`, returning `null` on ties so ambiguous ownership is never guessed.
 */
function chooseOwningModuleForFile(
  filePath: string,
  modules: Array<{ name: string; ownedFiles: string[] }>
): string | null {
  if (modules.length === 0) return null;
  const lower = normalizeProjectPath(filePath).toLowerCase();
  const baseName = lower.split('/').pop() || '';

  const scoreModule = (mod: { name: string; ownedFiles: string[] }): number => {
    const nameLower = mod.name.toLowerCase();
    let score = 0;

    const isBackendPath =
      lower.includes('/api/') ||
      /(^|\/)route\.(ts|js)$/.test(lower) ||
      lower.startsWith('server/') ||
      /^server\.(ts|js|mjs|cjs)$/.test(baseName) ||
      lower.startsWith('routes/') ||
      lower.includes('/routes/') ||
      lower.startsWith('controllers/') ||
      lower.includes('/controllers/') ||
      lower.startsWith('models/') ||
      lower.includes('/models/');

    const isDataPath =
      lower.includes('/lib/') ||
      lower.includes('/db/') ||
      lower.includes('prisma') ||
      lower.includes('/utils/') ||
      /^db\.(ts|js)$/.test(baseName);

    const isFrontendPath =
      lower.endsWith('.css') ||
      lower.endsWith('.scss') ||
      lower.endsWith('.html') ||
      lower.includes('/app/') ||
      lower.includes('/pages/') ||
      lower.includes('/components/') ||
      lower.includes('/styles/') ||
      /^(index\.html|styles?\.css|script\.js|app\.(tsx|jsx|ts|js))$/.test(baseName);

    if (isBackendPath) {
      if (/api|backend|server|auth|route|controller|model/.test(nameLower)) score += 10;
      if (mod.ownedFiles.some((f) => /\/api\/|^server\/|^routes\/|^models\//.test(f.toLowerCase()))) score += 5;
    } else if (isDataPath) {
      if (/data|db|database|access|util|core|lib|auth/.test(nameLower)) score += 10;
      if (mod.ownedFiles.some((f) => f.toLowerCase().includes('/lib/'))) score += 5;
    } else if (isFrontendPath) {
      if (/frontend|ui|app|shell|view|web|client|style/.test(nameLower)) score += 10;
      if (mod.ownedFiles.some((f) => /\.(tsx|jsx|css|html)$/.test(f.toLowerCase()))) score += 5;
    }

    return score;
  };

  let bestScore = -1;
  let bestName: string | null = null;
  let tieCount = 0;

  for (const mod of modules) {
    const s = scoreModule(mod);
    if (s > bestScore) {
      bestScore = s;
      bestName = mod.name;
      tieCount = 1;
    } else if (s === bestScore) {
      tieCount++;
    }
  }

  return bestScore > 0 && tieCount === 1 ? bestName : null;
}

/**
 * Applies deterministic repairs to `architecture.md` (path normalization, key deduplication,
 * unsupported module field removal, Project Files sync, exclusive ownership resolution,
 * unclaimed file assignment, and self/file-path dependency cleanup).
 */
function repairArchitectureDocument(content: string, errors: string[]): { content: string; fixes: string[] } {
  const fixes: string[] = [];
  let updated = content;

  // Normalize ./ prefixes in Project Files and Owned Files
  const normalizedArrows = updated.replace(
    /^(\s*-\s*(?:Owned Files\s*:\s*)?)\.\/([A-Za-z0-9_.\-\/[\]]+)/gm,
    '$1$2'
  );
  if (normalizedArrows !== updated) {
    updated = normalizedArrows;
    fixes.push('Normalized leading "./" paths in architecture.md');
  }

  // 0a. Deduplicate repeated bullet keys in ### Tech Stack and ### Conventions
  const deduplicateSectionKeyBullets = (doc: string, sectionHeading: string): string => {
    const secRegex = new RegExp(`(^|\\n)(###\\s*${sectionHeading}\\b[^\\n]*\\n)([\\s\\S]*?)(?=\\n###\\s+[A-Za-z]|$)`, 'i');
    const match = secRegex.exec(doc);
    if (!match) return doc;
    const rawLines = match[3].split('\n');
    const keyIndexMap = new Map<string, number>();
    const keptLines: string[] = [];
    let removedCount = 0;

    for (const line of rawLines) {
      const keyMatch = line.trim().match(/^[-*]\s*(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _/-]{1,40})(?:\*\*|__)?\s*:\s*(.*)$/);
      if (keyMatch) {
        const keyNorm = keyMatch[1].trim().toLowerCase();
        const valTrim = keyMatch[2].trim();
        if (keyIndexMap.has(keyNorm)) {
          const prevIdx = keyIndexMap.get(keyNorm)!;
          if (!/^none$/i.test(valTrim)) {
            keptLines[prevIdx] = line;
          }
          removedCount++;
          continue;
        }
        keyIndexMap.set(keyNorm, keptLines.length);
      }
      keptLines.push(line);
    }
    if (removedCount === 0) return doc;
    fixes.push(`Deduplicated ${removedCount} repeated bullet(s) in ### ${sectionHeading}`);
    const startIdx = match.index + match[1].length;
    const endIdx = match.index + match[0].length;
    return `${doc.slice(0, startIdx)}${match[2]}${keptLines.join('\n').trimEnd()}\n\n${doc.slice(endIdx).replace(/^\n+/, '')}`;
  };

  updated = deduplicateSectionKeyBullets(updated, 'Tech Stack');
  updated = deduplicateSectionKeyBullets(updated, 'Conventions');

  // 0b. Strip unknown module bullet fields inside ### Modules when reported by parser
  if (errors.some((e) => /Unknown module field/i.test(e))) {
    const modSecMatch = /(^|\n)(###\s*Modules\b[^\n]*\n)([\s\S]*?)(?=\n###\s+[A-Za-z]|$)/i.exec(updated);
    if (modSecMatch) {
      const allowedModuleKeys = new Set([
        'responsibility',
        'purpose',
        'owned file',
        'owned files',
        'module type',
        'logical module',
        'input',
        'inputs',
        'output',
        'outputs',
        'responsible agent',
        'owner agent',
        'depends on',
        'supports feature',
        'supports features',
      ]);
      const bodyLines = modSecMatch[3].split('\n');
      const filteredLines: string[] = [];
      const strippedKeys: string[] = [];
      for (const line of bodyLines) {
        const keyMatch = line.trim().match(/^[-*]\s*(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{1,40})(?:\*\*|__)?\s*:/);
        if (keyMatch && !allowedModuleKeys.has(keyMatch[1].trim().toLowerCase())) {
          strippedKeys.push(keyMatch[1].trim());
          continue;
        }
        filteredLines.push(line);
      }
      if (strippedKeys.length > 0) {
        const startIdx = modSecMatch.index + modSecMatch[1].length;
        const endIdx = modSecMatch.index + modSecMatch[0].length;
        updated = `${updated.slice(0, startIdx)}${modSecMatch[2]}${filteredLines.join('\n').trimEnd()}\n\n${updated.slice(endIdx).replace(/^\n+/, '')}`;
        fixes.push(`Removed unsupported module field(s): ${Array.from(new Set(strippedKeys)).join(', ')}`);
      }
    }
  }

  // 0. Sync ### Project Files inventory when tree and Project Files diverged
  const hasProjectFilesMismatch = errors.some((e) => /Project Files inventory/i.test(e));
  if (hasProjectFilesMismatch) {
    const preSyncParsed = parseArchitecture(updated);
    const treeFiles = preSyncParsed.treeFiles;
    const filesHeaderMatch = /(^|\n)(###\s*Project Files\b[^\n]*\n)([\s\S]*?)(?=\n###\s+[A-Za-z]|$)/i.exec(updated);
    if (filesHeaderMatch && treeFiles.length > 0) {
      const uniqueTreeFiles: string[] = [];
      const seenLower = new Set<string>();
      for (const f of treeFiles) {
        const clean = normalizeProjectPath(f);
        if (!clean || seenLower.has(clean.toLowerCase())) continue;
        seenLower.add(clean.toLowerCase());
        uniqueTreeFiles.push(clean);
      }
      if (uniqueTreeFiles.length > 0) {
        const prefixBoundary = filesHeaderMatch[1];
        const headingLine = filesHeaderMatch[2];
        const replacementBody = `${uniqueTreeFiles.map((f) => `- ${f}`).join('\n')}\n\n`;
        const startIdx = filesHeaderMatch.index + prefixBoundary.length;
        const endIdx = filesHeaderMatch.index + filesHeaderMatch[0].length;
        const rebuilt = `${updated.slice(0, startIdx)}${headingLine}${replacementBody}${updated.slice(endIdx).replace(/^\n+/, '')}`;
        if (rebuilt !== updated) {
          updated = rebuilt;
          fixes.push(`Synced Project Files inventory (${uniqueTreeFiles.length} entries) with Project Folder Structure`);
        }
      }
    }
  }

  const parsed = parseArchitecture(updated);
  if (parsed.sections.modules.length === 0) {
    return { content: updated, fixes };
  }

  // Locate ### Modules section
  const modulesHeaderMatch = /###\s*Modules\b/i.exec(updated);
  if (!modulesHeaderMatch) {
    return { content: updated, fixes };
  }

  const beforeModules = updated.slice(0, modulesHeaderMatch.index);
  const fromModules = updated.slice(modulesHeaderMatch.index);
  const nextSectionMatch = /\n###\s+[A-Za-z]/.exec(fromModules.slice(modulesHeaderMatch[0].length));
  const modulesEndOffset = nextSectionMatch
    ? modulesHeaderMatch[0].length + nextSectionMatch.index
    : fromModules.length;

  let modulesBlock = fromModules.slice(0, modulesEndOffset);
  const afterModules = fromModules.slice(modulesEndOffset);

  // 1. Fix duplicate file ownership by transferring exclusive ownership to the legitimate domain module.
  // Priority 3 Guard: NEVER delete all files from a module leaving it empty, and NEVER emit placeholder "None".
  const duplicateFiles = new Set<string>();
  for (const err of errors) {
    const dupMatch = err.match(/File "([^"]+)" is claimed by modules/i);
    if (dupMatch) {
      duplicateFiles.add(normalizeProjectPath(dupMatch[1]).toLowerCase());
    }
  }

  // Gather unclaimed files early so we know if an emptied claimant can legitimately adopt unclaimed files
  const pendingUnclaimedLower = new Set<string>();
  for (const err of errors) {
    const unMatch = err.match(/File "([^"]+)" from Project Folder Structure is not claimed by any module/i);
    if (unMatch) {
      pendingUnclaimedLower.add(normalizeProjectPath(unMatch[1]).toLowerCase());
    }
  }

  if (duplicateFiles.size > 0) {
    const preferredOwner = new Map<string, string>();
    const preferredOwnerDisplay = new Map<string, string>();
    for (const dupLower of duplicateFiles) {
      const claimants = parsed.sections.modules.filter((m) =>
        m.ownedFiles.some((f) => normalizeProjectPath(f).toLowerCase() === dupLower)
      );
      const chosen = chooseOwningModuleForFile(dupLower, claimants.length > 0 ? claimants : parsed.sections.modules);
      if (chosen) {
        preferredOwner.set(dupLower, chosen.toLowerCase());
        preferredOwnerDisplay.set(dupLower, chosen);
      }
    }

    const modHeaderRegex = /(?:^|\n)\*\*([^*\n]+)\*\*[^\n]*/g;
    const matches = Array.from(modulesBlock.matchAll(modHeaderRegex));
    if (matches.length > 0) {
      let rebuilt = modulesBlock.slice(0, matches[0].index);
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index!;
        const end = i + 1 < matches.length ? matches[i + 1].index! : modulesBlock.length;
        let chunk = modulesBlock.slice(start, end);
        const rawModName = matches[i][1].replace(/[:\-–]+$/, '').trim();
        const modNameLower = rawModName.toLowerCase();

        chunk = chunk.replace(
          /^(\s*-\s*\*{0,2}Owned Files\*{0,2}\s*:\s*)(.+)$/im,
          (fullMatch, prefix: string, filesStr: string) => {
            const items = filesStr
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const filtered: string[] = [];
            const transferredOut: Array<{ item: string; to: string }> = [];

            for (const item of items) {
              const normLower = normalizeProjectPath(item).toLowerCase();
              if (duplicateFiles.has(normLower)) {
                const winner = preferredOwner.get(normLower);
                if (!winner || winner === modNameLower) {
                  filtered.push(item);
                } else {
                  transferredOut.push({ item, to: preferredOwnerDisplay.get(normLower) || winner });
                }
              } else {
                filtered.push(item);
              }
            }

            // Priority 3: Do NOT delete sole ownership to silence a parser or insert placeholder "None"
            if (filtered.length === 0) {
              const couldAdoptUnclaimed = Array.from(pendingUnclaimedLower).some(
                (uf) => chooseOwningModuleForFile(uf, parsed.sections.modules)?.toLowerCase() === modNameLower
              );
              if (!couldAdoptUnclaimed) {
                return fullMatch;
              }
              // Even when adopting later, do not emit "None"; preserve first item until transfer/claim completes cleanly
              return fullMatch;
            }

            for (const tr of transferredOut) {
              fixes.push(
                `Transferred exclusive ownership of "${tr.item}" to "${tr.to}" (removed duplicate claim from "${rawModName}")`
              );
            }
            return `${prefix}${filtered.join(', ')}`;
          }
        );

        rebuilt += chunk;
      }
      modulesBlock = rebuilt;
    }
  }

  // 2. Fix unclaimed files: assign each unclaimed file to best-matching existing module
  const unclaimedFiles: string[] = [];
  for (const err of errors) {
    const unMatch = err.match(/File "([^"]+)" from Project Folder Structure is not claimed by any module/i);
    if (unMatch) {
      const norm = normalizeProjectPath(unMatch[1]);
      if (!unclaimedFiles.some((f) => f.toLowerCase() === norm.toLowerCase())) {
        unclaimedFiles.push(norm);
      }
    }
  }
  if (hasProjectFilesMismatch) {
    for (const fp of parsed.filePolicies) {
      if (!fp.requiresModuleOwnership) continue;
      const owners = parsed.ownership.get(fp.path.toLowerCase()) || [];
      if (owners.length === 0 && !unclaimedFiles.some((f) => f.toLowerCase() === fp.path.toLowerCase())) {
        unclaimedFiles.push(fp.path);
      }
    }
  }

  if (unclaimedFiles.length > 0) {
    const reparsed = parseArchitecture(beforeModules + modulesBlock + afterModules);
    const additionsByModule = new Map<string, string[]>();

    for (const uf of unclaimedFiles) {
      const targetMod = chooseOwningModuleForFile(uf, reparsed.sections.modules);
      if (targetMod) {
        const list = additionsByModule.get(targetMod) || [];
        list.push(uf);
        additionsByModule.set(targetMod, list);
      }
    }

    if (additionsByModule.size > 0) {
      // Split modulesBlock by **Module Name** headers
      const modHeaderRegex = /(?:^|\n)\*\*([^*\n]+)\*\*[^\n]*/g;
      const matches = Array.from(modulesBlock.matchAll(modHeaderRegex));
      if (matches.length > 0) {
        let rebuilt = modulesBlock.slice(0, matches[0].index);
        for (let i = 0; i < matches.length; i++) {
          const start = matches[i].index!;
          const end = i + 1 < matches.length ? matches[i + 1].index! : modulesBlock.length;
          let chunk = modulesBlock.slice(start, end);
          const rawModName = matches[i][1].replace(/[:\-–]+$/, '').trim();
          const toAdd = additionsByModule.get(rawModName);

          if (toAdd && toAdd.length > 0) {
            const ownedRegex = /^(\s*-\s*\*{0,2}Owned Files\*{0,2}\s*:\s*)(.*)$/im;
            if (ownedRegex.test(chunk)) {
              chunk = chunk.replace(ownedRegex, (_m, prefix: string, existing: string) => {
                const trimmedExisting = existing.trim();
                const currentList =
                  !trimmedExisting || /^none$/i.test(trimmedExisting)
                    ? []
                    : trimmedExisting.split(',').map((s) => s.trim()).filter(Boolean);
                for (const file of toAdd) {
                  if (!currentList.some((c) => c.toLowerCase() === file.toLowerCase())) {
                    currentList.push(file);
                    fixes.push(`Assigned unclaimed file "${file}" to module "${rawModName}"`);
                  }
                }
                return `${prefix}${currentList.join(', ')}`;
              });
            }
          }
          rebuilt += chunk;
        }
        modulesBlock = rebuilt;
      }
    }
  }

  // 3. Fix self-dependencies & file-path dependencies in Depends On
  const selfDepErrors = errors.filter((e) => /cannot depend on itself/i.test(e));
  const invalidDepErrors = errors.filter((e) => /has invalid dependency/i.test(e));

  if (selfDepErrors.length > 0 || invalidDepErrors.length > 0) {
    const reparsed = parseArchitecture(beforeModules + modulesBlock + afterModules);
    const fileOwnerMap = new Map<string, string>();
    for (const mod of reparsed.sections.modules) {
      for (const f of mod.ownedFiles) {
        fileOwnerMap.set(normalizeProjectPath(f).toLowerCase(), mod.name);
      }
    }

    const modHeaderRegex = /(?:^|\n)\*\*([^*\n]+)\*\*[^\n]*/g;
    const matches = Array.from(modulesBlock.matchAll(modHeaderRegex));
    if (matches.length > 0) {
      let rebuilt = modulesBlock.slice(0, matches[0].index);
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index!;
        const end = i + 1 < matches.length ? matches[i + 1].index! : modulesBlock.length;
        let chunk = modulesBlock.slice(start, end);
        const modName = matches[i][1].replace(/[:\-–]+$/, '').trim();

        chunk = chunk.replace(
          /^(\s*-\s*\*{0,2}Depends On\*{0,2}\s*:\s*)(.*)$/im,
          (_m, prefix: string, depsStr: string) => {
            const trimmed = depsStr.trim();
            if (!trimmed || /^none$/i.test(trimmed)) return `${prefix}${trimmed || 'None'}`;

            const deps = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
            const cleanedDeps: string[] = [];
            for (const dep of deps) {
              if (dep.toLowerCase() === modName.toLowerCase()) {
                fixes.push(`Removed self-dependency from module "${modName}"`);
                continue;
              }
              const normDep = normalizeProjectPath(dep).toLowerCase();
              const ownerMod = fileOwnerMap.get(normDep);
              if (ownerMod) {
                if (ownerMod.toLowerCase() !== modName.toLowerCase() && !cleanedDeps.includes(ownerMod)) {
                  cleanedDeps.push(ownerMod);
                  fixes.push(`Replaced file dependency "${dep}" with owning module "${ownerMod}" in "${modName}"`);
                }
                continue;
              }
              if (!cleanedDeps.includes(dep)) {
                cleanedDeps.push(dep);
              }
            }
            return `${prefix}${cleanedDeps.length > 0 ? cleanedDeps.join(', ') : 'None'}`;
          }
        );

        rebuilt += chunk;
      }
      modulesBlock = rebuilt;
    }
  }

  return {
    content: beforeModules + modulesBlock + afterModules,
    fixes,
  };
}

/**
 * Normalizes `### File:` heading casing and strips leading `./` path prefixes in `blueprint.md`.
 */
function repairBlueprintDocument(content: string): { content: string; fixes: string[] } {
  const fixes: string[] = [];
  let updated = content;

  // Normalize ### File: casing and leading ./
  const normalizedFiles = updated.replace(
    /^###\s*file\s*:\s*\.\/([^\n]+)/gim,
    '### File: $1'
  ).replace(
    /^###\s*file\s*:\s*([^\n]+)/gim,
    '### File: $1'
  );
  if (normalizedFiles !== updated) {
    updated = normalizedFiles;
    fixes.push('Normalized ### File: header casing and leading "./" paths in blueprint.md');
  }

  return { content: updated, fixes };
}

/**
 * Removes contradictory `"No middleware required"` boilerplate from `backend_spec.md`
 * when concrete middleware definitions are also declared in the `### Middleware` section.
 */
function repairSystemDocument(content: string): { content: string; fixes: string[] } {
  const fixes: string[] = [];
  let updated = content;
  const middlewareMatch = updated.match(/(###\s*Middleware[\s\S]*)$/i);
  if (middlewareMatch) {
    const mwSection = middlewareMatch[1];
    const hasDefinedMiddleware =
      /\*\*[A-Za-z0-9_]*Middleware\*\*/i.test(mwSection) ||
      /-\s*(?:Purpose|Applies To):/i.test(mwSection);
    if (hasDefinedMiddleware && /^No middleware required(?:\s+for this project)?\.?\s*$/im.test(mwSection)) {
      const cleanedMw = mwSection
        .replace(/^(?:\r?\n)*No middleware required(?:\s+for this project)?\.?\s*$/gim, '')
        .trimEnd();
      updated = `${updated.slice(0, middlewareMatch.index)}${cleanedMw}\n`;
      fixes.push('Removed contradictory "No middleware required" boilerplate from System Middleware section');
    }
  }
  return { content: updated, fixes };
}

/**
 * Attempts safe, deterministic repairs on a generated contract document before
 * spending another LLM retry. Re-validation must still be performed by the caller.
 */
export function attemptDeterministicDocumentRepair(params: {
  stageName: string;
  candidateContent: string;
  errors: string[];
}): DeterministicRepairResult {
  const { stageName, candidateContent, errors } = params;
  if (!candidateContent || !candidateContent.trim()) {
    return { repaired: false, content: candidateContent, appliedFixes: [] };
  }

  // Never deterministically mutate Security/Reviewer/Tester/Debugger reports or Coder JSON manifests
  if (
    stageName === 'Coder' ||
    stageName === 'Tester' ||
    stageName === 'Debugger' ||
    stageName === 'Security' ||
    stageName === 'Reviewer'
  ) {
    return { repaired: false, content: candidateContent, appliedFixes: [] };
  }

  const allFixes: string[] = [];
  let current = candidateContent;

  const hygiene = stripOuterFenceAndPreamble(stageName, current);
  current = hygiene.content;
  allFixes.push(...hygiene.fixes);

  if (stageName === 'Architect') {
    const archRepair = repairArchitectureDocument(current, errors);
    current = archRepair.content;
    allFixes.push(...archRepair.fixes);
  } else if (stageName === 'Blueprinter') {
    const bpRepair = repairBlueprintDocument(current);
    current = bpRepair.content;
    allFixes.push(...bpRepair.fixes);
  } else if (stageName === 'System') {
    const sysRepair = repairSystemDocument(current);
    current = sysRepair.content;
    allFixes.push(...sysRepair.fixes);
  }

  return {
    repaired: allFixes.length > 0 && current !== candidateContent,
    content: current,
    appliedFixes: allFixes,
  };
}

/**
 * Configuration parameters for `executeWithSelfHealingThrowLoop`.
 */
export interface SelfHealingThrowLoopParams<T> {
  stageName: StageName;
  maxThrowHealRounds?: number;
  allowUpstreamArchitectureRevision?: boolean;
  onEvent: (event: any) => void;
  executeStage: (stage: StageName, customDirective?: string) => Promise<T>;
  onStageRevised?: () => Promise<void>;
}

/**
 * Determines whether a thrown stage error represents a recoverable contract/preflight
 * failure rather than an abort, lease conflict, or Tester/Debugger loop error.
 */
function isHealAbleContractFailure(stageName: StageName, errMessage: string): boolean {
  if (/aborted|lease|cancelled|unauthorized/i.test(errMessage)) {
    // Note: UNAUTHORIZED_BLUEPRINT_FILE is a blueprint contract code, not a lease/auth abort
    if (!errMessage.includes('UNAUTHORIZED_BLUEPRINT_FILE')) {
      return false;
    }
  }
  if (stageName === 'Tester' || stageName === 'Debugger') {
    // Tester/Debugger have their own dedicated repair-coordinator loop
    return false;
  }
  return (
    errMessage.includes(`Stage validation failed for ${stageName}`) ||
    errMessage.includes('Coder preflight failed: invalid Blueprint dependency graph')
  );
}

/**
 * Self-healing throw loop around stage execution:
 * Whenever a stage throws a contract/preflight failure, catches it, remembers
 * all prior thrown failures so they are never repeated, optionally heals upstream
 * architecture/blueprint contracts when cross-stage mismatch is detected, and retries.
 */
export async function executeWithSelfHealingThrowLoop<T>(
  params: SelfHealingThrowLoopParams<T>
): Promise<T> {
  const {
    stageName,
    maxThrowHealRounds = 2,
    allowUpstreamArchitectureRevision = true,
    onEvent,
    executeStage,
    onStageRevised,
  } = params;

  const thrownMemory = new ContractFailureMemory();
  const seenErrorFingerprints = new Set<string>();
  let customDirective: string | undefined;

  for (let round = 0; round <= maxThrowHealRounds; round++) {
    try {
      return await executeStage(stageName, customDirective);
    } catch (err: any) {
      const errMessage = String(err?.message || err || '');

      if (!isHealAbleContractFailure(stageName, errMessage) || round >= maxThrowHealRounds) {
        throw err;
      }

      const fp = crypto.createHash('sha256').update(errMessage.trim()).digest('hex');
      if (seenErrorFingerprints.has(fp)) {
        onEvent({
          type: 'AGENT_LOG',
          agent: stageName,
          message: `🛑 [Self-Heal Throw Loop] Identical contract failure repeated for ${stageName}; halting to prevent loop.`,
        });
        throw err;
      }
      seenErrorFingerprints.add(fp);
      thrownMemory.recordFailure(round + 1, 'THROWN', [errMessage]);

      const allRemembered = thrownMemory.getAllUniqueErrors();

      // Unauthorized blueprint files must be fixed by Blueprinter itself — never silently alter approved Architect output.
      if (
        stageName === 'Blueprinter' &&
        errMessage.includes('UNAUTHORIZED_BLUEPRINT_FILE')
      ) {
        onEvent({
          type: 'AGENT_LOG',
          agent: 'Blueprinter',
          message: `🩹 [Self-Heal Throw Loop] Blueprinter introduced unauthorized files (${round + 1}/${maxThrowHealRounds}). Retrying Blueprinter directly with remembered failure...`,
          data: { errors: allRemembered },
        });

        customDirective =
          `[SELF-HEALING UNAUTHORIZED BLUEPRINT FILE RECOVERY — ROUND ${round + 1}/${maxThrowHealRounds}]:\n` +
          `Your previous blueprint.md declared file(s) outside the approved architecture.md Project Files inventory:\n` +
          `${allRemembered.map((e) => `- ${e}`).join('\n')}\n` +
          `Remove every unauthorized "### File:" section and keep ONLY exact files declared in architecture.md.`;
        continue;
      }

      // Cross-stage self-healing: Blueprinter failed because architecture.md lacks files
      if (
        stageName === 'Blueprinter' &&
        errMessage.includes('ARCHITECTURE_REVISION_REQUIRED')
      ) {
        if (!allowUpstreamArchitectureRevision) {
          throw err;
        }
        onEvent({
          type: 'AGENT_LOG',
          agent: 'Architect',
          message: `🩹 [Self-Heal Throw Loop] Blueprinter contract failed (${round + 1}/${maxThrowHealRounds}). Re-running Architect with remembered failure before retrying Blueprinter...`,
          data: { errors: allRemembered },
        });

        const archDirective =
          `[SELF-HEALING ARCHITECTURE REVISION REQUIRED]:\n` +
          `Downstream Blueprinter contract validation failed with:\n` +
          `${allRemembered.map((e) => `- ${e}`).join('\n')}\n` +
          `Revise architecture.md so every required file is present in Project Folder Structure, Project Files, and claimed by exactly one module in ### Modules. Do NOT repeat the same omission.`;

        await executeStage('Architect', archDirective);
        await onStageRevised?.();

        customDirective =
          `[SELF-HEALING BLUEPRINT RETRY — ROUND ${round + 1}/${maxThrowHealRounds}]:\n` +
          `Architect has been revised. Regenerate blueprint.md remembering these prior failures (DO NOT REPEAT):\n` +
          `${allRemembered.map((e) => `- ${e}`).join('\n')}`;
        continue;
      }

      // Cross-stage self-healing: Coder preflight failed due to invalid Blueprint graph
      if (
        stageName === 'Coder' &&
        errMessage.includes('Coder preflight failed: invalid Blueprint dependency graph')
      ) {
        onEvent({
          type: 'AGENT_LOG',
          agent: 'Blueprinter',
          message: `🩹 [Self-Heal Throw Loop] Coder preflight failed on Blueprint graph (${round + 1}/${maxThrowHealRounds}). Re-running Blueprinter with remembered failure...`,
          data: { errors: allRemembered },
        });

        const bpDirective =
          `[SELF-HEALING BLUEPRINT GRAPH REPAIR]:\n` +
          `Coder preflight rejected blueprint.md with:\n` +
          `${allRemembered.map((e) => `- ${e}`).join('\n')}\n` +
          `Fix the dependency graph in blueprint.md (no cycles, no missing local dependencies, only authorized files). Do NOT repeat these errors.`;

        await executeStage('Blueprinter', bpDirective);
        await onStageRevised?.();

        customDirective =
          `[SELF-HEALING CODER RETRY — ROUND ${round + 1}/${maxThrowHealRounds}]:\n` +
          `Blueprinter has been repaired. Proceed with Coder.`;
        continue;
      }

      // Same-stage self-healing throw retry with full remembered failure history
      onEvent({
        type: 'AGENT_LOG',
        agent: stageName,
        message: `🩹 [Self-Heal Throw Loop] Caught contract failure on ${stageName} (Round ${round + 1}/${maxThrowHealRounds}). Redoing with remembered failure history...`,
        data: { errors: allRemembered },
      });

      customDirective =
        `[SELF-HEALING CONTRACT RECOVERY — ROUND ${round + 1}/${maxThrowHealRounds}]:\n` +
        `This stage previously threw a contract validation failure. You MUST fix every issue below and ensure NONE of these contract violations repeat:\n` +
        `${allRemembered.map((e) => `- ${e}`).join('\n')}`;
    }
  }

  throw new Error(`Self-healing throw loop exhausted for stage ${stageName}`);
}
