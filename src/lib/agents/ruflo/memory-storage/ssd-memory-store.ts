/**
 * @fileoverview SSD-backed Agent Memory Storage (`ssd-memory-store`).
 * Provides conversation-isolated, atomic, versioned, and authority-enforced
 * JSON persistence for artifacts, workspace snapshots, decisions, continuity state,
 * knowledge, and stage findings, along with an inverted token index, full-text
 * search/grep, cascade invalidation, and automatic VFS mutation staleness hooks.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { prisma } from '../../../db';
import { assertValidConversationId, listVirtualFiles, onVfsFileMutated, readVirtualFilesBatch } from '../vfs';
import { createContentHash } from '../contracts/fingerprints';
import { isControlPlaneArtifact, normalizeProjectPath } from '../workspace-policy';
import { enforceSsdStorageBudget, invalidateSsdCacheEntries } from '../cache/ssd-cache-manager';

/** Logical memory partition separating authoritative snapshots from notes and findings. */
export type MemoryNamespace =
  | 'artifact'
  | 'workspace'
  | 'decision'
  | 'continuity'
  | 'knowledge'
  | 'finding';

/** Provenance/trust tier enforced on writes and prompt injection. */
export type MemoryAuthorityLevel =
  | 'AUTHORITATIVE_REF'
  | 'COMMITTED_DECISION'
  | 'DERIVED_NOTE'
  | 'UNTRUSTED_DISCUSSION';

/** Historical version entry retained inside a `MemoryRecord` when overwritten. */
export interface MemoryVersionSnapshot {
  version: number;
  contentHash: string;
  sourceHash: string;
  updatedAt: string;
  updatedBy: string;
}

/** Full versioned SSD memory record persisted as JSON under `records/<namespace>/<id>.json`. */
export interface MemoryRecord {
  id: string;
  conversationId: string;
  pipelineRunId?: string;
  namespace: MemoryNamespace;
  key: string;
  title: string;
  content: string;
  summary: string;
  sourceKind: 'VFS_FILE' | 'ARTIFACT' | 'REQUIREMENT' | 'DECISION' | 'AGENT_NOTE';
  sourceId: string;
  sourceHash: string;
  contentHash: string;
  version: number;
  stageName?: string;
  authorityLevel: MemoryAuthorityLevel;
  tags: string[];
  stale: boolean;
  staleReason?: string;
  createdBy: string;
  updatedAt: string;
  history: MemoryVersionSnapshot[];
}

/** Lightweight index entry stored in `index.json` for fast metadata queries and filtering. */
export interface MemoryIndexEntry {
  id: string;
  namespace: MemoryNamespace;
  key: string;
  title: string;
  summary: string;
  sourceKind: MemoryRecord['sourceKind'];
  sourceId: string;
  sourceHash: string;
  contentHash: string;
  version: number;
  stageName?: string;
  authorityLevel: MemoryAuthorityLevel;
  tags: string[];
  stale: boolean;
  staleReason?: string;
  createdBy: string;
  updatedAt: string;
  recordPath: string;
}

/** Integrity manifest persisted in `manifest.json` summarizing index revision and digest. */
export interface MemoryStorageManifest {
  schemaVersion: string;
  conversationId: string;
  pipelineRunId?: string;
  indexRevision: number;
  recordCount: number;
  staleCount: number;
  digest: string;
  updatedAt: string;
}

/** Ranked search hit returned by `searchMemoryRecords`. */
export interface MemorySearchHit {
  entry: MemoryIndexEntry;
  score: number;
  snippet: string;
}

/** Line-level match returned by `grepMemoryRecords`. */
export interface MemoryGrepMatch {
  key: string;
  namespace: MemoryNamespace;
  authorityLevel: MemoryAuthorityLevel;
  stale: boolean;
  lineNumber: number;
  lineText: string;
}

/** Current on-disk schema version for SSD memory manifests. */
const MEMORY_SCHEMA_VERSION = '1.0.0';
/** Maximum number of conversation indexes kept in the in-process LRU-like cache. */
const MAX_CACHED_INDEXES = 48;
/** Maximum number of full `MemoryRecord` payloads cached in memory. */
const MAX_CACHED_RECORDS = 96;
/** TTL in milliseconds for cached per-conversation index entries. */
const INDEX_CACHE_TTL_MS = 60_000;

/** Actor identities permitted to write `AUTHORITATIVE_REF` or `COMMITTED_DECISION` records. */
const TRUSTED_AUTHORITATIVE_WRITERS = new Set([
  'SYSTEM_SYNC',
  'ARTIFACT_STORE',
  'VFS_SYNC',
  'Queen',
  'Human',
]);

/** Process-global cache container preserving in-memory indexes/records across Next.js hot reloads. */
const globalMemoryCache = global as unknown as {
  __autocoderSsdMemoryIndexes?: Map<
    string,
    { entries: MemoryIndexEntry[]; manifest: MemoryStorageManifest; tokenIndex?: Record<string, string[]>; cachedAt: number }
  >;
  __autocoderSsdMemoryRecords?: Map<string, MemoryRecord>;
  __autocoderSsdMemoryVfsHook?: boolean;
};

/** Returns (initializing if needed) the global per-conversation memory index cache. */
function getIndexCache() {
  if (!globalMemoryCache.__autocoderSsdMemoryIndexes) {
    globalMemoryCache.__autocoderSsdMemoryIndexes = new Map();
  }
  return globalMemoryCache.__autocoderSsdMemoryIndexes;
}

/** Returns (initializing if needed) the global content-addressed `MemoryRecord` cache. */
function getRecordCache() {
  if (!globalMemoryCache.__autocoderSsdMemoryRecords) {
    globalMemoryCache.__autocoderSsdMemoryRecords = new Map();
  }
  return globalMemoryCache.__autocoderSsdMemoryRecords;
}

/**
 * Splits camelCase, snake_case, kebab-case, and path delimiters into up to 250 search tokens.
 *
 * @param text - Record metadata and content text to index.
 * @returns Deduplicated array of lowercased tokens (length >= 2).
 */
function tokenizeForMemoryIndex(text: string): string[] {
  const splitCamel = String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2');
  const raw = splitCamel.toLowerCase().split(/[^a-z0-9_.\-/]+/);
  const tokens = new Set<string>();
  for (const part of raw) {
    const clean = part.trim();
    if (clean.length >= 2) tokens.add(clean);
    for (const sub of clean.split(/[_\-./]+/)) {
      if (sub.length >= 2) tokens.add(sub);
    }
    if (tokens.size >= 250) break;
  }
  return Array.from(tokens);
}

/**
 * Reads a `MemoryRecord` from the in-process cache or disk with path-confinement validation.
 *
 * @param conversationId - Owning conversation ID.
 * @param convDir - Resolved realpath of the conversation's SSD memory directory.
 * @param entry - Index metadata pointing to `recordPath`.
 * @returns Parsed `MemoryRecord`, or `null` if missing, invalid, or outside `convDir`.
 */
function readRecordWithCache(conversationId: string, convDir: string, entry: MemoryIndexEntry): MemoryRecord | null {
  const cache = getRecordCache();
  const rKey = `${conversationId}:${entry.id}:${entry.contentHash}`;
  const hit = cache.get(rKey);
  if (hit) return hit;

  const absPath = path.resolve(convDir, entry.recordPath);
  if (!absPath.startsWith(convDir + path.sep) || !fs.existsSync(absPath)) return null;
  try {
    const parsed: MemoryRecord = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (cache.size >= MAX_CACHED_RECORDS) {
      // Evict oldest inserted cache entry (FIFO via Map insertion order)
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(rKey, parsed);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolves and ensures existence of the root SSD memory directory (`AUTOCODER_MEMORY_DIR` or `./agent-memory`).
 *
 * @returns Realpath of the memory storage root directory.
 */
export function resolveMemoryRootDir(): string {
  const configured = process.env.AUTOCODER_MEMORY_DIR?.trim();
  const base = configured ? path.resolve(configured) : path.join(process.cwd(), 'agent-memory');
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return fs.realpathSync(base);
}

/**
 * Resolves a project's isolated SSD memory directory with strict traversal & symlink containment guards.
 *
 * @param conversationId - Validated conversation identifier.
 * @returns Realpath of the conversation's isolated SSD memory directory.
 */
export function resolveConversationMemoryDir(conversationId: string): string {
  assertValidConversationId(conversationId);
  const rootReal = resolveMemoryRootDir();
  const convDir = path.resolve(rootReal, conversationId);

  if (!convDir.startsWith(rootReal + path.sep)) {
    throw new Error(`Security Exception: Path traversal blocked for memory dir "${conversationId}".`);
  }

  if (!fs.existsSync(convDir)) {
    fs.mkdirSync(convDir, { recursive: true });
  }

  const convReal = fs.realpathSync(convDir);
  if (!convReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Security Exception: Symlink escape blocked for memory dir "${conversationId}".`);
  }

  return convReal;
}

/**
 * Writes UTF-8 content to a temporary sibling file and atomically renames it into `filePath`.
 *
 * @param filePath - Destination file path.
 * @param content - UTF-8 text content to persist.
 */
function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** Computes a deterministic record ID from `(namespace, key)`. */
function makeRecordId(namespace: MemoryNamespace, key: string): string {
  return `${namespace}_${crypto.createHash('sha256').update(`${namespace}:${key}`).digest('hex').slice(0, 16)}`;
}

/** Returns the relative path inside a conversation memory dir for a record ID. */
function makeRelativeRecordPath(namespace: MemoryNamespace, id: string): string {
  return path.join('records', namespace, `${id}.json`);
}

/** Projects a full `MemoryRecord` into a compact `MemoryIndexEntry` for `index.json`. */
function toIndexEntry(record: MemoryRecord, recordPath: string): MemoryIndexEntry {
  return {
    id: record.id,
    namespace: record.namespace,
    key: record.key,
    title: record.title,
    summary: record.summary,
    sourceKind: record.sourceKind,
    sourceId: record.sourceId,
    sourceHash: record.sourceHash,
    contentHash: record.contentHash,
    version: record.version,
    stageName: record.stageName,
    authorityLevel: record.authorityLevel,
    tags: [...record.tags],
    stale: record.stale,
    staleReason: record.staleReason,
    createdBy: record.createdBy,
    updatedAt: record.updatedAt,
    recordPath,
  };
}

/** Normalizes line breaks and truncates record content into a concise summary preview. */
function compactSummaryFromContent(content: string, maxLen: number = 320): string {
  const normalized = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen).trimEnd()}...`;
}

/** Computes an order-independent SHA-256 digest over all index entries' versions, hashes, and stale flags. */
function computeIndexDigest(entries: MemoryIndexEntry[]): string {
  const sig = entries
    .map((e) => `${e.id}:${e.version}:${e.contentHash}:${e.stale ? '1' : '0'}`)
    .sort()
    .join('|');
  return createContentHash(sig);
}

/**
 * Evicts the in-memory index cache entry for a single conversation.
 *
 * @param conversationId - Target conversation identifier.
 */
export function invalidateMemoryCacheForConversation(conversationId: string): void {
  getIndexCache().delete(conversationId);
}

/**
 * Deletes a conversation's entire SSD memory directory and invalidates related caches.
 *
 * @param conversationId - Target conversation identifier.
 */
export function deleteConversationMemoryDir(conversationId: string): void {
  invalidateMemoryCacheForConversation(conversationId);
  try {
    invalidateSsdCacheEntries({ conversationId });
  } catch {}
  try {
    const convDir = resolveConversationMemoryDir(conversationId);
    if (fs.existsSync(convDir)) {
      fs.rmSync(convDir, { recursive: true, force: true });
    }
  } catch {}
}

/** Clears both in-process SSD memory caches (intended for unit tests). */
export function clearSsdMemoryCacheForTests(): void {
  getIndexCache().clear();
  getRecordCache().clear();
}

/**
 * Loads the SSD-backed memory index, inverted token postings & manifest for a conversation.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Cached or disk-loaded `entries`, `manifest`, and inverted `tokenIndex`.
 */
export function loadProjectMemoryIndex(conversationId: string): {
  entries: MemoryIndexEntry[];
  manifest: MemoryStorageManifest;
  tokenIndex: Record<string, string[]>;
} {
  const cache = getIndexCache();
  const cached = cache.get(conversationId);
  if (cached && Date.now() - cached.cachedAt < INDEX_CACHE_TTL_MS) {
    return {
      entries: cached.entries,
      manifest: cached.manifest,
      tokenIndex: cached.tokenIndex || {},
    };
  }

  const convDir = resolveConversationMemoryDir(conversationId);
  const indexPath = path.join(convDir, 'index.json');
  const manifestPath = path.join(convDir, 'manifest.json');
  const tokenIndexPath = path.join(convDir, 'token-index.json');

  let entries: MemoryIndexEntry[] = [];
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      entries = [];
    }
  }

  let tokenIndex: Record<string, string[]> = {};
  if (fs.existsSync(tokenIndexPath)) {
    try {
      const parsedTok = JSON.parse(fs.readFileSync(tokenIndexPath, 'utf8'));
      if (parsedTok && typeof parsedTok === 'object' && !Array.isArray(parsedTok)) {
        tokenIndex = parsedTok;
      }
    } catch {
      tokenIndex = {};
    }
  }

  let manifest: MemoryStorageManifest = {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    conversationId,
    indexRevision: 0,
    recordCount: entries.length,
    staleCount: entries.filter((e) => e.stale).length,
    digest: computeIndexDigest(entries),
    updatedAt: new Date(0).toISOString(),
  };

  if (fs.existsSync(manifestPath)) {
    try {
      const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsedManifest && parsedManifest.conversationId === conversationId) {
        manifest = parsedManifest;
      }
    } catch {}
  }

  if (cache.size >= MAX_CACHED_INDEXES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(conversationId, { entries, manifest, tokenIndex, cachedAt: Date.now() });

  return { entries, manifest, tokenIndex };
}

/**
 * Updates the inverted token index by removing old postings for `recordId` and inserting new `tokens`.
 *
 * @param tokenIndex - Existing token-to-recordId map.
 * @param recordId - Record identifier being added or updated.
 * @param tokens - Tokenized terms extracted from the updated record.
 * @returns Updated inverted token index map.
 */
function updateTokenIndexForRecord(
  tokenIndex: Record<string, string[]>,
  recordId: string,
  tokens: string[]
): Record<string, string[]> {
  const next: Record<string, string[]> = { ...tokenIndex };
  // Remove stale postings for this recordId before re-indexing its current tokens
  for (const tok of Object.keys(next)) {
    const filtered = next[tok].filter((id) => id !== recordId);
    if (filtered.length > 0) next[tok] = filtered;
    else delete next[tok];
  }
  for (const tok of tokens) {
    if (!next[tok]) next[tok] = [recordId];
    else if (!next[tok].includes(recordId)) next[tok].push(recordId);
  }
  return next;
}

/**
 * Atomically persists `index.json`, `manifest.json`, and optional `token-index.json`,
 * and refreshes the in-process index cache.
 */
function persistIndexAndManifest(params: {
  conversationId: string;
  pipelineRunId?: string;
  entries: MemoryIndexEntry[];
  prevRevision: number;
  tokenIndex?: Record<string, string[]>;
}): MemoryStorageManifest {
  const convDir = resolveConversationMemoryDir(params.conversationId);
  const manifest: MemoryStorageManifest = {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    conversationId: params.conversationId,
    pipelineRunId: params.pipelineRunId,
    indexRevision: params.prevRevision + 1,
    recordCount: params.entries.length,
    staleCount: params.entries.filter((e) => e.stale).length,
    digest: computeIndexDigest(params.entries),
    updatedAt: new Date().toISOString(),
  };

  atomicWriteFile(path.join(convDir, 'index.json'), JSON.stringify(params.entries, null, 2));
  atomicWriteFile(path.join(convDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (params.tokenIndex) {
    atomicWriteFile(path.join(convDir, 'token-index.json'), JSON.stringify(params.tokenIndex));
  }

  const prevCached = getIndexCache().get(params.conversationId);
  getIndexCache().set(params.conversationId, {
    entries: params.entries,
    manifest,
    tokenIndex: params.tokenIndex || prevCached?.tokenIndex || {},
    cachedAt: Date.now(),
  });

  return manifest;
}

/**
 * Controlled SSD memory write with permission enforcement, deduplication by content hash, and versioning.
 */
export function writeMemoryRecord(params: {
  conversationId: string;
  pipelineRunId?: string;
  namespace: MemoryNamespace;
  key: string;
  title: string;
  content: string;
  summary?: string;
  sourceKind: MemoryRecord['sourceKind'];
  sourceId: string;
  sourceHash?: string;
  stageName?: string;
  authorityLevel: MemoryAuthorityLevel;
  tags?: string[];
  actor: string;
  stale?: boolean;
  staleReason?: string;
}): { record: MemoryRecord; written: boolean; skippedUnchanged: boolean } {
  const {
    conversationId,
    pipelineRunId,
    namespace,
    key,
    title,
    content,
    sourceKind,
    sourceId,
    stageName,
    authorityLevel,
    tags = [],
    actor,
    stale = false,
    staleReason,
  } = params;

  if (!actor || !actor.trim()) {
    throw new Error('Memory Permission Exception: actor identity is required.');
  }

  // Subcomponent C: Controlled authority boundary — derived agents cannot forge authoritative records!
  if (
    (authorityLevel === 'AUTHORITATIVE_REF' || authorityLevel === 'COMMITTED_DECISION') &&
    !TRUSTED_AUTHORITATIVE_WRITERS.has(actor)
  ) {
    throw new Error(
      `Memory Permission Exception: Actor "${actor}" is not authorized to write "${authorityLevel}" memory records.`
    );
  }

  const convDir = resolveConversationMemoryDir(conversationId);
  const id = makeRecordId(namespace, key);
  const relPath = makeRelativeRecordPath(namespace, id);
  const absPath = path.resolve(convDir, relPath);
  if (!absPath.startsWith(convDir + path.sep)) {
    throw new Error(`Security Exception: Invalid memory record path "${relPath}".`);
  }

  const contentHash = createContentHash(content);
  const effectiveSourceHash = params.sourceHash || contentHash;
  const nowIso = new Date().toISOString();

  let existing: MemoryRecord | null = null;
  if (fs.existsSync(absPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch {
      existing = null;
    }
  }

  // Skip disk write when content, sourceHash, staleness, authority, and title are unchanged
  if (
    existing &&
    existing.contentHash === contentHash &&
    existing.sourceHash === effectiveSourceHash &&
    existing.stale === stale &&
    existing.authorityLevel === authorityLevel &&
    existing.title === title
  ) {
    return { record: existing, written: false, skippedUnchanged: true };
  }

  // Cap per-record version history to the 20 most recent snapshots
  const nextVersion = existing ? existing.version + 1 : 1;
  const history: MemoryVersionSnapshot[] = existing ? [...existing.history] : [];
  if (existing) {
    history.push({
      version: existing.version,
      contentHash: existing.contentHash,
      sourceHash: existing.sourceHash,
      updatedAt: existing.updatedAt,
      updatedBy: existing.createdBy,
    });
    if (history.length > 20) history.splice(0, history.length - 20);
  }

  const record: MemoryRecord = {
    id,
    conversationId,
    pipelineRunId: pipelineRunId || existing?.pipelineRunId,
    namespace,
    key,
    title,
    content,
    summary: params.summary || compactSummaryFromContent(content),
    sourceKind,
    sourceId,
    sourceHash: effectiveSourceHash,
    contentHash,
    version: nextVersion,
    stageName: stageName || existing?.stageName,
    authorityLevel,
    tags: Array.from(new Set(tags.map((t) => t.trim()).filter(Boolean))),
    stale,
    staleReason: stale ? staleReason : undefined,
    createdBy: actor,
    updatedAt: nowIso,
    history,
  };

  atomicWriteFile(absPath, JSON.stringify(record, null, 2));
  getRecordCache().set(`${conversationId}:${record.id}:${record.contentHash}`, record);

  const { entries, manifest, tokenIndex } = loadProjectMemoryIndex(conversationId);
  const nextEntries = entries.filter((e) => e.id !== id);
  nextEntries.push(toIndexEntry(record, relPath));
  const nextTokenIndex = updateTokenIndexForRecord(
    tokenIndex,
    id,
    tokenizeForMemoryIndex(`${key} ${title} ${tags.join(' ')} ${content.slice(0, 6000)}`)
  );
  persistIndexAndManifest({
    conversationId,
    pipelineRunId: record.pipelineRunId,
    entries: nextEntries,
    prevRevision: manifest.indexRevision,
    tokenIndex: nextTokenIndex,
  });

  try {
    enforceSsdStorageBudget({ protectConversationId: conversationId });
  } catch {}

  return { record, written: true, skippedUnchanged: false };
}

/**
 * Reads an SSD memory record by exact key or id, cross-verifying freshness against live VFS when applicable.
 */
export async function readMemoryRecord(params: {
  conversationId: string;
  key?: string;
  id?: string;
}): Promise<MemoryRecord | null> {
  const { conversationId, key, id } = params;
  const { entries } = loadProjectMemoryIndex(conversationId);
  const entry = entries.find(
    (e) => (id && e.id === id) || (key && (e.key === key || e.key.toLowerCase() === key.toLowerCase()))
  );
  if (!entry) return null;

  const convDir = resolveConversationMemoryDir(conversationId);
  let record = readRecordWithCache(conversationId, convDir, entry);
  if (!record) return null;

  // Freshness check against authoritative VFS content hash for VFS-backed entries
  if ((record.sourceKind === 'VFS_FILE' || record.sourceKind === 'ARTIFACT') && record.sourceId) {
    const vfsMap = await readVirtualFilesBatch(conversationId, [record.sourceId]).catch(
      () => new Map<string, string>()
    );
    const liveContent = vfsMap.get(record.sourceId);
    if (liveContent !== undefined) {
      const liveHash = createContentHash(liveContent);
      if (liveHash !== record.sourceHash && !record.stale) {
        record = {
          ...record,
          stale: true,
          staleReason: `Source hash drifted (memory=${record.sourceHash.slice(0, 8)}, live=${liveHash.slice(0, 8)})`,
        };
      }
    }
  }

  return record;
}

/**
 * Marks SSD memory records referencing a modified source path or id as stale immediately.
 */
export function markMemoryStaleBySource(params: {
  conversationId: string;
  sourceId: string;
  reason?: string;
}): number {
  const { conversationId, sourceId } = params;
  const normTarget = normalizeProjectPath(sourceId).toLowerCase();
  const convDir = resolveConversationMemoryDir(conversationId);
  const { entries, manifest } = loadProjectMemoryIndex(conversationId);

  let updatedCount = 0;
  const nextEntries: MemoryIndexEntry[] = [];

  for (const entry of entries) {
    const matches =
      entry.sourceId.toLowerCase() === normTarget || entry.key.toLowerCase() === normTarget;
    if (matches && !entry.stale) {
      const reason = params.reason || `Authoritative source "${sourceId}" changed.`;
      const nextEntry: MemoryIndexEntry = { ...entry, stale: true, staleReason: reason };
      nextEntries.push(nextEntry);
      updatedCount++;

      const absPath = path.resolve(convDir, entry.recordPath);
      if (absPath.startsWith(convDir + path.sep) && fs.existsSync(absPath)) {
        try {
          const rec: MemoryRecord = JSON.parse(fs.readFileSync(absPath, 'utf8'));
          rec.stale = true;
          rec.staleReason = reason;
          atomicWriteFile(absPath, JSON.stringify(rec, null, 2));
        } catch {}
      }
    } else {
      nextEntries.push(entry);
    }
  }

  if (updatedCount > 0) {
    persistIndexAndManifest({
      conversationId,
      pipelineRunId: manifest.pipelineRunId,
      entries: nextEntries,
      prevRevision: manifest.indexRevision,
    });
  }

  return updatedCount;
}

/**
 * Cascade-invalidates SSD memory entries (DERIVED_NOTE, findings, descendant artifacts, continuity notes)
 * whenever an authoritative upstream artifact is committed with a new contentHash.
 */
export function cascadeInvalidateSupersededArtifact(params: {
  conversationId: string;
  sourceId: string;
  newHash: string;
  descendantSourceIds?: string[];
  reason?: string;
}): number {
  const { conversationId, sourceId, newHash, descendantSourceIds = [] } = params;
  const normTarget = normalizeProjectPath(sourceId).toLowerCase();
  const normDescendants = new Set(descendantSourceIds.map((p) => normalizeProjectPath(p).toLowerCase()));
  const convDir = resolveConversationMemoryDir(conversationId);
  const { entries, manifest } = loadProjectMemoryIndex(conversationId);

  let updatedCount = 0;
  const nextEntries: MemoryIndexEntry[] = [];

  for (const entry of entries) {
    const normEntrySource = normalizeProjectPath(entry.sourceId || '').toLowerCase();
    const normEntryKey = (entry.key || '').toLowerCase();
    const isDirectMatch = normEntrySource === normTarget || normEntryKey === normTarget;
    const isDerivedMatch =
      entry.authorityLevel === 'DERIVED_NOTE' &&
      (entry.title.toLowerCase().includes(normTarget) ||
        entry.tags.some(
          (t) => t.toLowerCase() === `source:${normTarget}` || t.toLowerCase() === `depends:${normTarget}`
        ));
    const isDescendantFindingOrArtifact =
      normDescendants.has(normEntrySource) ||
      (entry.namespace === 'finding' &&
        (isDirectMatch || normDescendants.has(normEntrySource) || entry.title.toLowerCase().includes(normTarget)));

    const hashSuperseded = entry.sourceHash !== newHash;
    const shouldMarkStale = (isDirectMatch || isDerivedMatch || isDescendantFindingOrArtifact) && hashSuperseded;

    if (shouldMarkStale && !entry.stale) {
      const reason =
        params.reason ||
        `Upstream artifact "${sourceId}" superseded (hash ${newHash.slice(0, 8)}).`;
      nextEntries.push({ ...entry, stale: true, staleReason: reason });
      updatedCount++;

      const absPath = path.resolve(convDir, entry.recordPath);
      if (absPath.startsWith(convDir + path.sep) && fs.existsSync(absPath)) {
        try {
          const rec: MemoryRecord = JSON.parse(fs.readFileSync(absPath, 'utf8'));
          rec.stale = true;
          rec.staleReason = reason;
          atomicWriteFile(absPath, JSON.stringify(rec, null, 2));
        } catch {}
      }
    } else {
      nextEntries.push(entry);
    }
  }

  if (updatedCount > 0) {
    persistIndexAndManifest({
      conversationId,
      pipelineRunId: manifest.pipelineRunId,
      entries: nextEntries,
      prevRevision: manifest.indexRevision,
    });
  }

  return updatedCount;
}

/**
 * List metadata entries from SSD memory storage.
 */
export function listMemoryRecords(params: {
  conversationId: string;
  namespace?: MemoryNamespace;
  includeStale?: boolean;
  limit?: number;
}): { entries: MemoryIndexEntry[]; manifest: MemoryStorageManifest } {
  const { entries, manifest } = loadProjectMemoryIndex(params.conversationId);
  const limit = Math.max(1, Math.min(params.limit ?? 100, 300));
  const filtered = entries
    .filter((e) => (params.namespace ? e.namespace === params.namespace : true))
    .filter((e) => (params.includeStale ? true : !e.stale))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);

  return { entries: filtered, manifest };
}

/**
 * Structured deterministic query across SSD memory metadata.
 */
export function queryMemoryRecords(params: {
  conversationId: string;
  namespace?: MemoryNamespace;
  stageName?: string;
  authorityLevel?: MemoryAuthorityLevel;
  tag?: string;
  includeStale?: boolean;
  limit?: number;
}): MemoryIndexEntry[] {
  const { entries } = loadProjectMemoryIndex(params.conversationId);
  const limit = Math.max(1, Math.min(params.limit ?? 50, 200));

  return entries
    .filter((e) => (params.namespace ? e.namespace === params.namespace : true))
    .filter((e) => (params.stageName ? e.stageName?.toLowerCase() === params.stageName.toLowerCase() : true))
    .filter((e) => (params.authorityLevel ? e.authorityLevel === params.authorityLevel : true))
    .filter((e) =>
      params.tag ? e.tags.some((t) => t.toLowerCase() === params.tag!.toLowerCase()) : true
    )
    .filter((e) => (params.includeStale ? true : !e.stale))
    .slice(0, limit);
}

/**
 * Ranked multi-term full-text search across SSD memory records.
 */
export async function searchMemoryRecords(params: {
  conversationId: string;
  query: string;
  namespace?: MemoryNamespace;
  includeStale?: boolean;
  limit?: number;
}): Promise<MemorySearchHit[]> {
  const terms = String(params.query || '')
    .toLowerCase()
    .split(/[^a-z0-9_.\-/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  if (terms.length === 0) return [];

  const convDir = resolveConversationMemoryDir(params.conversationId);
  const { entries, tokenIndex } = loadProjectMemoryIndex(params.conversationId);
  const baseCandidates = entries
    .filter((e) => (params.namespace ? e.namespace === params.namespace : true))
    .filter((e) => (params.includeStale ? true : !e.stale));

  // Fast O(matching postings) candidate narrowing using persistent inverted token-index.json
  const postedIds = new Set<string>();
  for (const term of terms) {
    const ids = tokenIndex[term];
    if (Array.isArray(ids)) {
      for (const id of ids) postedIds.add(id);
    }
  }
  const narrowed =
    postedIds.size > 0
      ? baseCandidates.filter((e) => postedIds.has(e.id))
      : baseCandidates;
  const candidates = narrowed.length > 0 ? narrowed : baseCandidates;

  const hits: MemorySearchHit[] = [];

  for (const entry of candidates) {
    let score = 0;
    const keyLower = entry.key.toLowerCase();
    const titleLower = entry.title.toLowerCase();
    const tagsLower = entry.tags.join(' ').toLowerCase();
    const summaryLower = entry.summary.toLowerCase();

    for (const term of terms) {
      if (keyLower.includes(term)) score += 6;
      if (titleLower.includes(term)) score += 4;
      if (tagsLower.includes(term)) score += 3;
      if (summaryLower.includes(term)) score += 2;
    }

    const rec = readRecordWithCache(params.conversationId, convDir, entry);
    const content = rec?.content || '';

    const contentLower = content.toLowerCase();
    let bestSnippet = entry.summary;

    for (const term of terms) {
      const idx = contentLower.indexOf(term);
      if (idx !== -1) {
        score += 3;
        const start = Math.max(0, idx - 80);
        const end = Math.min(content.length, idx + 160);
        bestSnippet = content.slice(start, end).replace(/\s+/g, ' ').trim();
      }
    }

    if (score > 0) {
      hits.push({ entry, score, snippet: bestSnippet });
    }
  }

  const limit = Math.max(1, Math.min(params.limit ?? 10, 50));
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Line-level literal / safe-regex grep across SSD memory record contents (using bounded content cache).
 */
export async function grepMemoryRecords(params: {
  conversationId: string;
  pattern: string;
  namespace?: MemoryNamespace;
  caseSensitive?: boolean;
  includeStale?: boolean;
  limit?: number;
}): Promise<MemoryGrepMatch[]> {
  const rawPattern = String(params.pattern || '').trim();
  if (!rawPattern) return [];
  if (rawPattern.length > 200) {
    throw new Error('Memory grep pattern exceeds 200-character safety limit.');
  }

  let regex: RegExp | null = null;
  try {
    regex = new RegExp(rawPattern, params.caseSensitive ? '' : 'i');
  } catch {
    regex = null;
  }

  const needle = params.caseSensitive ? rawPattern : rawPattern.toLowerCase();
  const convDir = resolveConversationMemoryDir(params.conversationId);
  const { entries } = loadProjectMemoryIndex(params.conversationId);
  const candidates = entries
    .filter((e) => (params.namespace ? e.namespace === params.namespace : true))
    .filter((e) => (params.includeStale ? true : !e.stale));

  const limit = Math.max(1, Math.min(params.limit ?? 30, 100));
  const matches: MemoryGrepMatch[] = [];

  for (const entry of candidates) {
    if (matches.length >= limit) break;
    const rec = readRecordWithCache(params.conversationId, convDir, entry);
    if (!rec?.content) continue;
    const content = rec.content;

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const matched = regex
        ? regex.test(lineText)
        : (params.caseSensitive ? lineText : lineText.toLowerCase()).includes(needle);
      if (matched) {
        matches.push({
          key: entry.key,
          namespace: entry.namespace,
          authorityLevel: entry.authorityLevel,
          stale: entry.stale,
          lineNumber: i + 1,
          lineText: lineText.slice(0, 300),
        });
        if (matches.length >= limit) break;
      }
    }
  }

  return matches;
}

/**
 * Incrementally synchronizes authoritative VFS, ArtifactStore, Requirements, and Decisions
 * into SSD-backed Agent Memory Storage without duplicating authoritative ownership.
 */
export async function syncProjectMemoryFromAuthoritative(params: {
  conversationId: string;
  pipelineRunId?: string;
}): Promise<{ syncedCount: number; skippedUnchanged: number }> {
  const { conversationId, pipelineRunId } = params;

  const [vfsPaths, acceptedArtifacts, requirements] = await Promise.all([
    listVirtualFiles(conversationId).catch(() => [] as string[]),
    prisma.artifactVersion
      .findMany({
        where: {
          conversationId,
          ...(pipelineRunId ? { pipelineRunId } : {}),
          state: 'ACCEPTED',
        },
        orderBy: { version: 'desc' },
      })
      .catch(() => []),
    prisma.requirementTraceItem
      .findMany({
        where: { conversationId },
        orderBy: { reqCode: 'asc' },
      })
      .catch(() => []),
  ]);

  const allPaths = Array.from(
    new Set([
      ...vfsPaths,
      ...acceptedArtifacts.map((a) => a.filePath),
    ])
  );
  const vfsMap = await readVirtualFilesBatch(conversationId, allPaths).catch(
    () => new Map<string, string>()
  );

  let syncedCount = 0;
  let skippedUnchanged = 0;

  // 1. Accepted Artifacts (prefer VFS live bytes if present, else ArtifactVersion content)
  const seenArtifactPaths = new Set<string>();
  for (const art of acceptedArtifacts) {
    if (seenArtifactPaths.has(art.filePath)) continue;
    seenArtifactPaths.add(art.filePath);
    const live = vfsMap.get(art.filePath);
    const content = live !== undefined ? live : art.content;
    const res = writeMemoryRecord({
      conversationId,
      pipelineRunId: art.pipelineRunId || pipelineRunId,
      namespace: 'artifact',
      key: art.filePath,
      title: `Accepted Artifact: ${art.filePath}`,
      content,
      sourceKind: 'ARTIFACT',
      sourceId: art.filePath,
      sourceHash: createContentHash(content),
      stageName: art.stageName,
      authorityLevel: 'AUTHORITATIVE_REF',
      tags: ['artifact', art.stageName.toLowerCase()],
      actor: 'ARTIFACT_STORE',
    });
    if (res.written) syncedCount++;
    else skippedUnchanged++;
  }

  // 2. Workspace source files (non-control-plane files from VFS)
  for (const fp of vfsPaths) {
    const norm = normalizeProjectPath(fp);
    if (isControlPlaneArtifact(norm)) continue;
    const content = vfsMap.get(fp);
    if (content === undefined) continue;
    const ext = path.extname(norm).replace(/^\./, '') || 'text';
    const res = writeMemoryRecord({
      conversationId,
      pipelineRunId,
      namespace: 'workspace',
      key: norm,
      title: `Workspace File: ${norm}`,
      content,
      sourceKind: 'VFS_FILE',
      sourceId: fp,
      sourceHash: createContentHash(content),
      authorityLevel: 'AUTHORITATIVE_REF',
      tags: ['code', ext],
      actor: 'VFS_SYNC',
    });
    if (res.written) syncedCount++;
    else skippedUnchanged++;
  }

  // 3. Canonical Requirements Snapshot
  if (requirements.length > 0) {
    const reqDoc = requirements
      .map(
        (r) =>
          `- [${r.reqCode} | ${r.category} | ${r.priority} | status=${r.status}] ${r.originalRequirement}`
      )
      .join('\n');
    const res = writeMemoryRecord({
      conversationId,
      pipelineRunId,
      namespace: 'knowledge',
      key: 'canonical-requirements',
      title: 'Canonical Project Requirements',
      content: reqDoc,
      sourceKind: 'REQUIREMENT',
      sourceId: 'canonical-requirements',
      sourceHash: createContentHash(reqDoc),
      authorityLevel: 'AUTHORITATIVE_REF',
      tags: ['requirements', 'contracts'],
      actor: 'SYSTEM_SYNC',
    });
    if (res.written) syncedCount++;
    else skippedUnchanged++;
  }

  return { syncedCount, skippedUnchanged };
}

/**
 * Selective retrieval helper for injecting high-signal SSD memory snippets into agent prompts (Subcomponent D).
 */
export async function retrieveRelevantSsdMemoryBlock(params: {
  conversationId: string;
  pipelineRunId?: string;
  agentName: string;
  assignment: string;
  targetFile?: string;
  limit?: number;
}): Promise<{ block: string; matchedKeys: string[] }> {
  await syncProjectMemoryFromAuthoritative({
    conversationId: params.conversationId,
    pipelineRunId: params.pipelineRunId,
  }).catch(() => ({ syncedCount: 0, skippedUnchanged: 0 }));

  const searchTerms = [params.assignment, params.targetFile || '', params.agentName]
    .filter(Boolean)
    .join(' ');
  const hits = await searchMemoryRecords({
    conversationId: params.conversationId,
    query: searchTerms,
    includeStale: false,
    limit: params.limit ?? 5,
  }).catch(() => [] as MemorySearchHit[]);

  // Exclude raw workspace/artifact duplicates (already injected deterministically in P2/P3/P4);
  // also exclude stale and UNTRUSTED_DISCUSSION entries from EXECUTION prompts.
  const filtered = hits.filter(
    (h) =>
      !h.entry.stale &&
      h.entry.authorityLevel !== 'UNTRUSTED_DISCUSSION' &&
      (h.entry.namespace === 'knowledge' ||
        h.entry.namespace === 'finding' ||
        (h.entry.namespace === 'decision' && h.entry.authorityLevel === 'COMMITTED_DECISION'))
  );

  if (filtered.length === 0) {
    return { block: '', matchedKeys: [] };
  }

  const lines = filtered.map(
    (h) =>
      `- [${h.entry.namespace.toUpperCase()} | ${h.entry.authorityLevel} | v${h.entry.version} | hash:${h.entry.sourceHash.slice(0, 8)}] ${h.entry.title}: ${h.snippet}`
  );

  return {
    block: `=== PERSISTENT AGENT MEMORY (SSD INDEX) ===\n${lines.join('\n')}`,
    matchedKeys: filtered.map((h) => h.entry.key),
  };
}

/**
 * SSD Persistence for AgentContinuityState (survives server restarts).
 *
 * @param params - Conversation, pipeline run, agent name, and JSON-serializable state.
 */
export function saveContinuityToSsd(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  state: unknown;
}): void {
  const convDir = resolveConversationMemoryDir(params.conversationId);
  const safeRun = String(params.pipelineRunId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const safeAgent = String(params.agentName).replace(/[^A-Za-z0-9_-]/g, '_');
  const filePath = path.join(convDir, 'continuity', `${safeRun}__${safeAgent}.json`);
  atomicWriteFile(filePath, JSON.stringify(params.state, null, 2));
}

/**
 * Loads a previously persisted agent continuity snapshot from SSD.
 *
 * @param params - Conversation, pipeline run, and agent name.
 * @returns Deserialized continuity state, or `null` if absent or unreadable.
 */
export function loadContinuityFromSsd<T>(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
}): T | null {
  try {
    const convDir = resolveConversationMemoryDir(params.conversationId);
    const safeRun = String(params.pipelineRunId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
    const safeAgent = String(params.agentName).replace(/[^A-Za-z0-9_-]/g, '_');
    const filePath = path.join(convDir, 'continuity', `${safeRun}__${safeAgent}.json`);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Deletes persisted continuity state for a specific `(pipelineRunId, agentName)` or all continuity files.
 *
 * @param params - Conversation ID and optional run/agent scope.
 */
export function deleteContinuityFromSsd(params: {
  conversationId: string;
  pipelineRunId?: string;
  agentName?: string;
}): void {
  try {
    const convDir = resolveConversationMemoryDir(params.conversationId);
    const dir = path.join(convDir, 'continuity');
    if (!fs.existsSync(dir)) return;
    if (params.pipelineRunId && params.agentName) {
      const safeRun = String(params.pipelineRunId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
      const safeAgent = String(params.agentName).replace(/[^A-Za-z0-9_-]/g, '_');
      const target = path.join(dir, `${safeRun}__${safeAgent}.json`);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      return;
    }
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith('.json')) {
        fs.unlinkSync(path.join(dir, file));
      }
    }
  } catch {}
}

/** Stages whose accepted reports contain actionable findings indexed into `finding` memory. */
const FINDING_STAGES = new Set(['Security', 'Reviewer', 'Debugger', 'Tester']);

/**
 * Automatically extracts concise actionable findings/issues/fixes from accepted stage reports
 * (Security, Reviewer, Debugger, Tester) and persists them into SSD `finding` memory.
 */
export function extractAndPersistStageFindings(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  sourceId: string;
  content: string;
}): boolean {
  if (!FINDING_STAGES.has(params.stageName)) return false;
  const trimmed = String(params.content || '').trim();
  if (!trimmed) return false;

  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        /^[-*]\s+/.test(l) ||
        /\b(?:error|fail|vulnerable|critical|warning|fix|patch|missing|mismatch|score)\b/i.test(l)
    )
    .slice(0, 18);

  const summaryContent = lines.length > 0 ? lines.join('\n') : trimmed.slice(0, 1200);
  const res = writeMemoryRecord({
    conversationId: params.conversationId,
    pipelineRunId: params.pipelineRunId,
    namespace: 'finding',
    key: `finding:${params.stageName.toLowerCase()}`,
    title: `${params.stageName} Findings (${params.sourceId})`,
    content: summaryContent,
    sourceKind: 'ARTIFACT',
    sourceId: params.sourceId,
    sourceHash: createContentHash(trimmed),
    stageName: params.stageName,
    authorityLevel: 'AUTHORITATIVE_REF',
    tags: ['finding', params.stageName.toLowerCase()],
    actor: 'ARTIFACT_STORE',
  });
  return res.written;
}

// Subscribe once to VFS mutations so modified files immediately mark SSD memory entries stale
if (!globalMemoryCache.__autocoderSsdMemoryVfsHook) {
  globalMemoryCache.__autocoderSsdMemoryVfsHook = true;
  onVfsFileMutated((conversationId, filePath) => {
    try {
      markMemoryStaleBySource({
        conversationId,
        sourceId: filePath,
        reason: `VFS file "${filePath}" mutated.`,
      });
    } catch {}
  });
}
