/**
 * @file Disk-backed SSD cache manager with manifest tracking and LRU/TTL budget enforcement.
 * Stores context packs, AST summaries, LLM responses, and build caches under `_ssd_cache/`
 * with atomic writes, free-disk safety checks, and a configurable storage ceiling.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getPerformanceConfig } from '../runtime/perf-config';

/**
 * Logical partition bucket within `_ssd_cache`.
 */
export type SsdCacheBucket =
  | 'context-packs'
  | 'ast-summaries'
  | 'llm-responses'
  | 'build-cache';

/**
 * Default hard storage ceiling (5 GiB) across `_ssd_cache` and project memory directories.
 */
export const DEFAULT_SSD_MAX_BYTES = 5 * 1024 * 1024 * 1024; // Fixed 5 GB SSD budget

/**
 * Manifest index metadata for a single cached SSD entry.
 */
export interface SsdCacheEntryMeta {
  id: string;
  bucket: SsdCacheBucket;
  relPath: string;
  bytes: number;
  conversationId?: string;
  scopeHash?: string;
  mode?: string;
  dependsOnPaths?: string[];
  createdAt: number;
  lastAccessedAt: number;
  ttlMs: number;
}

/**
 * Persistent on-disk manifest structure tracking hit/miss/eviction counters and entry index.
 */
export interface SsdCacheManifest {
  schemaVersion: string;
  maxBytes: number;
  hitCount: number;
  missCount: number;
  evictedCount: number;
  evictedBytes: number;
  entries: Record<string, SsdCacheEntryMeta>;
}

/**
 * Serialized wrapper written to each individual SSD cache JSON file.
 */
export interface SsdCacheEnvelope<T> {
  id: string;
  bucket: SsdCacheBucket;
  conversationId?: string;
  scopeHash?: string;
  createdAt: number;
  ttlMs: number;
  value: T;
}

/**
 * Aggregate SSD storage usage and hit-rate metrics returned by {@link getSsdCacheStats}.
 */
export interface SsdCacheStats {
  memoryRootDir: string;
  usedBytes: number;
  ssdCacheBytes: number;
  projectMemoryBytes: number;
  maxBytes: number;
  maxMb: number;
  usedMb: number;
  usageRatio: number;
  entryCount: number;
  hitCount: number;
  missCount: number;
  hitRate: number;
  evictedCount: number;
  evictedBytes: number;
  buckets: Record<SsdCacheBucket, { count: number; bytes: number }>;
}

/** Current schema version for `manifest.json`. */
const MANIFEST_VERSION = '1.0.0';
/** Ordered list of all valid {@link SsdCacheBucket} partitions. */
const ALL_BUCKETS: SsdCacheBucket[] = [
  'context-packs',
  'ast-summaries',
  'llm-responses',
  'build-cache',
];

/** Process-global singleton holding in-memory manifest caches keyed by resolved root path. */
const globalSsdCache = global as unknown as {
  __autocoderSsdManifestByRoot?: Map<string, SsdCacheManifest>;
};

/**
 * Returns the process-wide map of loaded {@link SsdCacheManifest} instances keyed by root path.
 */
function getManifestMap(): Map<string, SsdCacheManifest> {
  if (!globalSsdCache.__autocoderSsdManifestByRoot) {
    globalSsdCache.__autocoderSsdManifestByRoot = new Map();
  }
  return globalSsdCache.__autocoderSsdManifestByRoot;
}

/**
 * Resolves and ensures the existence of the SSD memory root directory, returning its realpath.
 *
 * @param overrideDir - Optional explicit directory override (used in tests).
 * @returns Canonicalized filesystem path to the SSD memory root.
 */
export function resolveSsdRootDir(overrideDir?: string): string {
  const configured = overrideDir?.trim() || process.env.AUTOCODER_MEMORY_DIR?.trim();
  const base = configured ? path.resolve(configured) : path.join(process.cwd(), 'agent-memory');
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return fs.realpathSync(base);
}

/**
 * Resolves the effective SSD byte budget from explicit override, `AUTOCODER_SSD_MAX_BYTES`,
 * or runtime performance configuration.
 *
 * @param overrideMaxBytes - Optional explicit byte ceiling (>= 1024).
 * @returns Maximum allowed SSD cache bytes.
 */
export function resolveSsdMaxBytes(overrideMaxBytes?: number): number {
  if (typeof overrideMaxBytes === 'number' && Number.isFinite(overrideMaxBytes) && overrideMaxBytes >= 1024) {
    return Math.floor(overrideMaxBytes);
  }
  if (process.env.AUTOCODER_SSD_MAX_BYTES) {
    const parsed = parseInt(process.env.AUTOCODER_SSD_MAX_BYTES, 10);
    if (Number.isFinite(parsed) && parsed >= 1024) return parsed;
  }
  const cfgMb = getPerformanceConfig().ssdCacheMaxMb;
  return Math.max(64, cfgMb) * 1024 * 1024;
}

/**
 * Ensures and returns the `_ssd_cache` subdirectory inside `memoryRoot`.
 */
function resolveCacheBaseDir(memoryRoot: string): string {
  const dir = path.join(memoryRoot, '_ssd_cache');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Computes a deterministic SHA-256 entry ID scoped to `(bucket, key)`.
 */
function hashCacheKey(bucket: SsdCacheBucket, key: string): string {
  return crypto.createHash('sha256').update(`${bucket}::${key}`).digest('hex');
}

/**
 * Atomically writes `content` to `filePath` via a unique sibling temp file + `renameSync`.
 */
function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Loads (or initializes) the in-memory and on-disk {@link SsdCacheManifest} for `memoryRoot`.
 */
function loadManifest(memoryRoot: string): SsdCacheManifest {
  const map = getManifestMap();
  const existing = map.get(memoryRoot);
  if (existing) return existing;

  const cacheDir = resolveCacheBaseDir(memoryRoot);
  const manifestPath = path.join(cacheDir, 'manifest.json');
  const maxBytes = resolveSsdMaxBytes();

  let loaded: SsdCacheManifest = {
    schemaVersion: MANIFEST_VERSION,
    maxBytes,
    hitCount: 0,
    missCount: 0,
    evictedCount: 0,
    evictedBytes: 0,
    entries: {},
  };

  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<SsdCacheManifest>;
      if (parsed && parsed.entries && typeof parsed.entries === 'object') {
        loaded = {
          schemaVersion: parsed.schemaVersion || MANIFEST_VERSION,
          maxBytes,
          hitCount: Number(parsed.hitCount || 0),
          missCount: Number(parsed.missCount || 0),
          evictedCount: Number(parsed.evictedCount || 0),
          evictedBytes: Number(parsed.evictedBytes || 0),
          entries: parsed.entries,
        };
      }
    } catch {
      // Rebuild clean manifest if unreadable
    }
  }

  map.set(memoryRoot, loaded);
  return loaded;
}

/**
 * Persists the updated {@link SsdCacheManifest} atomically to `manifest.json`.
 */
function saveManifest(memoryRoot: string, manifest: SsdCacheManifest): void {
  const cacheDir = resolveCacheBaseDir(memoryRoot);
  const manifestPath = path.join(cacheDir, 'manifest.json');
  atomicWrite(manifestPath, JSON.stringify(manifest));
}

/**
 * Recursively computes total file size in bytes under `dirPath` using an iterative stack.
 */
function computeDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) {
        stack.push(full);
      } else if (item.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {}
      }
    }
  }
  return total;
}

/**
 * Enforces the fixed 5 GB (or overridden maxBytes) SSD storage ceiling across both `_ssd_cache`
 * and per-project `agent-memory` records via deterministic expiration + LRU eviction.
 */
export function enforceSsdStorageBudget(params?: {
  memoryRootDir?: string;
  maxBytes?: number;
  incomingBytes?: number;
  protectConversationId?: string;
}): { evictedCount: number; evictedBytes: number; totalBytesAfter: number; maxBytes: number } {
  const root = resolveSsdRootDir(params?.memoryRootDir);
  const maxBytes = resolveSsdMaxBytes(params?.maxBytes);
  const incomingBytes = Math.max(0, params?.incomingBytes || 0);
  const cacheDir = resolveCacheBaseDir(root);
  const manifest = loadManifest(root);
  manifest.maxBytes = maxBytes;

  const now = Date.now();
  let evictedCount = 0;
  let evictedBytes = 0;

  // 1. Purge expired or missing cache files first
  for (const [id, meta] of Object.entries(manifest.entries)) {
    const absPath = path.resolve(cacheDir, meta.relPath);
    const expired = meta.ttlMs > 0 && now - meta.createdAt >= meta.ttlMs;
    const missing = !fs.existsSync(absPath);
    if (expired || missing) {
      if (fs.existsSync(absPath)) {
        try {
          fs.unlinkSync(absPath);
        } catch {}
      }
      delete manifest.entries[id];
      if (expired) {
        evictedCount++;
        evictedBytes += meta.bytes;
      }
    }
  }

  let ssdCacheBytes = Object.values(manifest.entries).reduce((s, e) => s + e.bytes, 0);
  let projectMemoryBytes = 0;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '_ssd_cache') continue;
      projectMemoryBytes += computeDirectorySizeBytes(path.join(root, entry.name));
    }
  } catch {}

  let totalBytes = ssdCacheBytes + projectMemoryBytes;
  const highWatermark = totalBytes + incomingBytes > maxBytes;

  if (highWatermark) {
    // Trim down to 85% of quota (minus incoming) to prevent constant eviction churn
    const targetBudget = Math.max(0, Math.floor(maxBytes * 0.85) - incomingBytes);

    // 2. Evict LRU cache entries from _ssd_cache oldest-accessed first
    const sorted = Object.values(manifest.entries).sort(
      (a, b) => a.lastAccessedAt - b.lastAccessedAt
    );
    for (const meta of sorted) {
      if (totalBytes + incomingBytes <= maxBytes && totalBytes <= targetBudget) break;
      const absPath = path.resolve(cacheDir, meta.relPath);
      if (fs.existsSync(absPath)) {
        try {
          fs.unlinkSync(absPath);
        } catch {}
      }
      delete manifest.entries[meta.id];
      ssdCacheBytes = Math.max(0, ssdCacheBytes - meta.bytes);
      totalBytes = ssdCacheBytes + projectMemoryBytes;
      evictedCount++;
      evictedBytes += meta.bytes;
    }

    // 3. Emergency cap enforcement across older cold project directories (never deleting active project)
    if (totalBytes + incomingBytes > maxBytes) {
      const convDirs: Array<{ name: string; fullPath: string; mtimeMs: number; bytes: number }> = [];
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name === '_ssd_cache') continue;
          if (params?.protectConversationId && entry.name === params.protectConversationId) continue;
          const fullPath = path.join(root, entry.name);
          const stat = fs.statSync(fullPath);
          convDirs.push({
            name: entry.name,
            fullPath,
            mtimeMs: stat.mtimeMs,
            bytes: computeDirectorySizeBytes(fullPath),
          });
        }
      } catch {}

      convDirs.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const dir of convDirs) {
        if (totalBytes + incomingBytes <= maxBytes) break;
        try {
          fs.rmSync(dir.fullPath, { recursive: true, force: true });
          projectMemoryBytes = Math.max(0, projectMemoryBytes - dir.bytes);
          totalBytes = ssdCacheBytes + projectMemoryBytes;
          evictedCount++;
          evictedBytes += dir.bytes;
        } catch {}
      }
    }
  }

  manifest.evictedCount += evictedCount;
  manifest.evictedBytes += evictedBytes;
  saveManifest(root, manifest);

  return {
    evictedCount,
    evictedBytes,
    totalBytesAfter: totalBytes,
    maxBytes,
  };
}

/**
 * Reads and validates a cached SSD entry, verifying conversationId/scopeHash match,
 * TTL freshness, and path containment within `_ssd_cache`.
 *
 * @param params - Bucket, lookup key, and optional isolation/root parameters.
 * @returns Deserialized cached value, or `null` on miss/expiration/corruption.
 */
export function getSsdCacheEntry<T>(params: {
  bucket: SsdCacheBucket;
  key: string;
  conversationId?: string;
  scopeHash?: string;
  memoryRootDir?: string;
}): T | null {
  if (!getPerformanceConfig().ssdCacheEnabled) return null;
  const root = resolveSsdRootDir(params.memoryRootDir);
  const cacheDir = resolveCacheBaseDir(root);
  const manifest = loadManifest(root);
  const id = hashCacheKey(params.bucket, params.key);
  const meta = manifest.entries[id];

  if (!meta) {
    manifest.missCount++;
    return null;
  }

  if (
    (params.conversationId && meta.conversationId && meta.conversationId !== params.conversationId) ||
    (params.scopeHash && meta.scopeHash && meta.scopeHash !== params.scopeHash) ||
    (meta.ttlMs > 0 && Date.now() - meta.createdAt >= meta.ttlMs)
  ) {
    const absPath = path.resolve(cacheDir, meta.relPath);
    if (fs.existsSync(absPath)) {
      try {
        fs.unlinkSync(absPath);
      } catch {}
    }
    delete manifest.entries[id];
    manifest.missCount++;
    saveManifest(root, manifest);
    return null;
  }

  const absPath = path.resolve(cacheDir, meta.relPath);
  if (!absPath.startsWith(cacheDir + path.sep) || !fs.existsSync(absPath)) {
    delete manifest.entries[id];
    manifest.missCount++;
    saveManifest(root, manifest);
    return null;
  }

  try {
    const envelope = JSON.parse(fs.readFileSync(absPath, 'utf8')) as SsdCacheEnvelope<T>;
    meta.lastAccessedAt = Date.now();
    manifest.hitCount++;
    return envelope.value;
  } catch {
    delete manifest.entries[id];
    manifest.missCount++;
    saveManifest(root, manifest);
    return null;
  }
}

/**
 * Writes a value to the SSD cache after checking single-entry size limits (<= 40% of budget
 * capped at 32 MiB), free-disk safety (>= 1 GiB), and enforcing {@link enforceSsdStorageBudget}.
 *
 * @param params - Bucket, key, payload value, metadata tags, TTL, and optional overrides.
 * @returns `true` if persisted; `false` if SSD caching is disabled or safety limits prevented write.
 */
export function putSsdCacheEntry<T>(params: {
  bucket: SsdCacheBucket;
  key: string;
  value: T;
  conversationId?: string;
  scopeHash?: string;
  mode?: string;
  dependsOnPaths?: string[];
  ttlMs?: number;
  memoryRootDir?: string;
  maxBytesOverride?: number;
}): boolean {
  if (!getPerformanceConfig().ssdCacheEnabled) return false;
  const root = resolveSsdRootDir(params.memoryRootDir);
  const cacheDir = resolveCacheBaseDir(root);
  const maxBytes = resolveSsdMaxBytes(params.maxBytesOverride);
  const id = hashCacheKey(params.bucket, params.key);
  const now = Date.now();
  const ttlMs = params.ttlMs ?? getPerformanceConfig().cacheTtlMs;

  const envelope: SsdCacheEnvelope<T> = {
    id,
    bucket: params.bucket,
    conversationId: params.conversationId,
    scopeHash: params.scopeHash,
    createdAt: now,
    ttlMs,
    value: params.value,
  };

  const payload = JSON.stringify(envelope);
  const byteSize = Buffer.byteLength(payload, 'utf8');
  const maxSingleEntryBytes = Math.min(32 * 1024 * 1024, Math.max(4096, Math.floor(maxBytes * 0.4)));
  if (byteSize > maxSingleEntryBytes) {
    return false;
  }

  const relPath = path.join(params.bucket, `${id}.json`);
  const absPath = path.resolve(cacheDir, relPath);
  if (!absPath.startsWith(cacheDir + path.sep)) return false;

  // Safety guard: never write SSD cache entries when real free disk space drops below 1 GB
  if (!params.maxBytesOverride) {
    try {
      const stat = (fs as unknown as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync?.(cacheDir);
      if (stat && Number(stat.bavail) * Number(stat.bsize) < 1024 * 1024 * 1024) {
        return false;
      }
    } catch {}
  }

  enforceSsdStorageBudget({
    memoryRootDir: root,
    maxBytes,
    incomingBytes: byteSize + 4096,
    protectConversationId: params.conversationId,
  });

  atomicWrite(absPath, payload);

  const manifest = loadManifest(root);
  manifest.maxBytes = maxBytes;
  manifest.entries[id] = {
    id,
    bucket: params.bucket,
    relPath,
    bytes: byteSize,
    conversationId: params.conversationId,
    scopeHash: params.scopeHash,
    mode: params.mode,
    dependsOnPaths: params.dependsOnPaths,
    createdAt: now,
    lastAccessedAt: now,
    ttlMs,
  };
  saveManifest(root, manifest);
  return true;
}

/**
 * Deletes SSD cache entries matching the supplied bucket, conversationId, and/or predicate.
 *
 * @param params - Filter criteria for selective cache invalidation.
 * @returns Number of entries removed.
 */
export function invalidateSsdCacheEntries(params: {
  bucket?: SsdCacheBucket;
  conversationId?: string;
  predicate?: (meta: SsdCacheEntryMeta) => boolean;
  memoryRootDir?: string;
}): number {
  const root = resolveSsdRootDir(params.memoryRootDir);
  const cacheDir = resolveCacheBaseDir(root);
  const manifest = loadManifest(root);
  let removed = 0;

  for (const [id, meta] of Object.entries(manifest.entries)) {
    if (params.bucket && meta.bucket !== params.bucket) continue;
    if (params.conversationId && meta.conversationId !== params.conversationId) continue;
    if (params.predicate && !params.predicate(meta)) continue;

    const absPath = path.resolve(cacheDir, meta.relPath);
    if (fs.existsSync(absPath)) {
      try {
        fs.unlinkSync(absPath);
      } catch {}
    }
    delete manifest.entries[id];
    removed++;
  }

  if (removed > 0) {
    saveManifest(root, manifest);
  }
  return removed;
}

/**
 * Computes live SSD cache storage utilization, hit-rate telemetry, and per-bucket breakdowns.
 *
 * @param overrideDir - Optional explicit SSD root directory.
 * @returns Current {@link SsdCacheStats} snapshot.
 */
export function getSsdCacheStats(overrideDir?: string): SsdCacheStats {
  const root = resolveSsdRootDir(overrideDir);
  const manifest = loadManifest(root);
  const maxBytes = resolveSsdMaxBytes();
  manifest.maxBytes = maxBytes;

  const buckets: Record<SsdCacheBucket, { count: number; bytes: number }> = {
    'context-packs': { count: 0, bytes: 0 },
    'ast-summaries': { count: 0, bytes: 0 },
    'llm-responses': { count: 0, bytes: 0 },
    'build-cache': { count: 0, bytes: 0 },
  };

  let ssdCacheBytes = 0;
  let entryCount = 0;
  for (const meta of Object.values(manifest.entries)) {
    if (ALL_BUCKETS.includes(meta.bucket)) {
      buckets[meta.bucket].count++;
      buckets[meta.bucket].bytes += meta.bytes;
    }
    ssdCacheBytes += meta.bytes;
    entryCount++;
  }

  let projectMemoryBytes = 0;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '_ssd_cache') continue;
      projectMemoryBytes += computeDirectorySizeBytes(path.join(root, entry.name));
    }
  } catch {}

  const usedBytes = ssdCacheBytes + projectMemoryBytes;
  const totalLookups = manifest.hitCount + manifest.missCount;

  return {
    memoryRootDir: root,
    usedBytes,
    ssdCacheBytes,
    projectMemoryBytes,
    maxBytes,
    maxMb: Math.round(maxBytes / (1024 * 1024)),
    usedMb: Number((usedBytes / (1024 * 1024)).toFixed(2)),
    usageRatio: maxBytes > 0 ? Number((usedBytes / maxBytes).toFixed(4)) : 0,
    entryCount,
    hitCount: manifest.hitCount,
    missCount: manifest.missCount,
    hitRate: totalLookups > 0 ? Number((manifest.hitCount / totalLookups).toFixed(3)) : 0,
    evictedCount: manifest.evictedCount,
    evictedBytes: manifest.evictedBytes,
    buckets,
  };
}

/**
 * Removes `_ssd_cache` on disk and clears the in-memory manifest entry for `overrideDir` (test helper).
 *
 * @param overrideDir - Optional explicit SSD root directory.
 */
export function clearSsdCacheForTests(overrideDir?: string): void {
  const root = resolveSsdRootDir(overrideDir);
  const cacheDir = path.join(root, '_ssd_cache');
  if (fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  getManifestMap().delete(root);
}
