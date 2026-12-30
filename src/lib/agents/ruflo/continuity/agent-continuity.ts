import { prisma } from '../../../db';
import { createContentHash } from '../contracts/fingerprints';
import { readVirtualFilesBatch } from '../vfs';
import { updateDecisionStatus } from '../meeting-room/room-service';
import {
  deleteContinuityFromSsd,
  loadContinuityFromSsd,
  saveContinuityToSsd,
} from '../memory-storage';
import { registerProjectPurgeListener } from '../project-cleanup-hooks';

export type InteractionMode = 'EXECUTION' | 'COLLABORATION';

export interface EstablishedFactRef {
  statement: string;
  sourceArtifactId?: string;
  sourceFilePath?: string;
  sourceHash?: string;
  recordedAt: string;
}

export interface AgentContinuityState {
  pipelineRunId: string;
  conversationId: string;
  agentName: string;
  version: number;
  currentObjective: string;
  currentAssignment: string;
  establishedFacts: EstablishedFactRef[];
  acceptedDecisionIds: string[];
  committedDecisionIds: string[];
  rejectedDecisionIds: string[];
  unresolvedQuestionIds: string[];
  relevantArtifactIds: string[];
  recentMeetingMessageIds: string[];
  sourceHashes: Record<string, string>;
  lastInteractionMode: InteractionMode;
  lastStage?: string;
  updatedAt: string;
}

const globalContinuity = global as unknown as {
  __autocoderContinuityStore?: Map<string, AgentContinuityState>;
};

function getStore(): Map<string, AgentContinuityState> {
  if (!globalContinuity.__autocoderContinuityStore) {
    globalContinuity.__autocoderContinuityStore = new Map();
  }
  return globalContinuity.__autocoderContinuityStore;
}

function makeKey(conversationId: string, pipelineRunId: string, agentName: string): string {
  return `${conversationId}::${pipelineRunId || 'default'}::${agentName}`;
}

/**
 * Section 5.4: Rebuilds an agent's continuity cleanly from authoritative DB & VFS records.
 * Derived continuity NEVER becomes an independent source of authority over VFS/Contracts/Decisions.
 */
export async function rebuildAgentContinuityFromAuthoritative(params: {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode?: InteractionMode;
  stageName?: string;
  assignment?: string;
  threadId?: string;
}): Promise<AgentContinuityState> {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    mode = 'EXECUTION',
    stageName,
    assignment = '',
    threadId,
  } = params;

  const [conversation, artifacts, room, requirements, issues] = await Promise.all([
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
    prisma.meetingRoom
      .findFirst({
        where: { conversationId },
        orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
      })
      .catch(() => null),
    prisma.requirementTraceItem
      .findMany({ where: { conversationId }, orderBy: { reqCode: 'asc' } })
      .catch(() => []),
    prisma.collaborationIssue
      .findMany({
        where: { conversationId, status: { in: ['OPEN', 'CHALLENGED', 'BLOCKED'] } },
        take: 10,
      })
      .catch(() => []),
  ]);

  const [decisions, recentMsgs] = room
    ? await Promise.all([
        prisma.meetingDecisionRecord
          .findMany({ where: { roomId: room.id }, orderBy: { updatedAt: 'desc' } })
          .catch(() => []),
        prisma.meetingMessage
          .findMany({
            where: { roomId: room.id, ...(threadId ? { threadId } : {}) },
            orderBy: { createdAt: 'desc' },
            take: 10,
            select: { id: true },
          })
          .catch(() => []),
      ])
    : [[], []];

  // Cross-verify VFS hashes against current authoritative virtual workspace files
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

  const prev = getStore().get(makeKey(conversationId, pipelineRunId, agentName));
  const nextState: AgentContinuityState = {
    pipelineRunId: pipelineRunId || 'default',
    conversationId,
    agentName,
    version: (prev?.version || 0) + 1,
    currentObjective: conversation?.originalPrompt || '',
    currentAssignment: assignment || prev?.currentAssignment || `${stageName || agentName} assignment`,
    establishedFacts,
    acceptedDecisionIds: decisions.filter((d) => d.status === 'ACCEPTED').map((d) => d.id),
    committedDecisionIds: decisions.filter((d) => d.status === 'COMMITTED').map((d) => d.id),
    rejectedDecisionIds: decisions.filter((d) => d.status === 'REJECTED').map((d) => d.id),
    unresolvedQuestionIds: issues.map((i) => i.issueCode),
    relevantArtifactIds: artifacts.map((a) => a.id),
    recentMeetingMessageIds: recentMsgs.map((m) => m.id),
    sourceHashes,
    lastInteractionMode: mode,
    lastStage: stageName || conversation?.currentStage || prev?.lastStage,
    updatedAt: nowIso,
  };

  getStore().set(makeKey(conversationId, pipelineRunId, agentName), nextState);
  try {
    saveContinuityToSsd({ conversationId, pipelineRunId, agentName, state: nextState });
  } catch {}
  return nextState;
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
  threadId?: string;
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
    // Verify tracked file hashes against current VFS before reusing continuity
    const trackedPaths = existing.establishedFacts
      .map((f) => f.sourceFilePath)
      .filter((p): p is string => Boolean(p));

    if (trackedPaths.length === 0) {
      const updated: AgentContinuityState = {
        ...existing,
        lastInteractionMode: params.mode || existing.lastInteractionMode,
        lastStage: params.stageName || existing.lastStage,
        ...(params.assignment ? { currentAssignment: params.assignment } : {}),
      };
      getStore().set(key, updated);
      try {
        saveContinuityToSsd({
          conversationId: params.conversationId,
          pipelineRunId: params.pipelineRunId,
          agentName: params.agentName,
          state: updated,
        });
      } catch {}
      return updated;
    }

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
      const updated: AgentContinuityState = {
        ...existing,
        lastInteractionMode: params.mode || existing.lastInteractionMode,
        lastStage: params.stageName || existing.lastStage,
        ...(params.assignment ? { currentAssignment: params.assignment } : {}),
      };
      getStore().set(key, updated);
      try {
        saveContinuityToSsd({
          conversationId: params.conversationId,
          pipelineRunId: params.pipelineRunId,
          agentName: params.agentName,
          state: updated,
        });
      } catch {}
      return updated;
    }
  }

  return rebuildAgentContinuityFromAuthoritative(params);
}

/**
 * Invalidates derived continuity entries matching a changed source across Execution & Collaboration.
 */
export function invalidateContinuityBySource(params: {
  conversationId: string;
  sourceFilePath?: string;
  decisionId?: string;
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
    const matchesDecision =
      params.decisionId &&
      (state.acceptedDecisionIds.includes(params.decisionId) ||
        state.committedDecisionIds.includes(params.decisionId));

    if (matchesFile || matchesDecision || (!params.sourceFilePath && !params.decisionId)) {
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
 * Section 6: Decision Authority Enforcement (PROPOSED -> ACCEPTED -> COMMITTED).
 * Only COMMITTED decisions reconciled with contracts/requirements may act as binding execution instructions.
 */
export async function promoteDecisionAuthority(params: {
  decisionId: string;
  targetStatus: 'ACCEPTED' | 'COMMITTED';
  actor: string;
  reconciledWithContracts?: boolean;
  supportingEvidence?: string;
  referencedArtifactHashes?: Record<string, string>;
}) {
  const {
    decisionId,
    targetStatus,
    actor,
    reconciledWithContracts = false,
    supportingEvidence,
    referencedArtifactHashes,
  } = params;

  if (actor !== 'Queen' && actor !== 'Human') {
    throw new Error(
      `Decision Authority Error: Only Queen or Human can promote decision "${decisionId}" to ${targetStatus} (attempted by "${actor}").`
    );
  }

  const existing = await prisma.meetingDecisionRecord.findUnique({
    where: { id: decisionId },
    include: { room: true },
  });
  if (!existing) throw new Error(`DecisionRecord "${decisionId}" not found.`);

  if (targetStatus === 'COMMITTED') {
    if (existing.status !== 'ACCEPTED' && existing.status !== 'COMMITTED') {
      throw new Error(
        `Decision Progression Error: Decision "${decisionId}" is "${existing.status}" and must reach ACCEPTED before being promoted to COMMITTED.`
      );
    }
    if (!reconciledWithContracts) {
      throw new Error(
        `Contract Reconciliation Required: Decision "${decisionId}" cannot become COMMITTED execution authority without reconciledWithContracts: true.`
      );
    }
  }

  const updated = await updateDecisionStatus({
    decisionId,
    status: targetStatus,
    actor,
    supportingEvidence: supportingEvidence || existing.supportingEvidence,
    ...(referencedArtifactHashes ? { referencedArtifactHashes } : {}),
  });

  if (existing.room?.conversationId) {
    invalidateContinuityBySource({ conversationId: existing.room.conversationId, decisionId });
  }

  return updated;
}

export function clearContinuityStoreForTests(): void {
  getStore().clear();
}

registerProjectPurgeListener('agent-continuity', (conversationId) =>
  invalidateContinuityBySource({ conversationId })
);
