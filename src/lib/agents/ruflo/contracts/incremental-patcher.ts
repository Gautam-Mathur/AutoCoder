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

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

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
}): { packet: string; unlockedSectionTitles: string[] } {
  const { snapshot, directives, artifactName } = params;
  const dirLower = directives.toLowerCase();

  const unlocked: SnapshotSection[] = [];
  const locked: SnapshotSection[] = [];
  for (const sec of snapshot.sections) {
    const titleLower = normalizeHeadingKey(sec.headingTitle);
    const idLower = sec.sectionId.toLowerCase();
    const explicitlyMentioned =
      dirLower.includes(titleLower) ||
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
    `Emit ONLY exact in-place edit hunks using this format:`,
    `<<<<<<< SEARCH\nexact existing lines copied verbatim from below\n=======\nupdated or expanded lines\n>>>>>>> REPLACE`,
    `To add a new entry in place, include the neighboring line in SEARCH and keep it alongside the new entry in REPLACE.`,
    `=== LOCKED BASELINE SECTIONS (PRESERVED AUTOMATICALLY — DO NOT EDIT) ===\n${lockedBlock}`,
    `=== TARGET / UNLOCKED SECTIONS (COPY SEARCH LINES VERBATIM) ===\n${unlockedBlock}`,
  ].join('\n\n');

  return {
    packet,
    unlockedSectionTitles: unlocked.map((s) => s.headingTitle),
  };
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
}): ApplyPatchResult {
  return applyIncrementalDocumentPatchCore(params, sha256);
}
