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

export const RETRIEVAL_ALGORITHM_VERSION = '2.0.0';
export const CONTEXT_BUILDER_VERSION = '2.0.0';

export interface ContextCacheKeyInputs {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode: InteractionMode;
  stageName?: string;
  threadId?: string;
  assignmentHash: string;
  workspaceSnapshotHash: string;
  contractFingerprint: string;
  decisionStateVersion: string;
  artifactHashes: Record<string, string>;
  threadVersion: string;
  systemPromptVersion: string;
  agentConfigVersion: string;
  retrievalVersion: string;
  compilerVersion: string;
  tokenizerVersion: string;
  maxInputTokens: number;
  scopeHash: string;
  toolResultVersion: string;
}

export interface RetrievalCacheEntry {
  key: string;
  conversationId: string;
  pipelineRunId: string;
  scopeHash: string;
  threadId?: string;
  sourceRefs: ContextSourceRef[];
  artifactContents: Record<string, string>;
  dependsOnPaths: Set<string>;
  createdAt: number;
  ttlMs: number;
}

export interface ContextPackCacheEntry {
  key: string;
  conversationId: string;
  pipelineRunId: string;
  mode: InteractionMode;
  threadId?: string;
  scopeHash: string;
  systemContext: string;
  userContext: string;
  sourceRefs: ContextSourceRef[];
  contextHash: string;
  estimatedInputTokens: number;
  dependsOnPaths: Set<string>;
  decisionStateVersion: string;
  threadVersion: string;
  systemPromptVersion: string;
  maxInputTokens: number;
  toolResultVersion: string;
  createdAt: number;
  lastAccessedAt: number;
  ttlMs: number;
}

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

function getRetrievalCache() {
  if (!globalLayeredCache.__autocoderRetrievalCache) {
    globalLayeredCache.__autocoderRetrievalCache = new Map();
  }
  return globalLayeredCache.__autocoderRetrievalCache;
}

function getPackCache() {
  if (!globalLayeredCache.__autocoderPackCache) {
    globalLayeredCache.__autocoderPackCache = new Map();
  }
  return globalLayeredCache.__autocoderPackCache;
}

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
    threadId: inputs.threadId || '',
    assignmentHash: inputs.assignmentHash,
    workspaceSnapshotHash: inputs.workspaceSnapshotHash,
    contractFingerprint: inputs.contractFingerprint,
    decisionStateVersion: inputs.decisionStateVersion,
    artifactHashes: sortedArtifacts,
    threadVersion: inputs.threadVersion,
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

export function setCachedRetrieval(entry: RetrievalCacheEntry, maxEntries = 128): void {
  const cache = getRetrievalCache();
  if (cache.size >= maxEntries) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  cache.set(entry.key, entry);
}

interface SerializedContextPackCacheEntry
  extends Omit<ContextPackCacheEntry, 'dependsOnPaths'> {
  dependsOnPaths: string[];
}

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
      threadId: entry.threadId,
      mode: entry.mode,
      dependsOnPaths: depPaths,
      ttlMs: entry.ttlMs,
    });
  }
}

/**
 * Section 11.2: Dependency-aware invalidation across Retrieval & Pack caches.
 * - An unrelated thread update ONLY invalidates COLLABORATION entries for that threadId.
 * - A VFS/artifact mutation ONLY invalidates entries referencing that path or all EXECUTION entries in that conversation.
 * - An execution-only tool change does NOT invalidate unrelated COLLABORATION contexts.
 */
export function invalidateContextLayers(params: {
  conversationId: string;
  changedVfsPath?: string;
  changedArtifactPath?: string;
  changedDecision?: boolean;
  changedThreadId?: string;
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
    const hitThread = params.changedThreadId ? entry.threadId === params.changedThreadId : false;
    if (hitPath || hitThread || params.changedDecision || !params.changedThreadId && !targetPathLower) {
      rCache.delete(key);
      removed++;
      stats.invalidations++;
    }
  }

  for (const [key, entry] of pCache.entries()) {
    if (entry.conversationId !== params.conversationId) continue;
    if (params.changedThreadId) {
      // Thread message ONLY invalidates COLLABORATION packs for that specific thread (never EXECUTION or other threads!)
      if (entry.mode === 'COLLABORATION' && entry.threadId === params.changedThreadId) {
        pCache.delete(key);
        removed++;
        stats.invalidations++;
      }
      continue;
    }
    if (params.changedToolResultOnly) {
      if (entry.mode === 'EXECUTION') {
        pCache.delete(key);
        removed++;
        stats.invalidations++;
      }
      continue;
    }
    if (params.changedDecision) {
      pCache.delete(key);
      removed++;
      stats.invalidations++;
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
    if (params.changedThreadId) {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
        threadId: params.changedThreadId,
        predicate: (meta) => meta.mode === 'COLLABORATION',
      });
    } else if (params.changedToolResultOnly) {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
        predicate: (meta) => meta.mode === 'EXECUTION',
      });
    } else if (params.changedDecision) {
      ssdRemoved = invalidateSsdCacheEntries({
        bucket: 'context-packs',
        conversationId: params.conversationId,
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

export function getContextCacheMetrics() {
  return {
    ...getStats(),
    retrievalCacheSize: getRetrievalCache().size,
    packCacheSize: getPackCache().size,
  };
}

export function clearL1ContextCacheOnlyForTests(): void {
  getRetrievalCache().clear();
  getPackCache().clear();
}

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
