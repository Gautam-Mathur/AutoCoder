/**
 * @fileoverview Browser-safe core engine for incremental markdown document patching.
 *
 * Splits markdown documents into content-hashed section snapshots, parses structured patch
 * responses (`SEARCH`/`REPLACE` hunks, `<<<OP>>>` blocks, JSON payloads, or heading fallbacks),
 * applies edits transactionally with conflict and regression detection, and renders live
 * streaming previews.
 */

/**
 * Immutable snapshot of a single `#`–`###` markdown section with its content hash.
 */
export interface SnapshotSection {
  sectionId: string;
  headingLine: string;
  headingTitle: string;
  level: number;
  body: string;
  fullText: string;
  sectionHash: string;
}

/**
 * Full section-indexed snapshot of a markdown artifact and its root document hash.
 */
export interface DocumentSnapshot {
  documentHash: string;
  preamble: string;
  sections: SnapshotSection[];
  rawContent: string;
}

/**
 * Supported patch mutation primitives for incremental document revision.
 */
export type PatchOperationType = 'REPLACE_SECTION' | 'UPSERT_ITEM' | 'ADD_SECTION' | 'SEARCH_REPLACE';

/**
 * Single parsed patch operation targeting a section, item key, or search anchor.
 */
export interface DocumentPatchOperation {
  op: PatchOperationType;
  targetSection?: string;
  itemKey?: string;
  afterSection?: string;
  searchText?: string;
  content: string;
  expectedSectionHash?: string;
}

/**
 * Parsed patch payload produced by `parsePatchResponseCore`.
 */
export interface IncrementalPatchRequest {
  expectedDocumentHash?: string;
  operations: DocumentPatchOperation[];
  sourceFormat: 'STRUCTURED_BLOCKS' | 'JSON' | 'HEADING_FALLBACK';
}

/**
 * Machine-readable conflict codes emitted when a transactional patch is rejected.
 */
export type PatchConflictCode =
  | 'STALE_DOCUMENT_HASH'
  | 'STALE_SECTION_HASH'
  | 'OVERLAPPING_TARGET'
  | 'MISSING_TARGET'
  | 'DUPLICATE_ID'
  | 'PARENT_SECTION_CHANGED'
  | 'EMPTY_PATCH'
  | 'UNEXPECTED_DELETION';

/**
 * Detailed conflict diagnostic describing why a patch operation failed to apply.
 */
export interface PatchConflict {
  code: PatchConflictCode;
  target: string;
  message: string;
}

/**
 * Outcome of attempting to apply an `IncrementalPatchRequest` against a base document.
 */
export interface ApplyPatchResult {
  applied: boolean;
  rebased: boolean;
  mergedContent: string;
  mergedHash: string;
  touchedSections: string[];
  noOpCount?: number;
  conflicts: PatchConflict[];
}

/**
 * Content hashing callback injected by browser (FNV-1a) or Node (SHA-256) callers.
 */
export type HashFn = (text: string) => string;

/** Fast dependency-free hash used only for browser live preview snapshots. */
export function defaultPreviewHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Returns `true` if `raw` contains incremental patch wrapper markers (`<<<OP`, `SEARCH`, `REPLACE`).
 */
export function hasIncrementalPatchTags(raw: string): boolean {
  const txt = raw || '';
  return (
    /<<<(?:REPLACE_SECTION|UPSERT_ITEM|ADD_SECTION|END_PATCH)\b/i.test(txt) ||
    /<{3,7}\s*SEARCH\b/i.test(txt) ||
    />{3,7}\s*REPLACE\b/i.test(txt)
  );
}

/**
 * Normalizes a markdown heading string (stripping leading `#` hashes and collapsing whitespace)
 * for case-insensitive section matching.
 */
function normalizeHeadingKey(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Finds the index of the snapshot section matching `target` by `sectionId` or normalized title.
 */
function findMatchingSectionIndex(sections: SnapshotSection[], target: string): number {
  const norm = normalizeHeadingKey(target);
  if (!norm) return -1;
  const byId = sections.findIndex((s) => s.sectionId.toLowerCase() === norm);
  if (byId >= 0) return byId;
  const exact = sections.findIndex((s) => normalizeHeadingKey(s.headingTitle) === norm);
  if (exact >= 0) return exact;
  return -1;
}

/**
 * Escapes special regular expression characters in a literal key string.
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses `key="value"` attributes from a `<<<OP ...>>>` directive header.
 */
function parseTagAttributes(attrsRaw: string): Record<string, string> {
  const attrMap: Record<string, string> = {};
  const attrRegex = /(\w+)\s*=\s*"([^"]*)"/g;
  let aMatch: RegExpExecArray | null;
  while ((aMatch = attrRegex.exec(attrsRaw)) !== null) {
    attrMap[aMatch[1]] = aMatch[2];
  }
  return attrMap;
}

/**
 * Splits a markdown artifact into an immutable content-hashed section snapshot.
 */
export function createDocumentSnapshotCore(
  content: string,
  hashFn: HashFn = defaultPreviewHash
): DocumentSnapshot {
  const normalized = (content || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const headings: Array<{ lineIdx: number; level: number; headingLine: string; title: string }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = trimmed.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (match) {
      headings.push({
        lineIdx: i,
        level: match[1].length,
        headingLine: lines[i],
        title: match[2].trim(),
      });
    }
  }

  if (headings.length === 0) {
    return {
      documentHash: hashFn(normalized),
      preamble: '',
      sections: [
        {
          sectionId: 'SEC-01',
          headingLine: '',
          headingTitle: 'Document Body',
          level: 1,
          body: normalized,
          fullText: normalized,
          sectionHash: hashFn(normalized),
        },
      ],
      rawContent: normalized,
    };
  }

  const preamble = lines.slice(0, headings[0].lineIdx).join('\n').trimEnd();
  const sections: SnapshotSection[] = headings.map((h, idx) => {
    const nextIdx = idx + 1 < headings.length ? headings[idx + 1].lineIdx : lines.length;
    const body = lines.slice(h.lineIdx + 1, nextIdx).join('\n').trimEnd();
    const fullText = lines.slice(h.lineIdx, nextIdx).join('\n').trimEnd();
    return {
      sectionId: `SEC-${String(idx + 1).padStart(2, '0')}`,
      headingLine: h.headingLine,
      headingTitle: h.title,
      level: h.level,
      body,
      fullText,
      sectionHash: hashFn(fullText),
    };
  });

  return {
    documentHash: hashFn(normalized),
    preamble,
    sections,
    rawContent: normalized,
  };
}

/**
 * Resolves which snapshot section contains the given character `offset` in `snapshot.rawContent`.
 */
function findSectionForOffset(snapshot: DocumentSnapshot, offset: number): SnapshotSection | undefined {
  if (offset < 0 || snapshot.sections.length === 0) return undefined;
  let matched: SnapshotSection | undefined;
  for (const sec of snapshot.sections) {
    if (!sec.headingLine) continue;
    const secOffset = snapshot.rawContent.indexOf(sec.headingLine);
    if (secOffset >= 0 && secOffset <= offset) {
      matched = sec;
    }
  }
  return matched;
}

/**
 * Uniquely locates `searchText` inside `docText` (exact substring first, then trimmed
 * line-sequence fallback) and splices in `replaceText` without altering surrounding bytes.
 */
function replaceSearchBlockInDoc(
  docText: string,
  searchText: string,
  replaceText: string
):
  | { ok: true; updatedDoc: string; matchOffset: number }
  | { ok: false; code: 'MISSING_TARGET' | 'OVERLAPPING_TARGET'; message: string } {
  const normalizedDoc = docText.replace(/\r\n/g, '\n');
  const needle = (searchText || '').replace(/\r\n/g, '\n');
  const replacement = (replaceText || '').replace(/\r\n/g, '\n');

  if (!needle.trim()) {
    return {
      ok: false,
      code: 'MISSING_TARGET',
      message: 'SEARCH block is empty.',
    };
  }

  // 1. Exact unique substring match (bytes outside the match stay untouched)
  const firstIdx = normalizedDoc.indexOf(needle);
  if (firstIdx >= 0) {
    const secondIdx = normalizedDoc.indexOf(needle, firstIdx + 1);
    if (secondIdx >= 0) {
      return {
        ok: false,
        code: 'OVERLAPPING_TARGET',
        message: 'SEARCH block matched multiple locations; include more surrounding context lines.',
      };
    }
    return {
      ok: true,
      updatedDoc:
        normalizedDoc.slice(0, firstIdx) + replacement + normalizedDoc.slice(firstIdx + needle.length),
      matchOffset: firstIdx,
    };
  }

  // 2. Fallback: unique contiguous trimmed-line match (handles minor trailing spaces / indentation variance)
  const docLines = normalizedDoc.split('\n');
  const needleLines = needle.split('\n');
  while (needleLines.length > 1 && needleLines[0].trim() === '') needleLines.shift();
  while (needleLines.length > 1 && needleLines[needleLines.length - 1].trim() === '') needleLines.pop();

  if (needleLines.length > 0 && needleLines.length <= docLines.length) {
    const matchStarts: number[] = [];
    for (let i = 0; i <= docLines.length - needleLines.length; i++) {
      let allMatch = true;
      for (let j = 0; j < needleLines.length; j++) {
        if (docLines[i + j].trim() !== needleLines[j].trim()) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matchStarts.push(i);
        if (matchStarts.length > 1) break;
      }
    }

    if (matchStarts.length > 1) {
      return {
        ok: false,
        code: 'OVERLAPPING_TARGET',
        message: 'SEARCH block matched multiple line sequences; include more surrounding context lines.',
      };
    }

    if (matchStarts.length === 1) {
      const startLine = matchStarts[0];
      const replacementLines = replacement.split('\n');
      const updatedLines = [
        ...docLines.slice(0, startLine),
        ...replacementLines,
        ...docLines.slice(startLine + needleLines.length),
      ];
      const matchOffset = docLines.slice(0, startLine).join('\n').length;
      return {
        ok: true,
        updatedDoc: updatedLines.join('\n'),
        matchOffset,
      };
    }
  }

  return {
    ok: false,
    code: 'MISSING_TARGET',
    message: `SEARCH block could not be uniquely matched in target document ("${needle.trim().slice(0, 60)}...").`,
  };
}

/**
 * Parses patch output from direct SEARCH/REPLACE hunks, explicit <<<OP ...>>> blocks,
 * JSON patch payloads, or plain markdown heading blocks as safe section replacements.
 * Tolerates minor bracket typos like single `>` or `>>` instead of `>>>`.
 */
export function parsePatchResponseCore(params: {
  rawResponse: string;
  snapshot: DocumentSnapshot;
  allowHeadingFallback?: boolean;
}): IncrementalPatchRequest {
  const { rawResponse, snapshot, allowHeadingFallback = true } = params;
  const raw = (rawResponse || '').trim();
  const operations: DocumentPatchOperation[] = [];
  let expectedDocumentHash: string | undefined = snapshot.documentHash;

  // 0. Parse direct in-file SEARCH/REPLACE blocks: <<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE
  const searchReplaceRegex =
    /<{3,7}\s*SEARCH\b[^\r\n]*\r?\n([\s\S]*?)\r?\n={3,7}[ \t]*\r?\n([\s\S]*?)\r?\n>{3,7}\s*REPLACE\b/gi;
  let srMatch: RegExpExecArray | null;
  while ((srMatch = searchReplaceRegex.exec(raw)) !== null) {
    const searchText = srMatch[1];
    const replaceContent = srMatch[2];
    const matchInfo = replaceSearchBlockInDoc(snapshot.rawContent, searchText, replaceContent);
    const sec = matchInfo.ok ? findSectionForOffset(snapshot, matchInfo.matchOffset) : undefined;
    operations.push({
      op: 'SEARCH_REPLACE',
      targetSection: sec?.headingTitle,
      searchText,
      content: replaceContent,
      expectedSectionHash: sec?.sectionHash,
    });
  }

  if (operations.length > 0) {
    return { expectedDocumentHash, operations, sourceFormat: 'STRUCTURED_BLOCKS' };
  }

  // 1. Parse explicit <<<OP ...>{1,3} ... <<<END_PATCH>{0,3} blocks (tolerant of > / >> vs >>>)
  const blockRegex =
    /<<<(REPLACE_SECTION|UPSERT_ITEM|ADD_SECTION)([^>\r\n]*)>{1,3}([\s\S]*?)(?:<<<END_PATCH>{0,3}|(?=<<<(?:REPLACE_SECTION|UPSERT_ITEM|ADD_SECTION)))/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(raw)) !== null) {
    const op = match[1] as PatchOperationType;
    const attrsRaw = match[2] || '';
    const content = (match[3] || '').trim();
    const attrMap = parseTagAttributes(attrsRaw);
    if (attrMap.docHash) expectedDocumentHash = attrMap.docHash;

    const targetSection = attrMap.section || attrMap.heading || attrMap.targetSection;
    const matchedIdx = targetSection ? findMatchingSectionIndex(snapshot.sections, targetSection) : -1;
    operations.push({
      op,
      targetSection,
      itemKey: attrMap.key || attrMap.itemKey,
      afterSection: attrMap.after || attrMap.afterSection,
      content,
      expectedSectionHash:
        attrMap.sectionHash || (matchedIdx >= 0 ? snapshot.sections[matchedIdx].sectionHash : undefined),
    });
  }

  if (operations.length > 0) {
    return { expectedDocumentHash, operations, sourceFormat: 'STRUCTURED_BLOCKS' };
  }

  // 2. Try JSON patch object
  try {
    const jsonMatch = raw.match(/\{[\s\S]*"operations"\s*:\s*\[[\s\S]*\]\s*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed?.operations)) {
        for (const item of parsed.operations) {
          const targetSection = item.targetSection || item.section || item.heading;
          const matchedIdx = targetSection ? findMatchingSectionIndex(snapshot.sections, targetSection) : -1;
          operations.push({
            op: item.op,
            targetSection,
            itemKey: item.itemKey || item.key,
            afterSection: item.afterSection || item.after,
            content: String(item.content || ''),
            expectedSectionHash:
              item.expectedSectionHash || (matchedIdx >= 0 ? snapshot.sections[matchedIdx].sectionHash : undefined),
          });
        }
        return {
          expectedDocumentHash: parsed.expectedDocumentHash || snapshot.documentHash,
          operations,
          sourceFormat: 'JSON',
        };
      }
    }
  } catch {
    // Fall through to heading fallback if enabled
  }

  // 3. Heading fallback
  if (allowHeadingFallback) {
    const emittedSnap = createDocumentSnapshotCore(raw);
    if (emittedSnap.sections.length > 0 && emittedSnap.sections[0].headingLine) {
      for (const sec of emittedSnap.sections) {
        const idx = findMatchingSectionIndex(snapshot.sections, sec.headingTitle);
        if (idx >= 0) {
          operations.push({
            op: 'REPLACE_SECTION',
            targetSection: snapshot.sections[idx].headingTitle,
            content: sec.fullText,
            expectedSectionHash: snapshot.sections[idx].sectionHash,
          });
        } else {
          operations.push({
            op: 'ADD_SECTION',
            targetSection: sec.headingTitle,
            content: sec.fullText,
          });
        }
      }
      return {
        expectedDocumentHash: snapshot.documentHash,
        operations,
        sourceFormat: 'HEADING_FALLBACK',
      };
    }
  }

  return { expectedDocumentHash, operations: [], sourceFormat: 'STRUCTURED_BLOCKS' };
}

/**
 * Inserts or updates a keyed entry (table row, `###` sub-block, Prisma `model`, or bullet block)
 * inside `section.fullText`, rejecting ambiguous duplicate key matches.
 */
function upsertItemIntoSectionText(params: {
  section: SnapshotSection;
  itemKey: string;
  itemContent: string;
}): { updatedFullText: string; duplicateConflict?: string } {
  const { section, itemKey, itemContent } = params;
  const normKey = itemKey.trim();
  const cleanItem = itemContent.trim();
  if (!normKey) {
    return { updatedFullText: `${section.fullText}\n\n${cleanItem}`.trim() };
  }

  const lines = section.fullText.split('\n');
  const keyRegex = new RegExp(`(?:^|\\b|\\|\\s*|\\*\\*|\`|###\\s+)${escapeRegex(normKey)}(?:\\b|\`|\\*\\*|\\s*\\||:|$)`, 'i');

  const matchingIndices: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (keyRegex.test(lines[i])) {
      matchingIndices.push(i);
    }
  }

  if (
    matchingIndices.length > 1 &&
    lines.filter((l, idx) => idx > 0 && keyRegex.test(l) && /^(?:-|\*|\||###|model\s+)/i.test(l.trim())).length > 1
  ) {
    return {
      updatedFullText: section.fullText,
      duplicateConflict: `Multiple existing entries match key "${normKey}" inside section "${section.headingTitle}".`,
    };
  }

  if (matchingIndices.length === 0) {
    return {
      updatedFullText: `${section.fullText.trimEnd()}\n${cleanItem}`,
    };
  }

  const startLine = matchingIndices[0];
  const startTrimmed = lines[startLine].trim();

  let endLine = startLine;
  if (startTrimmed.startsWith('|')) {
    endLine = startLine;
  } else if (/^###\s+/.test(startTrimmed)) {
    for (let i = startLine + 1; i < lines.length; i++) {
      if (/^#{1,3}\s+/.test(lines[i].trim())) break;
      endLine = i;
    }
  } else if (/^model\s+[A-Z]/i.test(startTrimmed)) {
    for (let i = startLine + 1; i < lines.length; i++) {
      endLine = i;
      if (lines[i].trim() === '}') break;
    }
  } else if (/^(?:-|\*)\s+/.test(startTrimmed)) {
    for (let i = startLine + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t || /^(?:-|\*|\d+\.|#{1,4})\s+/.test(t)) break;
      endLine = i;
    }
  }

  const mergedLines = [
    ...lines.slice(0, startLine),
    ...cleanItem.split('\n'),
    ...lines.slice(endLine + 1),
  ];
  return { updatedFullText: mergedLines.join('\n') };
}

/**
 * Extracts high-value structural anchors (HTTP routes, Prisma models, FR-/REQ- IDs)
 * used to detect accidental deletions when `allowStructuralDrops` is `false`.
 */
function extractStructuralSignatures(content: string): {
  routes: string[];
  models: string[];
  reqIds: string[];
} {
  const routes = Array.from(
    new Set(
      Array.from(content.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[a-zA-Z0-9_\-\/\[\]:]*)/gi)).map(
        (m) => `${m[1].toUpperCase()} ${m[2]}`
      )
    )
  );
  const models = Array.from(
    new Set(Array.from(content.matchAll(/^\s*model\s+([A-Z][a-zA-Z0-9_]*)\s*\{/gm)).map((m) => m[1]))
  );
  const reqIds = Array.from(
    new Set(Array.from(content.matchAll(/\b((?:FR|REQ)-\d+)\b/gi)).map((m) => m[1].toUpperCase()))
  );
  return { routes, models, reqIds };
}

/**
 * Applies structured patches transactionally to an in-memory copy of baseContent.
 * Rejects stale hashes, overlapping edits, missing/duplicate targets, and unexpected deletions.
 */
export function applyIncrementalDocumentPatchCore(
  params: {
    baseContent: string;
    patch: IncrementalPatchRequest;
    allowRebaseIfUniqueAndUnchanged?: boolean;
    allowStructuralDrops?: boolean;
    allowNoOp?: boolean;
  },
  hashFn: HashFn = defaultPreviewHash
): ApplyPatchResult {
  const {
    baseContent,
    patch,
    allowRebaseIfUniqueAndUnchanged = false,
    allowStructuralDrops = false,
    allowNoOp = false,
  } = params;
  const snapshot = createDocumentSnapshotCore(baseContent, hashFn);
  const conflicts: PatchConflict[] = [];

  if (!patch.operations || patch.operations.length === 0) {
    return {
      applied: false,
      rebased: false,
      mergedContent: snapshot.rawContent,
      mergedHash: snapshot.documentHash,
      touchedSections: [],
      conflicts: [
        {
          code: 'EMPTY_PATCH',
          target: 'document',
          message: 'Patch contains zero operations.',
        },
      ],
    };
  }

  let rebased = false;
  if (patch.expectedDocumentHash && patch.expectedDocumentHash !== snapshot.documentHash) {
    if (!allowRebaseIfUniqueAndUnchanged) {
      return {
        applied: false,
        rebased: false,
        mergedContent: snapshot.rawContent,
        mergedHash: snapshot.documentHash,
        touchedSections: [],
        conflicts: [
          {
            code: 'STALE_DOCUMENT_HASH',
            target: 'document',
            message: `Expected document hash ${patch.expectedDocumentHash} but live revision is ${snapshot.documentHash}.`,
          },
        ],
      };
    }

    const allSafe = patch.operations.every((op) => {
      if (op.op === 'SEARCH_REPLACE') {
        if (!op.searchText || !replaceSearchBlockInDoc(snapshot.rawContent, op.searchText, op.content).ok) {
          return false;
        }
        if (op.targetSection && op.expectedSectionHash) {
          const matches = snapshot.sections.filter(
            (s) =>
              s.sectionId.toLowerCase() === normalizeHeadingKey(op.targetSection!) ||
              normalizeHeadingKey(s.headingTitle) === normalizeHeadingKey(op.targetSection!)
          );
          return matches.length === 1 && matches[0].sectionHash === op.expectedSectionHash;
        }
        return true;
      }
      if (op.op === 'ADD_SECTION') {
        return op.targetSection ? findMatchingSectionIndex(snapshot.sections, op.targetSection) === -1 : false;
      }
      if (!op.targetSection || !op.expectedSectionHash) return false;
      const matches = snapshot.sections.filter(
        (s) =>
          s.sectionId.toLowerCase() === normalizeHeadingKey(op.targetSection!) ||
          normalizeHeadingKey(s.headingTitle) === normalizeHeadingKey(op.targetSection!)
      );
      return matches.length === 1 && matches[0].sectionHash === op.expectedSectionHash;
    });

    if (!allSafe) {
      return {
        applied: false,
        rebased: false,
        mergedContent: snapshot.rawContent,
        mergedHash: snapshot.documentHash,
        touchedSections: [],
        conflicts: [
          {
            code: 'STALE_DOCUMENT_HASH',
            target: 'document',
            message: `Safe rebase failed: target section changed or missing between expected revision (${patch.expectedDocumentHash}) and current revision (${snapshot.documentHash}).`,
          },
        ],
      };
    }
    rebased = true;
  }

  let workingDoc = snapshot.rawContent;
  let workingSections: SnapshotSection[] = snapshot.sections.map((s) => ({ ...s }));
  const seenTargets = new Map<string, string>();
  const touchedSections: string[] = [];
  let usedSectionOps = false;
  let noOpCount = 0;

  const rebuildDocFromSections = () => {
    const parts = [
      snapshot.preamble ? snapshot.preamble : '',
      ...workingSections.map((s) => s.fullText),
    ].filter((p) => p.length > 0);
    workingDoc = parts.join('\n\n') + (snapshot.rawContent.endsWith('\n') ? '\n' : '');
  };

  for (const op of patch.operations) {
    const targetName = (op.targetSection || '').trim();
    const targetKey =
      op.op === 'SEARCH_REPLACE'
        ? `SR:${(op.searchText || '').trim()}`
        : op.op === 'UPSERT_ITEM'
        ? `ITEM:${normalizeHeadingKey(targetName)}::${(op.itemKey || '').trim().toLowerCase()}`
        : `SEC:${normalizeHeadingKey(targetName)}`;

    const normReplace = (op.content || '').replace(/\r\n/g, '\n').trim();
    const opSig = op.op === 'SEARCH_REPLACE' ? normReplace : `__SECTION_OP__`;

    if (seenTargets.has(targetKey)) {
      // Idempotently deduplicate identical repeated SEARCH/REPLACE hunks emitted by LLMs
      // while rejecting genuine conflicting edits that target the same anchor/section differently.
      if (op.op === 'SEARCH_REPLACE' && seenTargets.get(targetKey) === opSig) {
        continue;
      }
      conflicts.push({
        code: 'OVERLAPPING_TARGET',
        target: targetName || targetKey,
        message: `Multiple operations in the same patch target "${targetName || targetKey}".`,
      });
      continue;
    }
    seenTargets.set(targetKey, opSig);

    if (op.op === 'SEARCH_REPLACE') {
      const normSearch = (op.searchText || '').replace(/\r\n/g, '\n').trim();
      if (normSearch && normSearch === normReplace) {
        noOpCount++;
        continue;
      }
      const srRes = replaceSearchBlockInDoc(workingDoc, op.searchText || '', op.content);
      if (!srRes.ok) {
        conflicts.push({
          code: srRes.code,
          target: targetName || 'SEARCH_REPLACE',
          message: srRes.message,
        });
        continue;
      }
      workingDoc = srRes.updatedDoc;
      const refreshedSnap = createDocumentSnapshotCore(workingDoc, hashFn);
      workingSections = refreshedSnap.sections;
      const touchedSec = findSectionForOffset(refreshedSnap, srRes.matchOffset);
      touchedSections.push(touchedSec?.headingTitle || targetName || 'Document Body');
      continue;
    }

    usedSectionOps = true;

    if (op.op === 'ADD_SECTION') {
      if (!targetName) {
        conflicts.push({
          code: 'MISSING_TARGET',
          target: 'ADD_SECTION',
          message: 'ADD_SECTION requires a heading name.',
        });
        continue;
      }
      if (findMatchingSectionIndex(workingSections, targetName) >= 0) {
        conflicts.push({
          code: 'DUPLICATE_ID',
          target: targetName,
          message: `Cannot ADD_SECTION "${targetName}" because a section with that heading already exists.`,
        });
        continue;
      }
      const newSecText = op.content.trim().startsWith('#')
        ? op.content.trim()
        : `## ${targetName}\n${op.content.trim()}`;
      const parsedNew = createDocumentSnapshotCore(newSecText, hashFn).sections[0] || {
        sectionId: `SEC-${String(workingSections.length + 1).padStart(2, '0')}`,
        headingLine: `## ${targetName}`,
        headingTitle: targetName,
        level: 2,
        body: op.content.trim(),
        fullText: newSecText,
        sectionHash: hashFn(newSecText),
      };

      const afterIdx = op.afterSection ? findMatchingSectionIndex(workingSections, op.afterSection) : -1;
      if (afterIdx >= 0) {
        workingSections.splice(afterIdx + 1, 0, parsedNew);
      } else {
        workingSections.push(parsedNew);
      }
      touchedSections.push(targetName);
      rebuildDocFromSections();
      continue;
    }

    const idx = findMatchingSectionIndex(workingSections, targetName);
    if (idx < 0) {
      conflicts.push({
        code: 'MISSING_TARGET',
        target: targetName,
        message: `Target section "${targetName}" was not found in document snapshot.`,
      });
      continue;
    }

    const targetSec = workingSections[idx];
    if (op.expectedSectionHash && op.expectedSectionHash !== targetSec.sectionHash) {
      conflicts.push({
        code: 'STALE_SECTION_HASH',
        target: targetSec.headingTitle,
        message: `Section "${targetSec.headingTitle}" hash mismatch (expected ${op.expectedSectionHash}, actual ${targetSec.sectionHash}).`,
      });
      continue;
    }

    if (op.op === 'REPLACE_SECTION') {
      const replacementText = op.content.trim().startsWith('#')
        ? op.content.trim()
        : `${targetSec.headingLine}\n${op.content.trim()}`;
      workingSections[idx] = {
        ...targetSec,
        fullText: replacementText,
        body: replacementText.split('\n').slice(1).join('\n'),
        sectionHash: hashFn(replacementText),
      };
      touchedSections.push(targetSec.headingTitle);
      rebuildDocFromSections();
    } else if (op.op === 'UPSERT_ITEM') {
      const upserted = upsertItemIntoSectionText({
        section: targetSec,
        itemKey: op.itemKey || '',
        itemContent: op.content,
      });
      if (upserted.duplicateConflict) {
        conflicts.push({
          code: 'DUPLICATE_ID',
          target: `${targetSec.headingTitle}:${op.itemKey}`,
          message: upserted.duplicateConflict,
        });
        continue;
      }
      workingSections[idx] = {
        ...targetSec,
        fullText: upserted.updatedFullText,
        body: upserted.updatedFullText.split('\n').slice(1).join('\n'),
        sectionHash: hashFn(upserted.updatedFullText),
      };
      touchedSections.push(targetSec.headingTitle);
      rebuildDocFromSections();
    }
  }

  if (conflicts.length > 0) {
    return {
      applied: false,
      rebased,
      mergedContent: snapshot.rawContent,
      mergedHash: snapshot.documentHash,
      touchedSections: [],
      conflicts,
    };
  }

  const mergedContent = usedSectionOps
    ? [snapshot.preamble ? snapshot.preamble : '', ...workingSections.map((s) => s.fullText)]
        .filter((p) => p.length > 0)
        .join('\n\n') + (snapshot.rawContent.endsWith('\n') ? '\n' : '')
    : workingDoc;

  if (!allowNoOp && (mergedContent === snapshot.rawContent || noOpCount === patch.operations.length)) {
    return {
      applied: false,
      rebased,
      mergedContent: snapshot.rawContent,
      mergedHash: snapshot.documentHash,
      touchedSections: [],
      noOpCount,
      conflicts: [
        {
          code: 'EMPTY_PATCH',
          target: 'document',
          message:
            noOpCount > 0
              ? `Patch emitted ${noOpCount} identical no-op SEARCH/REPLACE block(s) with zero net edits. Emit only changed lines.`
              : 'Patch produced zero net changes to the document.',
        },
      ],
    };
  }

  if (!allowStructuralDrops) {
    const beforeSig = extractStructuralSignatures(snapshot.rawContent);
    const afterSig = extractStructuralSignatures(mergedContent);
    const afterRoutes = new Set(afterSig.routes);
    const afterModels = new Set(afterSig.models);
    const afterReqs = new Set(afterSig.reqIds);

    const droppedRoutes = beforeSig.routes.filter((r) => !afterRoutes.has(r));
    const droppedModels = beforeSig.models.filter((m) => !afterModels.has(m));
    const droppedReqs = beforeSig.reqIds.filter((q) => !afterReqs.has(q));

    if (droppedRoutes.length > 0 || droppedModels.length > 0 || droppedReqs.length > 0) {
      const droppedSummary = [
        droppedRoutes.length > 0 ? `routes [${droppedRoutes.join(', ')}]` : '',
        droppedModels.length > 0 ? `models [${droppedModels.join(', ')}]` : '',
        droppedReqs.length > 0 ? `requirements [${droppedReqs.join(', ')}]` : '',
      ]
        .filter(Boolean)
        .join('; ');
      return {
        applied: false,
        rebased,
        mergedContent: snapshot.rawContent,
        mergedHash: snapshot.documentHash,
        touchedSections: [],
        conflicts: [
          {
            code: 'UNEXPECTED_DELETION',
            target: touchedSections.join(', ') || 'document',
            message: `Patch dropped previously existing valid items (${droppedSummary}). Aborted to prevent regression.`,
          },
        ],
      };
    }
  }

  return {
    applied: true,
    rebased,
    mergedContent,
    mergedHash: hashFn(mergedContent),
    touchedSections: Array.from(new Set(touchedSections)),
    noOpCount,
    conflicts: [],
  };
}

/**
 * Renders a live in-memory preview of the main markdown file as incremental patch blocks
 * stream token-by-token (hiding raw <<<UPSERT_ITEM>>> / <<<REPLACE_SECTION>>> wrapper syntax
 * so UI viewers show live updates directly inside the main artifact). Browser-safe.
 */
export function renderLiveIncrementalPreview(params: {
  baseContent: string;
  rawStreamingText: string;
}): string {
  const { baseContent, rawStreamingText } = params;
  const raw = (rawStreamingText || '').trim();
  if (!baseContent) return raw;
  if (!raw) return baseContent;

  const snap = createDocumentSnapshotCore(baseContent);
  const completed = parsePatchResponseCore({
    rawResponse: raw,
    snapshot: snap,
    allowHeadingFallback: !hasIncrementalPatchTags(raw),
  });

  // Also parse any trailing still-streaming partial SEARCH/REPLACE block after `=======`
  const ops: DocumentPatchOperation[] = [...completed.operations];
  const replaceEndMatches = Array.from(raw.matchAll(/>{3,7}\s*REPLACE\b/gi));
  const lastReplaceEnd = replaceEndMatches.length > 0 ? replaceEndMatches[replaceEndMatches.length - 1] : null;
  const tailSearchRaw =
    lastReplaceEnd && lastReplaceEnd.index !== undefined
      ? raw.slice(lastReplaceEnd.index + lastReplaceEnd[0].length)
      : raw;
  const partialSearchMatch = tailSearchRaw.match(
    /<{3,7}\s*SEARCH\b[^\r\n]*\r?\n([\s\S]*?)\r?\n={3,7}[ \t]*\r?\n([\s\S]*)$/i
  );

  if (partialSearchMatch) {
    const partialSearch = partialSearchMatch[1];
    const partialReplace = (partialSearchMatch[2] || '').replace(
      /\r?\n>{1,7}\s*(?:R(?:E(?:P(?:L(?:A(?:C(?:E)?)?)?)?)?)?)?$/,
      ''
    );
    const alreadyAdded = ops.some(
      (existing) => existing.op === 'SEARCH_REPLACE' && (existing.searchText || '') === partialSearch
    );
    if (!alreadyAdded && partialSearch.trim().length > 0) {
      ops.push({
        op: 'SEARCH_REPLACE',
        searchText: partialSearch,
        content: partialReplace,
      });
    }
  } else {
    // Also parse any trailing still-streaming partial <<<OP ...>>> block (not yet closed by <<<END_PATCH>>>)
    const endMatches = Array.from(raw.matchAll(/<<<END_PATCH>{0,3}/g));
    const lastEnd = endMatches.length > 0 ? endMatches[endMatches.length - 1] : null;
    const tailRaw =
      lastEnd && lastEnd.index !== undefined ? raw.slice(lastEnd.index + lastEnd[0].length) : raw;
    const partialMatch = tailRaw.match(/<<<(REPLACE_SECTION|UPSERT_ITEM|ADD_SECTION)([^>\r\n]*)>{1,3}([\s\S]*)$/);

    if (partialMatch) {
      const op = partialMatch[1] as PatchOperationType;
      const attrsRaw = partialMatch[2] || '';
      const partialBody = (partialMatch[3] || '')
        .replace(/<<<(?:END_PATCH|REPLACE_SECTION|UPSERT_ITEM|ADD_SECTION)[^>]*>?$/g, '')
        .trim();

      if (partialBody.length > 0) {
        const attrMap = parseTagAttributes(attrsRaw);
        const targetSection = attrMap.section || attrMap.heading || attrMap.targetSection;
        const alreadyHasTarget = ops.some(
          (existing) =>
            existing.op === op &&
            (existing.targetSection || '').toLowerCase() === (targetSection || '').toLowerCase() &&
            (existing.itemKey || '') === (attrMap.key || attrMap.itemKey || '')
        );
        if (!alreadyHasTarget && targetSection) {
          ops.push({
            op,
            targetSection,
            itemKey: attrMap.key || attrMap.itemKey,
            afterSection: attrMap.after || attrMap.afterSection,
            content: partialBody,
          });
        }
      }
    }
  }

  if (ops.length === 0) {
    return baseContent;
  }

  // Apply ops sequentially so even if a trailing partial block cannot match yet, all prior valid edits stay visible live.
  let previewDoc = baseContent;
  for (const op of ops) {
    const stepSnap = createDocumentSnapshotCore(previewDoc);
    const stepOp: DocumentPatchOperation = {
      ...op,
      expectedSectionHash: undefined,
    };
    const stepRes = applyIncrementalDocumentPatchCore({
      baseContent: previewDoc,
      patch: {
        expectedDocumentHash: stepSnap.documentHash,
        operations: [stepOp],
        sourceFormat: 'STRUCTURED_BLOCKS',
      },
      allowRebaseIfUniqueAndUnchanged: true,
      allowStructuralDrops: true,
      allowNoOp: true,
    });
    if (stepRes.applied) {
      previewDoc = stepRes.mergedContent;
    }
  }

  return previewDoc;
}

/**
 * Extracts live streaming file content cleanly for both Markdown specifications and code files.
 * For `.md` targets (or markdown-headed documents), internal code blocks such as ASCII folder trees
 * or schema snippets are preserved in full rather than truncated inside the inner ``` fence.
 */
export function extractLiveStreamingCode(raw: string, targetFile?: string): string {
  if (!raw) return '';

  const paramMatches = [
    ...raw.matchAll(
      /<parameter(?:=|\s+name=)["']?(?:content|new_content|code|file_content)["']?>\r?\n?([\s\S]*)/gi
    ),
  ];
  if (paramMatches.length > 0) {
    let content = paramMatches[paramMatches.length - 1][1];
    content = content.replace(/<\/parameter>[\s\S]*$/i, '');
    return content;
  }

  const jsonContentMatches = [
    ...raw.matchAll(/"(?:content|new_content|code|file_content)"\s*:\s*"([\s\S]*)/gi),
  ];
  if (jsonContentMatches.length > 0) {
    let jsonStr = jsonContentMatches[jsonContentMatches.length - 1][1];
    jsonStr = jsonStr.replace(/"\s*,?\s*"[^"]+"\s*:[\s\S]*$/i, '');
    jsonStr = jsonStr.replace(/"\s*\}[\s\S]*$/i, '');
    jsonStr = jsonStr.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    return jsonStr;
  }

  const looksLikeMarkdown =
    (typeof targetFile === 'string' && /\.(?:md|markdown)$/i.test(targetFile.trim())) ||
    /^\s*(?:```(?:markdown|md)\r?\n[\s\S]*)?#{1,3}\s+(?:Tech Stack|Project Folder Structure|Project Files|Modules|Overview|Functional Requirements|Database Design|API Endpoints|File Blueprint|Conventions)\b/im.test(
      raw
    );

  if (looksLikeMarkdown) {
    let out = raw;
    const outerOpen = out.match(/^\s*```(?:markdown|md|[a-zA-Z0-9_-]*)?\r?\n/);
    if (outerOpen) {
      out = out.slice(outerOpen[0].length);
      out = out.replace(/\r?\n```[ \t]*$/, '');
    }
    if (/^\s*<(?:function|tool_call)/i.test(out)) {
      return '';
    }
    return out;
  }

  const fenceMatches = [...raw.matchAll(/```[a-zA-Z0-9_\-+.]*\r?\n([\s\S]*)/gi)];
  if (fenceMatches.length > 0) {
    let content = fenceMatches[fenceMatches.length - 1][1];
    content = content.replace(/\r?\n```[\s\S]*$/, '');
    return content;
  }

  if (/^\s*<(?:function|tool_call)/i.test(raw)) {
    return '';
  }

  return raw;
}
