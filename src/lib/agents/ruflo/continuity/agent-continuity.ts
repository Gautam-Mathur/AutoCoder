/**
 * @file Derived per-agent continuity state manager backed by L1 memory and SSD storage.
 * Tracks established facts and tracked source hashes, automatically rebuilding from
 * authoritative Prisma/VFS records whenever any tracked file mutates or drifts.
 */
import { prisma } from '../../../db';
import { createContentHash } from '../contracts/fingerprints';
import { readVirtualFilesBatch } from '../vfs';
import {
  deleteContinuityFromSsd,
  loadContinuityFromSsd,
  saveContinuityToSsd,
} from '../memory-storage';
import { registerProjectPurgeListener } from '../project-cleanup-hooks';

/** Execution interaction mode recorded in agent continuity snapshots. */
export type InteractionMode = 'EXECUTION';

/**
 * Single derived fact summarizing an accepted artifact or mandatory requirement.
 */
export interface EstablishedFactRef {
  statement: string;
  sourceArtifactId?: string;
  sourceFilePath?: string;
  sourceHash?: string;
  recordedAt: string;
}

/**
 * Per-(conversation, pipelineRun, agent) derived continuity snapshot.
 */
export interface AgentContinuityState {
  pipelineRunId: string;
  conversationId: string;
  agentName: string;
  version: number;
  currentObjective: string;
  currentAssignment: string;
  establishedFacts: EstablishedFactRef[];
  relevantArtifactIds: string[];
  sourceHashes: Record<string, string>;
  lastInteractionMode: InteractionMode;
  lastStage?: string;
  updatedAt: string;
}

/** Global singleton holding the in-memory L1 continuity map across reloads. */
const globalContinuity = global as unknown as {
  __autocoderContinuityStore?: Map<string, AgentContinuityState>;
};

/** Returns the singleton L1 continuity store map. */
function getStore(): Map<string, AgentContinuityState> {
  if (!globalContinuity.__autocoderContinuityStore) {
    globalContinuity.__autocoderContinuityStore = new Map();
  }
  return globalContinuity.__autocoderContinuityStore;
}

/** Builds the composite lookup key `(conversationId, pipelineRunId, agentName)`. */
function makeKey(conversationId: string, pipelineRunId: string, agentName: string): string {
  return `${conversationId}::${pipelineRunId || 'default'}::${agentName}`;
}

/** Saves `state` to L1 memory and best-effort mirrors it to SSD continuity storage. */
function persistContinuityState(key: string, state: AgentContinuityState): AgentContinuityState {
  getStore().set(key, state);
  try {
    saveContinuityToSsd({
      conversationId: state.conversationId,
      pipelineRunId: state.pipelineRunId,
      agentName: state.agentName,
      state,
    });
  } catch {}
  return state;
}

/**
 * Rebuilds an agent's continuity cleanly from authoritative DB & VFS records.
 * Derived continuity NEVER becomes an independent source of authority over VFS/Contracts.
 */
export async function rebuildAgentContinuityFromAuthoritative(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode?: InteractionMode;
  stageName?: string;
  assignment?: string;
}): Promise<AgentContinuityState> {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    mode = 'EXECUTION',
    stageName,
    assignment = '',
  } = params;

  const [conversation, artifacts, requirements] = await Promise.all([
    prisma.conversation
      .findUnique({ where: { id: conversationId }, select: { originalPrompt: true, currentStage: true } })
      .catch(() => null),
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
      .findMany({ where: { conversationId }, orderBy: { reqCode: 'asc' } })
      .catch(() => []),
  ]);

  const artifactPaths = artifacts.map((a) => a.filePath);
  const vfsMap = await readVirtualFilesBatch(conversationId, artifactPaths).catch(() => new Map<string, string>());

  const sourceHashes: Record<string, string> = {};
  const establishedFacts: EstablishedFactRef[] = [];
  const nowIso = new Date().toISOString();

  for (const art of artifacts) {
    const liveVfs = vfsMap.get(art.filePath);
    const activeHash = liveVfs !== undefined ? createContentHash(liveVfs) : art.contentHash;
    sourceHashes[`ARTIFACT:${art.filePath}`] = `${art.version}:${activeHash}`;
    establishedFacts.push({
      statement: `Accepted ${art.filePath} (v${art.version}, stage=${art.stageName})`,
      sourceArtifactId: art.id,
      sourceFilePath: art.filePath,
      sourceHash: activeHash,
      recordedAt: nowIso,
    });
  }

  for (const r of requirements) {
    if (['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(r.category.toUpperCase())) {
      establishedFacts.push({
        statement: `Req ${r.reqCode} (${r.category}): ${r.originalRequirement}`,
        sourceArtifactId: `REQ:${r.reqCode}`,
        sourceHash: `v${(r as { version?: number }).version || 1}`,
        recordedAt: nowIso,
      });
    }
  }

  const key = makeKey(conversationId, pipelineRunId, agentName);
  const prev = getStore().get(key);
  const nextState: AgentContinuityState = {
    pipelineRunId: pipelineRunId || 'default',
    conversationId,
    agentName,
    version: (prev?.version || 0) + 1,
    currentObjective: conversation?.originalPrompt || '',
    currentAssignment: assignment || prev?.currentAssignment || `${stageName || agentName} assignment`,
    establishedFacts,
    relevantArtifactIds: artifacts.map((a) => a.id),
    sourceHashes,
    lastInteractionMode: mode,
    lastStage: stageName || conversation?.currentStage || prev?.lastStage,
    updatedAt: nowIso,
  };

  return persistContinuityState(key, nextState);
}

/**
 * Retrieves cached continuity if all tracked source hashes remain fresh; otherwise rebuilds cleanly.
 */
export async function getOrRebuildAgentContinuity(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode?: InteractionMode;
  stageName?: string;
  assignment?: string;
}): Promise<AgentContinuityState> {
  const key = makeKey(params.conversationId, params.pipelineRunId, params.agentName);
  const existing =
    getStore().get(key) ||
    loadContinuityFromSsd<AgentContinuityState>({
      conversationId: params.conversationId,
      pipelineRunId: params.pipelineRunId,
      agentName: params.agentName,
    }) ||
    undefined;

  if (existing) {
    const trackedPaths = existing.establishedFacts
      .map((f) => f.sourceFilePath)
      .filter((p): p is string => Boolean(p));

    const applyUpdate = () =>
      persistContinuityState(key, {
        ...existing,
        lastInteractionMode: params.mode || existing.lastInteractionMode,
        lastStage: params.stageName || existing.lastStage,
        ...(params.assignment ? { currentAssignment: params.assignment } : {}),
      });

    if (trackedPaths.length === 0) {
      return applyUpdate();
    }

    // Compare tracked sourceFilePath hashes against live VFS content before reusing cached continuity
    const liveFiles = await readVirtualFilesBatch(params.conversationId, trackedPaths).catch(
      () => new Map<string, string>()
    );
    const stale = existing.establishedFacts.some((fact) => {
      if (!fact.sourceFilePath || !fact.sourceHash) return false;
      const liveContent = liveFiles.get(fact.sourceFilePath);
      if (liveContent === undefined) return true;
      return createContentHash(liveContent) !== fact.sourceHash;
    });

    if (!stale) {
      return applyUpdate();
    }
  }

  return rebuildAgentContinuityFromAuthoritative(params);
}

/**
 * Invalidates derived continuity entries matching a changed source artifact or file path.
 */
export function invalidateContinuityBySource(params: {
  conversationId: string;
  sourceFilePath?: string;
}): number {
  const store = getStore();
  let invalidated = 0;

  for (const [key, state] of store.entries()) {
    if (state.conversationId !== params.conversationId) continue;
    const normSourcePath = params.sourceFilePath?.toLowerCase();
    const matchesFile =
      Boolean(normSourcePath) &&
      (state.establishedFacts.some((f) => f.sourceFilePath?.toLowerCase() === normSourcePath) ||
        Object.keys(state.sourceHashes || {}).some((k) => k.toLowerCase() === normSourcePath));

    if (matchesFile || !params.sourceFilePath) {
      store.delete(key);
      deleteContinuityFromSsd({
        conversationId: params.conversationId,
        pipelineRunId: state.pipelineRunId,
        agentName: state.agentName,
      });
      invalidated++;
    }
  }
  return invalidated;
}

/**
 * Clears the in-memory L1 continuity store (test helper).
 */
export function clearContinuityStoreForTests(): void {
  getStore().clear();
}

// Purge derived continuity entries automatically when a project is cleaned up
registerProjectPurgeListener('agent-continuity', (conversationId) =>
  invalidateContinuityBySource({ conversationId })
);
