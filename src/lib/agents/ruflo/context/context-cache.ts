/**
 * @file Two-layer deterministic context cache (Layer A retrieval + Layer B compiled pack)
 * backed by L1 in-memory maps and L2 persistent SSD cache with dependency-aware invalidation.
 */
import crypto from 'crypto';
import type { ContextSourceRef } from './context-types';
import type { InteractionMode } from '../continuity/agent-continuity';
import { getPerformanceConfig } from '../runtime/perf-config';
import {
  getSsdCacheEntry,
  invalidateSsdCacheEntries,
  putSsdCacheEntry,
} from '../cache/ssd-cache-manager';
import { registerProjectPurgeListener } from '../project-cleanup-hooks';

/** Version tag for retrieval logic; bumped to invalidate stale Layer A/B keys on algorithm changes. */
export const RETRIEVAL_ALGORITHM_VERSION = '2.0.0';
/** Version tag for context compilation/packing; bumped when assembly structure changes. */
export const CONTEXT_BUILDER_VERSION = '2.0.0';

/**
 * Exhaustive set of inputs folded into the SHA-256 context cache key.
 */
export interface ContextCacheKeyInputs {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode: InteractionMode;
  stageName?: string;
  assignmentHash: string;
  workspaceSnapshotHash: string;
  contractFingerprint: string;
  artifactHashes: Record<string, string>;
  systemPromptVersion: string;
  agentConfigVersion: string;
  retrievalVersion: string;
  compilerVersion: string;
  tokenizerVersion: string;
  maxInputTokens: number;
  scopeHash: string;
  toolResultVersion: string;
}

/**
 * Layer A cache entry holding retrieved VFS contents and source references prior to token packing.
 */
export interface RetrievalCacheEntry {
  key: string;
  conversationId: string;
  pipelineRunId: string;
  scopeHash: string;
  sourceRefs: ContextSourceRef[];
  artifactContents: Record<string, string>;
  dependsOnPaths: Set<string>;
  createdAt: number;
  ttlMs: number;
}

/**
 * Layer B cache entry holding the final packed system/user context strings and provenance metadata.
 */
export interface ContextPackCacheEntry {
  key: string;
  conversationId: string;
  pipelineRunId: string;
  mode: InteractionMode;
  scopeHash: string;
  systemContext: string;
  userContext: string;
  sourceRefs: ContextSourceRef[];
  contextHash: string;
  estimatedInputTokens: number;
  dependsOnPaths: Set<string>;
  systemPromptVersion: string;
  maxInputTokens: number;
  toolResultVersion: string;
  createdAt: number;
  lastAccessedAt: number;
  ttlMs: number;
}

/** Process-global cache and telemetry store shared across module reloads. */
const globalLayeredCache = global as unknown as {
  __autocoderRetrievalCache?: Map<string, RetrievalCacheEntry>;
  __autocoderPackCache?: Map<string, ContextPackCacheEntry>;
  __autocoderLayerCacheStats?: {
    retrievalHits: number;
    retrievalMisses: number;
    packHits: number;
    packMisses: number;
    invalidations: number;
  };
};

/** Returns the singleton L1 Layer A retrieval cache map. */
function getRetrievalCache() {
  if (!globalLayeredCache.__autocoderRetrievalCache) {
    globalLayeredCache.__autocoderRetrievalCache = new Map();
  }
  return globalLayeredCache.__autocoderRetrievalCache;
}

/** Returns the singleton L1 Layer B context-pack cache map. */
function getPackCache() {
  if (!globalLayeredCache.__autocoderPackCache) {
    globalLayeredCache.__autocoderPackCache = new Map();
  }
  return globalLayeredCache.__autocoderPackCache;
}

/** Returns the singleton hit/miss/invalidation counter object. */
function getStats() {
  if (!globalLayeredCache.__autocoderLayerCacheStats) {
    globalLayeredCache.__autocoderLayerCacheStats = {
      retrievalHits: 0,
      retrievalMisses: 0,
      packHits: 0,
      packMisses: 0,
      invalidations: 0,
    };
  }
  return globalLayeredCache.__autocoderLayerCacheStats;
}

/**
 * Section 11.1: Deterministic cryptographic hash key incorporating every factor
 * capable of changing the assembled context (prevents unstable serialization).
 */
export function computeDeterministicContextCacheKey(inputs: ContextCacheKeyInputs): string {
  const sortedArtifactKeys = Object.keys(inputs.artifactHashes).sort();
  const sortedArtifacts: Record<string, string> = {};
  for (const k of sortedArtifactKeys) sortedArtifacts[k] = inputs.artifactHashes[k];

  const canonical = JSON.stringify({
    conversationId: inputs.conversationId,
    pipelineRunId: inputs.pipelineRunId,
    agentName: inputs.agentName,
    mode: inputs.mode,
    stageName: inputs.stageName || '',
    assignmentHash: inputs.assignmentHash,
    workspaceSnapshotHash: inputs.workspaceSnapshotHash,
    contractFingerprint: inputs.contractFingerprint,
    artifactHashes: sortedArtifacts,
    systemPromptVersion: inputs.systemPromptVersion,
    agentConfigVersion: inputs.agentConfigVersion,
    retrievalVersion: inputs.retrievalVersion,
    compilerVersion: inputs.compilerVersion,
    tokenizerVersion: inputs.tokenizerVersion,
    maxInputTokens: inputs.maxInputTokens,
    scopeHash: inputs.scopeHash,
    toolResultVersion: inputs.toolResultVersion,
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Looks up a non-expired Layer A {@link RetrievalCacheEntry} in L1 memory.
 *
 * @param key - Deterministic cache key from {@link computeDeterministicContextCacheKey}.
 * @returns Cached retrieval entry, or `null` on miss/expiration.
 */
export function getCachedRetrieval(key: string): RetrievalCacheEntry | null {
  const cache = getRetrievalCache();
  const entry = cache.get(key);
  if (!entry || Date.now() - entry.createdAt >= entry.ttlMs) {
    if (entry) cache.delete(key);
    getStats().retrievalMisses++;
    return null;
  }
  getStats().retrievalHits++;
  return entry;
}

/**
 * Inserts a Layer A {@link RetrievalCacheEntry} into L1 memory, evicting the oldest FIFO key at capacity.
 *
 * @param entry - Retrieval snapshot to cache.
 * @param maxEntries - Maximum L1 entry count (default `128`).
 */
export function setCachedRetrieval(entry: RetrievalCacheEntry, maxEntries = 128): void {
  const cache = getRetrievalCache();
  if (cache.size >= maxEntries) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  cache.set(entry.key, entry);
}

/** JSON-serializable variant of {@link ContextPackCacheEntry} stored on SSD. */
interface SerializedContextPackCacheEntry
  extends Omit<ContextPackCacheEntry, 'dependsOnPaths'> {
  dependsOnPaths: string[];
}

/**
 * Looks up a compiled Layer B {@link ContextPackCacheEntry} in L1 memory with L2 SSD fallback,
 * verifying `conversationId`, `scopeHash`, and TTL freshness before returning.
 *
 * @param key - Deterministic cache key.
 * @param expectedConversationId - Active conversation scope for isolation.
 * @param expectedScopeHash - Active authorization scope hash.
 * @returns Rehydrated context pack entry, or `null`.
 */
export function getCachedContextPack(
  key: string,
  expectedConversationId: string,
  expectedScopeHash: string
): ContextPackCacheEntry | null {
  const cache = getPackCache();
  const entry = cache.get(key);
  if (
    !entry ||
    entry.conversationId !== expectedConversationId ||
    entry.scopeHash !== expectedScopeHash ||
    Date.now() - entry.createdAt >= entry.ttlMs
  ) {
    if (entry && Date.now() - entry.createdAt >= entry.ttlMs) cache.delete(key);

    // L2 Persistent 5 GB SSD fallback (survives L1 RAM evictions & server restarts)
    if (getPerformanceConfig().ssdCacheEnabled) {
      const ssdHit = getSsdCacheEntry<SerializedContextPackCacheEntry>({
        bucket: 'context-packs',
        key,
        conversationId: expectedConversationId,
        scopeHash: expectedScopeHash,
      });
      if (
        ssdHit &&
        ssdHit.conversationId === expectedConversationId &&
        ssdHit.scopeHash === expectedScopeHash &&
        Date.now() - ssdHit.createdAt < ssdHit.ttlMs
      ) {
        const rehydrated: ContextPackCacheEntry = {
          ...ssdHit,
          dependsOnPaths: new Set(ssdHit.dependsOnPaths || []),
          lastAccessedAt: Date.now(),
        };
        const maxL1 = getPerformanceConfig().cacheMaxEntries;
        while (cache.size >= maxL1) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
          else break;
        }
        cache.set(key, rehydrated);
        getStats().packHits++;
        return rehydrated;
      }
    }

    getStats().packMisses++;
    return null;
  }
  entry.lastAccessedAt = Date.now();
  getStats().packHits++;
  return entry;
}

/**
 * Stores a compiled Layer B {@link ContextPackCacheEntry} in L1 (evicting least-recently-accessed
 * entries when full) and mirrors it to the L2 SSD `context-packs` bucket if enabled.
 *
 * @param entry - Compiled context pack entry.
 * @param maxEntries - Maximum L1 pack cache capacity.
 */
export function setCachedContextPack(
  entry: ContextPackCacheEntry,
  maxEntries = getPerformanceConfig().cacheMaxEntries
): void {
  const cache = getPackCache();
  while (cache.size >= maxEntries) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of cache.entries()) {
      if (v.lastAccessedAt < oldestTs) {
        oldestTs = v.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) cache.delete(oldestKey);
    else break;
  }
  cache.set(entry.key, entry);

  if (getPerformanceConfig().ssdCacheEnabled) {
    const depPaths = Array.from(entry.dependsOnPaths || []);
    const serialized: SerializedContextPackCacheEntry = {
      ...entry,
      dependsOnPaths: depPaths,
    };
    putSsdCacheEntry({
      bucket: 'context-packs',
      key: entry.key,
      value: serialized,
      conversationId: entry.conversationId,
      scopeHash: entry.scopeHash,
      mode: entry.mode,
      dependsOnPaths: depPaths,
      ttlMs: entry.ttlMs,
    });
  }
}

/**
 * Dependency-aware invalidation across Retrieval & Pack caches.
 * A VFS/artifact mutation invalidates matching entries referencing that path.
 */
export function invalidateContextLayers(params: {
  conversationId: string;
  changedVfsPath?: string;
  changedArtifactPath?: string;
  changedToolResultOnly?: boolean;
}): number {
  const rCache = getRetrievalCache();
  const pCache = getPackCache();
  const stats = getStats();
  let removed = 0;

  const targetPathLower = (params.changedVfsPath || params.changedArtifactPath || '').toLowerCase();

  for (const [key, entry] of rCache.entries()) {
    if (entry.conversationId !== params.conversationId) continue;
    const hitPath = targetPathLower ? entry.dependsOnPaths.has(targetPathLower) : false;
    if (hitPath || !targetPathLower) {
      rCache.delete(key);
      removed++;
      stats.invalidations++;
    }
  }

  for (const [key, entry] of pCache.entries()) {
    if (entry.conversationId !== params.conversationId) continue;
    if (params.changedToolResultOnly) {
      if (entry.mode === 'EXECUTION') {
        pCache.delete(key);
        removed++;
        stats.invalidations++;
      }
      continue;
    }
    if (targetPathLower) {
      if (entry.dependsOnPaths.has(targetPathLower)) {
        pCache.delete(key);
        removed++;
        stats.invalidations++;
      }
      continue;
    }
    pCache.delete(key);
    removed++;
    stats.invalidations++;
  }

  // Mirror identical dependency-aware invalidation to L2 5 GB SSD context-packs
  if (getPerformanceConfig().ssdCacheEnabled) {
    let ssdRemoved = 0;
    if (params.changedToolResultOnly) {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
        predicate: (meta) => meta.mode === 'EXECUTION',
      });
    } else if (targetPathLower) {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
        predicate: (meta) => Boolean(meta.dependsOnPaths?.includes(targetPathLower)),
      });
    } else {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
      });
    }
    if (ssdRemoved > 0 && removed === 0) {
      stats.invalidations += ssdRemoved;
      removed += ssdRemoved;
    }
  }

  return removed;
}

/**
 * Returns live hit/miss/invalidation counters and current L1 retrieval/pack cache sizes.
 */
export function getContextCacheMetrics() {
  return {
    ...getStats(),
    retrievalCacheSize: getRetrievalCache().size,
    packCacheSize: getPackCache().size,
  };
}

/**
 * Clears only L1 in-memory caches while preserving L2 SSD entries (used in persistence tests).
 */
export function clearL1ContextCacheOnlyForTests(): void {
  getRetrievalCache().clear();
  getPackCache().clear();
}

/**
 * Clears L1 memory caches, L2 SSD `context-packs`, and resets cache telemetry counters.
 */
export function clearAllContextCaches(): void {
  getRetrievalCache().clear();
  getPackCache().clear();
  invalidateSsdCacheEntries({ bucket: 'context-packs' });
  globalLayeredCache.__autocoderLayerCacheStats = {
    retrievalHits: 0,
    retrievalMisses: 0,
    packHits: 0,
    packMisses: 0,
    invalidations: 0,
  };
}

registerProjectPurgeListener('context-cache', (conversationId) =>
  invalidateContextLayers({ conversationId })
);
