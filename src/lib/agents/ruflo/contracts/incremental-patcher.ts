/**
 * @fileoverview Node-side incremental document patching facade using SHA-256 hashes.
 *
 * Wraps `incremental-patcher-core` with cryptographic SHA-256 snapshots and adds
 * section-locking revision packet formatting, multi-finding batch planning, and
 * post-patch missed-directive verification.
 */
import crypto from 'crypto';
import {
  applyIncrementalDocumentPatchCore,
  createDocumentSnapshotCore,
  hasIncrementalPatchTags,
  parsePatchResponseCore,
  renderLiveIncrementalPreview,
  type ApplyPatchResult,
  type DocumentPatchOperation,
  type DocumentSnapshot,
  type IncrementalPatchRequest,
  type PatchConflict,
  type PatchConflictCode,
  type PatchOperationType,
  type SnapshotSection,
} from './incremental-patcher-core';

export {
  hasIncrementalPatchTags,
  renderLiveIncrementalPreview,
  type ApplyPatchResult,
  type DocumentPatchOperation,
  type DocumentSnapshot,
  type IncrementalPatchRequest,
  type PatchConflict,
  type PatchConflictCode,
  type PatchOperationType,
  type SnapshotSection,
};

/**
 * Computes a SHA-256 hex digest for snapshot section and document hashing.
 */
function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Normalizes a markdown heading string for case-insensitive section matching.
 */
function normalizeHeadingKey(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Splits a markdown artifact into an immutable SHA-256 content-hashed section snapshot.
 */
export function createDocumentSnapshot(content: string): DocumentSnapshot {
  return createDocumentSnapshotCore(content, sha256);
}

/**
 * Formats an incremental revision prompt packet locking unaffected sections and unlocking targeted ones.
 */
export function formatIncrementalRevisionPacket(params: {
  snapshot: DocumentSnapshot;
  directives: string;
  artifactName: string;
  targetSectionFilter?: string[];
}): { packet: string; unlockedSectionTitles: string[] } {
  const { snapshot, directives, artifactName, targetSectionFilter } = params;
  const dirLower = directives.toLowerCase();
  const explicitFilterSet =
    Array.isArray(targetSectionFilter) && targetSectionFilter.length > 0
      ? new Set(targetSectionFilter.map((t) => normalizeHeadingKey(t)))
      : null;

  const unlocked: SnapshotSection[] = [];
  const locked: SnapshotSection[] = [];
  for (const sec of snapshot.sections) {
    const titleLower = normalizeHeadingKey(sec.headingTitle);
    const idLower = sec.sectionId.toLowerCase();
    const explicitlyMentioned = explicitFilterSet
      ? explicitFilterSet.has(titleLower) || explicitFilterSet.has(idLower)
      : dirLower.includes(titleLower) ||
        dirLower.includes(idLower) ||
        // Keep core mutable sections unlocked if directives mention routes/models/auth/files broadly
        (/\b(?:auth|jwt|middleware|endpoint|api|route)\b/i.test(dirLower) &&
          /\b(?:api|endpoint|auth|middleware|security|route|schema|model)\b/i.test(titleLower)) ||
        (/\b(?:schema|model|table|database|prisma)\b/i.test(dirLower) &&
          /\b(?:database|schema|model|data)\b/i.test(titleLower)) ||
        (/\b(?:file|owned|module|dependency|blueprint)\b/i.test(dirLower) &&
          /\b(?:file|module|blueprint|project files)\b/i.test(titleLower));

    if (explicitlyMentioned) {
      unlocked.push(sec);
    } else {
      locked.push(sec);
    }
  }

  // Always expose at least one section if directives didn't match a heading keyword cleanly
  if (unlocked.length === 0 && snapshot.sections.length > 0) {
    unlocked.push(...snapshot.sections);
    locked.length = 0;
  }

  const lockedBlock =
    locked.length > 0
      ? locked
          .map((s) => `- [${s.sectionId}] ${s.headingLine} [LOCKED sha:${s.sectionHash.slice(0, 10)} — DO NOT REOUTPUT OR MODIFY]`)
          .join('\n')
      : '(none)';

  const unlockedBlock = unlocked
    .map((s) => `[${s.sectionId} | ${s.headingTitle} | sha:${s.sectionHash.slice(0, 10)}]\n${s.fullText}`)
    .join('\n\n');

  const packet = [
    `=== IN-PLACE TARGETED EDIT MODE FOR ${artifactName} (docHash: ${snapshot.documentHash.slice(0, 12)}) ===`,
    `Modify ONLY the exact lines in ${artifactName} needed to resolve the directives below. Leave all unrelated lines and sections untouched.`,
    `Emit ONLY minimal 1–4 line anchor edit hunks. NEVER emit identical no-op SEARCH/REPLACE blocks or re-echo unchanged models, files, or routes:`,
    `<<<<<<< SEARCH\n1–3 exact existing anchor lines copied verbatim from below\n=======\nupdated anchor lines (or anchor + new entry)\n>>>>>>> REPLACE`,
    `To add a new entry in place, match only the 1–2 neighboring anchor lines in SEARCH and keep them alongside the new entry in REPLACE.`,
    `=== LOCKED BASELINE SECTIONS (PRESERVED AUTOMATICALLY — DO NOT EDIT) ===\n${lockedBlock}`,
    `=== TARGET / UNLOCKED SECTIONS (COPY SEARCH ANCHOR LINES VERBATIM) ===\n${unlockedBlock}`,
  ].join('\n\n');

  return {
    packet,
    unlockedSectionTitles: unlocked.map((s) => s.headingTitle),
  };
}

/**
 * Group of revision directives scoped to one or more related markdown sections.
 */
export interface SectionScopedDirectiveBatch {
  sectionTitles: string[];
  directivesText: string;
}

/**
 * Splits multi-finding revision directives into focused per-section batches so agents
 * revising large multi-section artifacts do not exhaust tokens echoing early sections.
 */
export function planSectionScopedDirectives(
  snapshot: DocumentSnapshot,
  directives: string
): SectionScopedDirectiveBatch[] {
  const rawLines = (directives || '').replace(/\r\n/g, '\n').split('\n');
  const directiveItems: string[] = [];
  const preambleLines: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:-|\*|\d+\.)\s+/.test(trimmed) || /^\[FND-/i.test(trimmed)) {
      directiveItems.push(trimmed);
    } else if (directiveItems.length === 0) {
      preambleLines.push(trimmed);
    } else {
      directiveItems[directiveItems.length - 1] += ` ${trimmed}`;
    }
  }

  if (snapshot.sections.length < 2 || directiveItems.length < 4) {
    return [{ sectionTitles: [], directivesText: directives }];
  }

  const sectionBuckets = new Map<string, string[]>();
  const unassigned: string[] = [];

  const matchSectionForItem = (item: string): SnapshotSection | undefined => {
    const lower = item.toLowerCase();
    // 0. Route module ownership / unclaimed-file directives directly to ### Modules before heading-title substring match
    if (
      /\b(?:not claimed by any module|claimed by modules|owned files|exclusive module ownership)\b/i.test(lower)
    ) {
      const modSection = snapshot.sections.find((s) => /^modules$/i.test(normalizeHeadingKey(s.headingTitle)));
      if (modSection) return modSection;
    }

    // 1. Exact bracketed section tag or heading title match
    const exact = snapshot.sections.find((s) => {
      const titleNorm = normalizeHeadingKey(s.headingTitle);
      return lower.includes(`[${titleNorm}]`) || lower.includes(titleNorm);
    });
    if (exact) return exact;

    // 2. Semantic fallback across all standard artifact structures
    if (/\b(?:model|table|schema|column|field|prisma|entity|foreign key)\b/i.test(lower)) {
      return snapshot.sections.find((s) => /\b(?:database|schema|data model)\b/i.test(s.headingTitle));
    }
    if (/\b(?:endpoint|route|api|\/api\/|controller|handler|middleware|jwt)\b/i.test(lower)) {
      return snapshot.sections.find((s) => /\b(?:api|endpoint|route|middleware|service)\b/i.test(s.headingTitle));
    }
    if (/\b(?:seed|fixture|sample data)\b/i.test(lower)) {
      return snapshot.sections.find((s) => /\b(?:seed|fixture)\b/i.test(s.headingTitle));
    }
    if (/\b(?:file|folder|module|import|export|owned files)\b/i.test(lower)) {
      return snapshot.sections.find((s) => /\b(?:file|folder|module|blueprint)\b/i.test(s.headingTitle));
    }
    if (/\b(?:requirement|fr-\d+|req-\d+|acceptance|feature|user story)\b/i.test(lower)) {
      return snapshot.sections.find((s) => /\b(?:functional requirement|feature|acceptance|requirement)\b/i.test(s.headingTitle));
    }
    return undefined;
  };

  for (const item of directiveItems) {
    const matched = matchSectionForItem(item);
    if (matched) {
      const key = matched.headingTitle;
      const list = sectionBuckets.get(key) || [];
      list.push(item);
      sectionBuckets.set(key, list);
    } else {
      unassigned.push(item);
    }
  }

  if (sectionBuckets.size < 2) {
    return [{ sectionTitles: [], directivesText: directives }];
  }

  const header = preambleLines.length > 0 ? `${preambleLines.join('\n')}\n` : '';
  const treeSection = snapshot.sections.find((s) => /^project folder structure$/i.test(normalizeHeadingKey(s.headingTitle)));
  const filesSection = snapshot.sections.find((s) => /^project files$/i.test(normalizeHeadingKey(s.headingTitle)));
  const modulesSection = snapshot.sections.find((s) => /^modules$/i.test(normalizeHeadingKey(s.headingTitle)));
  if (treeSection && filesSection) {
    const treeItems = sectionBuckets.get(treeSection.headingTitle);
    const filesItems = sectionBuckets.get(filesSection.headingTitle);
    const modulesItems = modulesSection ? sectionBuckets.get(modulesSection.headingTitle) : undefined;
    if (treeItems || filesItems) {
      const mergedItems = [...(treeItems || []), ...(filesItems || []), ...(modulesItems || [])];
      const coupledTitles = [
        treeSection.headingTitle,
        filesSection.headingTitle,
        ...(modulesSection ? [modulesSection.headingTitle] : []),
      ];
      const mergedBatches: SectionScopedDirectiveBatch[] = [];
      let emittedCoupled = false;
      for (const [title, items] of sectionBuckets.entries()) {
        if (
          title === treeSection.headingTitle ||
          title === filesSection.headingTitle ||
          (modulesSection && title === modulesSection.headingTitle)
        ) {
          if (!emittedCoupled) {
            emittedCoupled = true;
            mergedBatches.push({
              sectionTitles: coupledTitles,
              directivesText: `${header}${mergedItems.join('\n')}`.trim(),
            });
          }
        } else {
          mergedBatches.push({
            sectionTitles: [title],
            directivesText: `${header}${items.join('\n')}`.trim(),
          });
        }
      }
      if (unassigned.length > 0 && mergedBatches.length > 0) {
        mergedBatches[mergedBatches.length - 1] = {
          ...mergedBatches[mergedBatches.length - 1],
          directivesText: `${mergedBatches[mergedBatches.length - 1].directivesText}\n${unassigned.join('\n')}`.trim(),
        };
      }
      return mergedBatches.slice(0, 4);
    }
  }

  const batches: SectionScopedDirectiveBatch[] = [];
  for (const [title, items] of sectionBuckets.entries()) {
    batches.push({
      sectionTitles: [title],
      directivesText: `${header}${items.join('\n')}`.trim(),
    });
  }
  if (unassigned.length > 0 && batches.length > 0) {
    batches[batches.length - 1] = {
      ...batches[batches.length - 1],
      directivesText: `${batches[batches.length - 1].directivesText}\n${unassigned.join('\n')}`.trim(),
    };
  }
  return batches.slice(0, 4);
}

/**
 * Computes added/modified lines between baseContent and mergedContent and checks
 * whether concrete directive targets (new routes/files, password hashing, roles, validation)
 * actually produced real changes rather than being skipped or echoed unchanged.
 */
export function findMissedDirectiveTargets(params: {
  baseContent: string;
  mergedContent: string;
  directives: string;
}): string[] {
  const { baseContent, mergedContent, directives } = params;
  const normBase = (baseContent || '').replace(/\r\n/g, '\n');
  const normMerged = (mergedContent || '').replace(/\r\n/g, '\n');

  if (normBase === normMerged) {
    return ['Patch made zero net changes to the document.'];
  }

  const baseLines = new Set(normBase.split('\n').map((l) => l.trim()).filter(Boolean));
  const changedLines = normMerged
    .split('\n')
    .filter((l) => l.trim() && !baseLines.has(l.trim()));
  const changedText = changedLines.join('\n');
  const mergedLower = normMerged.toLowerCase();

  const items = (directives || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(?:-|\*|\d+\.|\[FND-)/i.test(l));

  const missed: string[] = [];
  for (const item of items) {
    // 1. New API route or file path explicitly requested in Fix / Missing endpoint
    const routes = item.match(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[a-zA-Z0-9_\-\/\[\]:]+)/gi) || [];
    const barePaths = item.match(/(?:\/api\/[a-zA-Z0-9_\-\/\[\]:]+)/g) || [];
    const candidates = routes.length > 0 ? routes.map((r) => r.split(/\s+/)[1]) : barePaths;
    for (const p of candidates) {
      if (!mergedLower.includes(p.toLowerCase())) {
        missed.push(`Missing requested endpoint/path ${p} (${item.slice(0, 100)})`);
      }
    }

    // 2. Password hashing directive: verify draft/diff no longer leaves bare unhashed password or ambiguous crypto() untouched
    if (
      /\bpassword\b/i.test(item) &&
      /\b(?:hash|bcrypt|argon|plain\s*text)/i.test(item) &&
      !/seed/i.test(item)
    ) {
      const hasUnhashedField = /^\s*-\s*password\s*:\s*String(?:\s*@db\.VarChar\(\d+\))?(?:\s*@default\(crypto\(\)\))?\s*$/im.test(
        normMerged
      );
      const changedMentionsHash = /\b(?:hash|hashed|bcrypt|argon|passwordhash)\b/i.test(changedText);
      if (hasUnhashedField && !changedMentionsHash) {
        missed.push(`User password field still lacks explicit hashing note (${item.slice(0, 100)})`);
      }
    }

    // 3. Role / admin authorization directive
    if (/\b(?:role|admin)\b/i.test(item) && /\b(?:enforc|validat|requir|check|missing|protect|lack|role-based)\b/i.test(item)) {
      if (!/\b(?:role|admin|authorize|rbac|permission)\b/i.test(changedText) && !/admin.*role|role.*admin|role-based/i.test(normMerged)) {
        missed.push(`Missing role/admin enforcement edit (${item.slice(0, 100)})`);
      }
    }

    // 4. Input / existence / schema / Stripe validation & error-handling directive
    if (
      /\b(?:validat|exist(?:ence)?|stock|sanitiz|error\s+handling)\b/i.test(item) &&
      /\b(?:missing|no\s+input|no\s+validat|not\s+validat|does\s+not|lack|implement|add)\b/i.test(item)
    ) {
      if (!/\b(?:validat|exist|stock|sanitiz|schema|verify|check|error\s+handling|400|404)\b/i.test(changedText)) {
        missed.push(`Missing validation edit (${item.slice(0, 100)})`);
      }
    }
  }

  return Array.from(new Set(missed));
}

/**
 * Parses patch output from explicit structured blocks, JSON patch payloads,
 * or (when enabled) plain markdown heading blocks as safe section replacements.
 */
export function parsePatchResponse(params: {
  rawResponse: string;
  snapshot: DocumentSnapshot;
  allowHeadingFallback?: boolean;
}): IncrementalPatchRequest {
  return parsePatchResponseCore(params);
}

/**
 * Applies structured patches transactionally to an in-memory copy of baseContent.
 * Rejects stale hashes, overlapping edits, missing/duplicate targets, and unexpected deletions.
 */
export function applyIncrementalDocumentPatch(params: {
  baseContent: string;
  patch: IncrementalPatchRequest;
  allowRebaseIfUniqueAndUnchanged?: boolean;
  allowStructuralDrops?: boolean;
  allowNoOp?: boolean;
}): ApplyPatchResult {
  return applyIncrementalDocumentPatchCore(params, sha256);
}
