import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { normalizeProjectPath } from './workspace-policy';
import { resolveConversationMemoryDir } from './memory-storage/ssd-memory-store';

export interface StagedDraftRecord {
  filePath: string;
  stageName: string;
  content: string;
  updatedAt: string;
}

function resolveDraftsDir(conversationId: string): string {
  const convDir = resolveConversationMemoryDir(conversationId);
  const draftsDir = path.resolve(convDir, 'drafts');
  if (!draftsDir.startsWith(convDir + path.sep)) {
    throw new Error(`Security Exception: Invalid drafts directory for "${conversationId}".`);
  }
  return draftsDir;
}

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
  const tmpFile = `${draftFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpFile, draftFile);
}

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
