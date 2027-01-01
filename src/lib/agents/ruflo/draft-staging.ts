/**
 * @fileoverview Out-of-band SSD draft staging for unaccepted stage or file candidates.
 * Stores transient candidate text under `<conversationMemoryDir>/drafts/` using atomic
 * temp-file renames so VFS and Prisma state remain untouched prior to acceptance.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { normalizeProjectPath } from './workspace-policy';
import { resolveConversationMemoryDir } from './memory-storage/ssd-memory-store';

/** Metadata and content of a staged out-of-band candidate draft on SSD. */
export interface StagedDraftRecord {
  /** Normalized project-relative path (or virtual stage marker) for the draft. */
  filePath: string;
  /** Pipeline stage that produced the draft candidate. */
  stageName: string;
  /** Raw candidate text content. */
  content: string;
  /** ISO-8601 timestamp when the draft was last staged. */
  updatedAt: string;
}

/**
 * Resolves and confines the `drafts` subdirectory inside a conversation's SSD memory directory.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Absolute path to the conversation's `drafts` directory.
 */
function resolveDraftsDir(conversationId: string): string {
  const convDir = resolveConversationMemoryDir(conversationId);
  const draftsDir = path.resolve(convDir, 'drafts');
  if (!draftsDir.startsWith(convDir + path.sep)) {
    throw new Error(`Security Exception: Invalid drafts directory for "${conversationId}".`);
  }
  return draftsDir;
}

/**
 * Maps a project file path to a deterministic SHA-256 JSON file path inside `drafts/`.
 *
 * @param conversationId - Target conversation identifier.
 * @param filePath - Relative project file path or stage candidate key.
 * @returns Resolved drafts directory, target JSON file path, and normalized path.
 */
function resolveDraftFilePath(conversationId: string, filePath: string): {
  draftsDir: string;
  draftFile: string;
  normalizedPath: string;
} {
  const normalizedPath = normalizeProjectPath(filePath);
  const key = normalizedPath.toLowerCase() || '__stage_candidate__';
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  const draftsDir = resolveDraftsDir(conversationId);
  const draftFile = path.resolve(draftsDir, `${digest}.json`);
  if (!draftFile.startsWith(draftsDir + path.sep)) {
    throw new Error(`Security Exception: Path traversal blocked for draft "${filePath}".`);
  }
  return { draftsDir, draftFile, normalizedPath };
}

/**
 * Stages candidate draft output out-of-band on SSD inside the conversation memory directory.
 * Never mutates Prisma VirtualFile or invalidates authoritative context caches, and is
 * automatically deleted when deleteConversationMemoryDir runs.
 *
 * @param params - Conversation ID, target file path, stage name, content, and optional timestamp.
 */
export async function writeStagingDraft(params: {
  conversationId: string;
  filePath: string;
  stageName: string;
  content: string;
  updatedAt?: string;
}): Promise<void> {
  const { conversationId, filePath, stageName, content } = params;
  const { draftsDir, draftFile, normalizedPath } = resolveDraftFilePath(conversationId, filePath);
  if (!fs.existsSync(draftsDir)) {
    fs.mkdirSync(draftsDir, { recursive: true });
  }
  const payload: StagedDraftRecord = {
    filePath: normalizedPath,
    stageName,
    content,
    updatedAt: params.updatedAt || new Date().toISOString(),
  };
  // Write to a unique temp file then rename atomically so concurrent readers never see partial JSON
  const tmpFile = `${draftFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpFile, draftFile);
}

/**
 * Reads a previously staged draft record from SSD if present and well-formed.
 *
 * @param conversationId - Target conversation identifier.
 * @param filePath - Relative project file path or stage candidate key.
 * @returns Staged draft record, or `null` if missing or unreadable.
 */
export async function readStagingDraft(
  conversationId: string,
  filePath: string
): Promise<StagedDraftRecord | null> {
  try {
    const { draftFile } = resolveDraftFilePath(conversationId, filePath);
    if (!fs.existsSync(draftFile)) return null;
    const raw = fs.readFileSync(draftFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StagedDraftRecord>;
    if (!parsed || typeof parsed.content !== 'string') return null;
    return {
      filePath: typeof parsed.filePath === 'string' ? parsed.filePath : normalizeProjectPath(filePath),
      stageName: typeof parsed.stageName === 'string' ? parsed.stageName : 'Unknown',
      content: parsed.content,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * Removes a staged draft file from SSD on a best-effort basis.
 *
 * @param conversationId - Target conversation identifier.
 * @param filePath - Relative project file path or stage candidate key.
 */
export async function clearStagingDraft(conversationId: string, filePath: string): Promise<void> {
  try {
    const { draftFile } = resolveDraftFilePath(conversationId, filePath);
    if (fs.existsSync(draftFile)) {
      fs.unlinkSync(draftFile);
    }
  } catch {
    // Best-effort cleanup
  }
}
