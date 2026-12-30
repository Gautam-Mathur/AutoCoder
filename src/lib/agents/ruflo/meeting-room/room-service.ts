import { prisma } from '../../../db';
import { pipelineEvents } from '../pipeline-event-bus';
import { appendPipelineEvent } from '../pipeline-events';
import {
  isMeetingRoomEnabled,
  sanitizePublicDiscussionContent,
  SECURITY_BOUNDARY_NOTICE,
  stageToMeetingPhase,
} from './config';
import {
  getRegisteredAgentDirectory,
  getRegisteredAgentMetadata,
  isRegisteredAgent,
} from './directory';

export type DecisionStatus =
  | 'PROPOSED'
  | 'UNDER_DISCUSSION'
  | 'ACCEPTED'
  | 'COMMITTED'
  | 'REJECTED'
  | 'DEFERRED';

export type MessageType =
  | 'DISCUSSION'
  | 'CHALLENGE'
  | 'REVIEW_REQUEST'
  | 'ASSISTANCE_REQUEST'
  | 'CODE_SHARE'
  | 'DECISION_PROPOSAL'
  | 'STATUS_UPDATE';

export type ThreadCategory =
  | 'architecture'
  | 'database'
  | 'api'
  | 'security'
  | 'frontend'
  | 'testing'
  | 'integration'
  | 'general';

function emitMeetingEvent(
  conversationId: string,
  eventType: string,
  payload: Record<string, any>
) {
  pipelineEvents.emit(`event:${conversationId}`, {
    type: eventType,
    agent: payload.agentName || payload.authorName || 'MeetingRoom',
    message: payload.summaryMessage || eventType,
    data: payload,
  });
}

function safeParseJsonArray<T = string>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function extractMentionsFromText(text: string): string[] {
  const registered = new Set(getRegisteredAgentDirectory().map((a) => a.agentName.toLowerCase()));
  const found = new Set<string>();
  const matches = text.matchAll(/@([A-Za-z][A-Za-z0-9_-]{1,40})/g);
  for (const m of matches) {
    const token = m[1];
    if (token.toLowerCase() === 'human') {
      found.add('Human');
      continue;
    }
    for (const reg of getRegisteredAgentDirectory()) {
      if (reg.agentName.toLowerCase() === token.toLowerCase() && registered.has(token.toLowerCase())) {
        found.add(reg.agentName);
      }
    }
  }
  return Array.from(found);
}

const DUPLICATE_NOISE_PREFIX_RE =
  /^\[(?:CONFIRMED_ROOT_CAUSE|PROBABLE_ROOT_CAUSE|UNVERIFIED_HYPOTHESIS|CRITICAL|ADVISORY|CHALLENGE_RAISED|DOWNSTREAM_HANDOFF[^\]]*)\]\s*/gi;

function normalizeForSimilarity(text: string): string[] {
  const cleaned = text
    .replace(DUPLICATE_NOISE_PREFIX_RE, '')
    .replace(/@[A-Za-z]+/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9_./\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const stopWords = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'not', 'but', 'have']);
  return cleaned.split(' ').filter((w) => w.length > 2 && !stopWords.has(w));
}

/**
 * Computes token + bigram Jaccard similarity in [0, 1] for semantic deduplication.
 */
export function computeTextSimilarity(a: string, b: string): number {
  const tokA = normalizeForSimilarity(a);
  const tokB = normalizeForSimilarity(b);
  if (tokA.length === 0 || tokB.length === 0) return 0;
  if (tokA.join(' ') === tokB.join(' ')) return 1;

  const setA = new Set<string>(tokA);
  const setB = new Set<string>(tokB);
  for (let i = 0; i < tokA.length - 1; i++) setA.add(`${tokA[i]}_${tokA[i + 1]}`);
  for (let i = 0; i < tokB.length - 1; i++) setB.add(`${tokB[i]}_${tokB[i + 1]}`);

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function isSemanticallyDuplicateMessage(
  candidate: string,
  existingTexts: string[],
  threshold = 0.72
): boolean {
  if (!candidate || existingTexts.length === 0) return false;
  for (const existing of existingTexts) {
    if (computeTextSimilarity(candidate, existing) >= threshold) {
      return true;
    }
  }
  return false;
}

export async function getOrCreateMeetingRoom(params: {
  conversationId: string;
  pipelineRunId?: string | null;
  title?: string;
  objective?: string;
  stageName?: string;
}) {
  if (!isMeetingRoomEnabled()) {
    throw new Error('Meeting Room feature is disabled by configuration.');
  }

  const { conversationId, pipelineRunId, title, objective, stageName } = params;

  // Check if an ACTIVE room already exists for this conversation / pipelineRunId
  const existingActive = await prisma.meetingRoom.findFirst({
    where: {
      conversationId,
      status: 'ACTIVE',
      ...(pipelineRunId ? { OR: [{ pipelineRunId }, { pipelineRunId: null }] } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });

  if (existingActive) {
    const targetPhase = stageName ? stageToMeetingPhase(stageName) : existingActive.phase;
    if (
      (pipelineRunId && !existingActive.pipelineRunId) ||
      (stageName && targetPhase !== existingActive.phase)
    ) {
      return await prisma.meetingRoom.update({
        where: { id: existingActive.id },
        data: {
          pipelineRunId: pipelineRunId || existingActive.pipelineRunId,
          phase: targetPhase,
        },
      });
    }
    return existingActive;
  }

  const convo = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { title: true, originalPrompt: true, currentStage: true },
  });

  const room = await prisma.meetingRoom.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      title: title || `${convo?.title || 'Project'} — Engineering Meeting Room`,
      objective:
        objective ||
        convo?.originalPrompt ||
        'Collaborative multi-agent design, implementation, review, and verification',
      phase: stageToMeetingPhase(stageName || convo?.currentStage),
      status: 'ACTIVE',
    },
  });

  emitMeetingEvent(conversationId, 'MEETING_ROOM_CREATED', {
    roomId: room.id,
    title: room.title,
    phase: room.phase,
    summaryMessage: `🏢 Opened Engineering Meeting Room: "${room.title}" (${room.phase} phase)`,
  });

  if (pipelineRunId) {
    await appendPipelineEvent({
      conversationId,
      pipelineRunId,
      eventType: 'MEETING_ROOM_CREATED',
      stageName: stageName || convo?.currentStage || undefined,
      payload: { roomId: room.id, title: room.title, phase: room.phase },
    }).catch(() => {});
  }

  return room;
}

export async function joinMeetingRoom(params: {
  roomId: string;
  agentName: string;
  currentAssignment?: string;
}) {
  const { roomId, agentName, currentAssignment } = params;
  const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
  if (!room) throw new Error(`MeetingRoom "${roomId}" not found.`);

  let role = 'Human Engineering Lead';
  let specialization = 'Requirements approval, architectural review, and human oversight';

  if (agentName !== 'Human') {
    const meta = getRegisteredAgentMetadata(agentName);
    if (!meta) {
      throw new Error(`Security Exception: "${agentName}" is not a registered AutoCoder agent.`);
    }
    role = meta.role;
    specialization = meta.specialization;
  }

  const participant = await prisma.meetingParticipant.upsert({
    where: {
      roomId_agentName: {
        roomId,
        agentName,
      },
    },
    update: {
      status: 'ACTIVE',
      role,
      specialization,
      ...(currentAssignment !== undefined ? { currentAssignment } : {}),
      lastActiveAt: new Date(),
    },
    create: {
      roomId,
      agentName,
      role,
      specialization,
      status: 'ACTIVE',
      currentAssignment: currentAssignment || null,
    },
  });

  emitMeetingEvent(room.conversationId, 'MEETING_PARTICIPANT_JOINED', {
    roomId,
    agentName,
    role,
    currentAssignment: participant.currentAssignment,
    summaryMessage: `👤 ${agentName} joined the Meeting Room (${role})`,
  });

  return participant;
}

export async function leaveMeetingRoom(params: { roomId: string; agentName: string }) {
  const { roomId, agentName } = params;
  const existing = await prisma.meetingParticipant.findUnique({
    where: { roomId_agentName: { roomId, agentName } },
  });
  if (!existing) return null;

  return await prisma.meetingParticipant.update({
    where: { id: existing.id },
    data: { status: 'LEFT', lastActiveAt: new Date() },
  });
}

export async function createMeetingThread(params: {
  roomId: string;
  topic: string;
  title: string;
  category?: ThreadCategory;
  createdBy: string;
}) {
  const { roomId, topic, title, category = 'general', createdBy } = params;
  const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
  if (!room) throw new Error(`MeetingRoom "${roomId}" not found.`);

  const thread = await prisma.meetingThread.create({
    data: {
      roomId,
      topic: topic.trim(),
      title: title.trim(),
      category,
      status: 'OPEN',
      createdBy,
    },
  });

  emitMeetingEvent(room.conversationId, 'MEETING_THREAD_CREATED', {
    roomId,
    threadId: thread.id,
    title: thread.title,
    category: thread.category,
    createdBy,
    summaryMessage: `🧵 New thread [${thread.category}]: "${thread.title}" by ${createdBy}`,
  });

  return thread;
}

export async function postMeetingMessage(params: {
  roomId: string;
  threadId?: string | null;
  parentId?: string | null;
  authorName: string;
  authorType: 'AGENT' | 'HUMAN' | 'SYSTEM';
  messageType?: MessageType;
  content: string;
  codeSnippet?: string | null;
  codeLanguage?: string | null;
  referencedFiles?: string[];
  mentions?: string[];
  isImportant?: boolean;
}) {
  if (!isMeetingRoomEnabled()) {
    throw new Error('Meeting Room feature is disabled by configuration.');
  }

  const room = await prisma.meetingRoom.findUnique({ where: { id: params.roomId } });
  if (!room) {
    throw new Error(`MeetingRoom "${params.roomId}" not found.`);
  }

  // Enforce strict lifecycle bound: autonomous agents cannot post in ARCHIVED rooms
  if (room.status !== 'ACTIVE' && params.authorType === 'AGENT') {
    throw new Error(
      `Lifecycle Guard: MeetingRoom "${room.id}" is ${room.status}. Autonomous agent activity is disabled after pipeline completion.`
    );
  }

  // Enforce trusted runtime identity for AGENT authors
  if (params.authorType === 'AGENT' && !isRegisteredAgent(params.authorName)) {
    throw new Error(
      `Identity Exception: "${params.authorName}" is not a registered agent in AutoCoder AGENT_DEFS.`
    );
  }

  if (params.authorType === 'AGENT' || params.authorType === 'HUMAN') {
    await joinMeetingRoom({ roomId: room.id, agentName: params.authorName }).catch(() => {});
  }

  const cleanContent = sanitizePublicDiscussionContent(params.content);
  if (!cleanContent) {
    throw new Error('Meeting message content cannot be empty.');
  }

  const autoMentions = extractMentionsFromText(cleanContent);
  const mergedMentions = Array.from(
    new Set([...(params.mentions || []), ...autoMentions])
  );

  // Ensure a thread exists if none was specified
  let resolvedThreadId = params.threadId || null;
  if (!resolvedThreadId && params.parentId) {
    const parentMsg = await prisma.meetingMessage.findUnique({
      where: { id: params.parentId },
      select: { threadId: true },
    });
    resolvedThreadId = parentMsg?.threadId || null;
  }

  const msg = await prisma.meetingMessage.create({
    data: {
      roomId: room.id,
      threadId: resolvedThreadId,
      parentId: params.parentId || null,
      authorName: params.authorName,
      authorType: params.authorType,
      messageType: params.messageType || 'DISCUSSION',
      content: cleanContent,
      codeSnippet: params.codeSnippet || null,
      codeLanguage: params.codeLanguage || null,
      referencedFiles: JSON.stringify(params.referencedFiles || []),
      mentions: JSON.stringify(mergedMentions),
      isImportant: Boolean(params.isImportant),
      isUntrustedContext: true, // Always treated as untrusted contextual info (Section 8)
    },
  });

  emitMeetingEvent(room.conversationId, 'MEETING_MESSAGE_POSTED', {
    roomId: room.id,
    threadId: resolvedThreadId,
    messageId: msg.id,
    authorName: msg.authorName,
    authorType: msg.authorType,
    messageType: msg.messageType,
    mentions: mergedMentions,
    referencedFiles: params.referencedFiles || [],
    summaryMessage: `💬 [${msg.authorName}] (${msg.messageType}): ${cleanContent.slice(0, 120)}`,
  });

  return msg;
}

export async function proposeDecisionRecord(params: {
  roomId: string;
  threadId?: string | null;
  title: string;
  context: string;
  problem: string;
  alternatives?: string[];
  participatingAgents?: string[];
  argumentsPresented?: Array<{ agent: string; argument: string }>;
  decision: string;
  supportingEvidence?: string;
  associatedFiles?: string[];
  status?: DecisionStatus;
  proposedBy: string;
}) {
  const room = await prisma.meetingRoom.findUnique({ where: { id: params.roomId } });
  if (!room) throw new Error(`MeetingRoom "${params.roomId}" not found.`);

  if (room.status !== 'ACTIVE' && params.proposedBy !== 'Human' && params.proposedBy !== 'System') {
    throw new Error(`Lifecycle Guard: Cannot propose autonomous decisions in archived room "${room.id}".`);
  }

  // Priority 1: Consolidate semantically identical / repeated decisions in the same room instead of duplicating them
  const existingRoomDecisions = await prisma.meetingDecisionRecord.findMany({
    where: {
      roomId: room.id,
      status: { in: ['PROPOSED', 'UNDER_DISCUSSION', 'ACCEPTED'] },
    },
    orderBy: { updatedAt: 'desc' },
    take: 15,
  });

  const duplicateExisting = existingRoomDecisions.find((d) => {
    const titleSim = computeTextSimilarity(d.title, params.title);
    const decisionSim = computeTextSimilarity(d.decision, params.decision);
    return (
      d.title.trim().toLowerCase() === params.title.trim().toLowerCase() &&
      decisionSim >= 0.75
    ) || (titleSim >= 0.85 && decisionSim >= 0.8);
  });

  if (duplicateExisting) {
    let existingParticipants: string[] = [];
    let existingArgs: Array<{ agent: string; argument: string }> = [];
    try { existingParticipants = JSON.parse(duplicateExisting.participatingAgents || '[]'); } catch {}
    try { existingArgs = JSON.parse(duplicateExisting.argumentsPresented || '[]'); } catch {}

    const mergedParticipants = Array.from(
      new Set([...existingParticipants, ...(params.participatingAgents || [params.proposedBy])])
    );
    const newArgs = (params.argumentsPresented || []).filter(
      (a) => !isSemanticallyDuplicateMessage(a.argument, existingArgs.map((e) => e.argument), 0.78)
    );
    const mergedArgs = [...existingArgs, ...newArgs];

    return prisma.meetingDecisionRecord.update({
      where: { id: duplicateExisting.id },
      data: {
        participatingAgents: JSON.stringify(mergedParticipants),
        argumentsPresented: JSON.stringify(mergedArgs),
        ...(params.supportingEvidence && params.supportingEvidence.length > (duplicateExisting.supportingEvidence?.length || 0)
          ? { supportingEvidence: params.supportingEvidence }
          : {}),
      },
    });
  }

  const record = await prisma.meetingDecisionRecord.create({
    data: {
      roomId: room.id,
      threadId: params.threadId || null,
      title: params.title.trim(),
      context: params.context.trim(),
      problem: params.problem.trim(),
      alternatives: JSON.stringify(params.alternatives || []),
      participatingAgents: JSON.stringify(params.participatingAgents || [params.proposedBy]),
      argumentsPresented: JSON.stringify(params.argumentsPresented || []),
      decision: params.decision.trim(),
      supportingEvidence: params.supportingEvidence || '',
      associatedFiles: JSON.stringify(params.associatedFiles || []),
      status: params.status || 'PROPOSED',
      proposedBy: params.proposedBy,
    },
  });

  emitMeetingEvent(room.conversationId, 'MEETING_DECISION_RECORDED', {
    roomId: room.id,
    decisionId: record.id,
    title: record.title,
    status: record.status,
    proposedBy: record.proposedBy,
    summaryMessage: `⚖️ Decision [${record.status}]: "${record.title}" (by ${record.proposedBy})`,
  });

  return record;
}

export async function updateDecisionStatus(params: {
  decisionId: string;
  status: DecisionStatus;
  actor: string;
  supportingEvidence?: string;
  finalDecisionText?: string;
  formalRevision?: boolean;
  referencedArtifactHashes?: Record<string, string>;
}) {
  const existing = await prisma.meetingDecisionRecord.findUnique({
    where: { id: params.decisionId },
    include: { room: true },
  });
  if (!existing) throw new Error(`DecisionRecord "${params.decisionId}" not found.`);

  // Section 8.2: Decision Consistency / Anti-Oscillation Guard
  if (
    existing.status === 'ACCEPTED' &&
    params.finalDecisionText &&
    computeTextSimilarity(existing.decision, params.finalDecisionText) < 0.72 &&
    !params.formalRevision
  ) {
    throw new Error(
      `Decision Consistency Error: Decision "${existing.title}" (v${(existing as any).version || 1}) is already ACCEPTED and cannot alternate without formalRevision: true and supportingEvidence.`
    );
  }

  let revisionHistory: any[] = [];
  try {
    revisionHistory = JSON.parse((existing as any).revisionHistoryJson || '[]');
  } catch {}
  const currentVersion = (existing as any).version || 1;
  const hasReferencedHashes = Boolean(
    params.referencedArtifactHashes && Object.keys(params.referencedArtifactHashes).length > 0
  );
  const shouldIncrementVersion = Boolean(
    params.formalRevision || (params.finalDecisionText && params.finalDecisionText !== existing.decision)
  );
  if (shouldIncrementVersion || hasReferencedHashes) {
    revisionHistory.push({
      version: currentVersion,
      previousDecision: existing.decision,
      previousStatus: existing.status,
      revisedBy: params.actor,
      revisedAt: new Date().toISOString(),
      ...(hasReferencedHashes ? { referencedHashes: params.referencedArtifactHashes } : {}),
    });
  }

  const updated = await prisma.meetingDecisionRecord.update({
    where: { id: params.decisionId },
    data: {
      status: params.status,
      ...(params.supportingEvidence !== undefined ? { supportingEvidence: params.supportingEvidence } : {}),
      ...(params.finalDecisionText !== undefined ? { decision: params.finalDecisionText } : {}),
      ...(shouldIncrementVersion || hasReferencedHashes
        ? {
            ...(shouldIncrementVersion ? { version: currentVersion + 1 } : {}),
            revisionHistoryJson: JSON.stringify(revisionHistory),
          }
        : {}),
    },
  });

  emitMeetingEvent(existing.room.conversationId, 'MEETING_DECISION_UPDATED', {
    roomId: existing.roomId,
    decisionId: updated.id,
    title: updated.title,
    status: updated.status,
    actor: params.actor,
    summaryMessage: `⚖️ Decision "${updated.title}" updated to ${updated.status} by ${params.actor}`,
  });

  return updated;
}

export async function archiveMeetingRoom(params: {
  conversationId: string;
  pipelineRunId?: string;
  reason?: string;
}) {
  const rooms = await prisma.meetingRoom.findMany({
    where: {
      conversationId: params.conversationId,
      status: 'ACTIVE',
      ...(params.pipelineRunId ? { pipelineRunId: params.pipelineRunId } : {}),
    },
    include: {
      decisions: { orderBy: { createdAt: 'desc' } },
      threads: { orderBy: { updatedAt: 'desc' } },
      messages: {
        where: { isImportant: true },
        orderBy: { createdAt: 'desc' },
        take: 15,
      },
    },
  });

  const archived = [];
  for (const room of rooms) {
    const acceptedDecisions = room.decisions.filter((d) => d.status === 'ACCEPTED');
    const unresolvedThreads = room.threads.filter((t) => t.status !== 'RESOLVED');

    const summaryObj = {
      archivedReason: params.reason || 'Pipeline completed',
      acceptedDecisions: acceptedDecisions.map((d) => ({
        title: d.title,
        decision: d.decision,
        associatedFiles: safeParseJsonArray(d.associatedFiles),
      })),
      unresolvedIssues: unresolvedThreads.map((t) => ({
        topic: t.topic,
        title: t.title,
        category: t.category,
        status: t.status,
      })),
      keyFindings: room.messages.map((m) => ({
        authorName: m.authorName,
        messageType: m.messageType,
        excerpt: m.content.slice(0, 240),
      })),
    };

    const updatedRoom = await prisma.meetingRoom.update({
      where: { id: room.id },
      data: {
        status: 'ARCHIVED',
        archivedAt: new Date(),
        summary: JSON.stringify(summaryObj),
      },
    });

    await prisma.meetingParticipant.updateMany({
      where: { roomId: room.id, status: 'ACTIVE' },
      data: { status: 'IDLE', lastActiveAt: new Date() },
    });

    emitMeetingEvent(params.conversationId, 'MEETING_ROOM_ARCHIVED', {
      roomId: room.id,
      title: room.title,
      summaryMessage: `📦 Archived Meeting Room "${room.title}" (${acceptedDecisions.length} decisions, ${unresolvedThreads.length} unresolved items preserved)`,
    });

    archived.push(updatedRoom);
  }

  return archived;
}

export async function reopenMeetingRoom(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName?: string;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const latest = await prisma.meetingRoom.findFirst({
    where: {
      conversationId: params.conversationId,
      ...(params.pipelineRunId ? { OR: [{ pipelineRunId: params.pipelineRunId }, { pipelineRunId: null }] } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!latest) {
    return await getOrCreateMeetingRoom({
      conversationId: params.conversationId,
      pipelineRunId: params.pipelineRunId,
      stageName: params.stageName,
    });
  }

  const reopened = await prisma.meetingRoom.update({
    where: { id: latest.id },
    data: {
      status: 'ACTIVE',
      archivedAt: null,
      phase: stageToMeetingPhase(params.stageName),
      ...(params.pipelineRunId ? { pipelineRunId: params.pipelineRunId } : {}),
    },
  });

  emitMeetingEvent(params.conversationId, 'MEETING_ROOM_REOPENED', {
    roomId: reopened.id,
    title: reopened.title,
    phase: reopened.phase,
    summaryMessage: `🔓 Reopened Meeting Room "${reopened.title}" with preserved decisions and unresolved context`,
  });

  return reopened;
}

/**
 * Selective, bounded context retrieval for agent invocations (Section 11).
 * Never injects full raw conversation logs; filters strictly by:
 * - Current objective & preserved room summary
 * - Accepted / under-discussion technical decisions
 * - Messages matching referenced files or active/unresolved thread ID
 */
export async function getRelevantMeetingContext(params: {
  roomId?: string;
  conversationId: string;
  targetFiles?: string[];
  threadId?: string | null;
  limitMessages?: number;
  mode?: 'EXECUTION' | 'COLLABORATION';
}): Promise<string> {
  const { conversationId, targetFiles = [], threadId, limitMessages = 8, mode = 'COLLABORATION' } = params;

  const room = params.roomId
    ? await prisma.meetingRoom.findUnique({ where: { id: params.roomId } })
    : await prisma.meetingRoom.findFirst({
        where: { conversationId },
        orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }], // Prefer ACTIVE over ARCHIVED
      });

  if (!room) return '';

  const isExecution = mode === 'EXECUTION';
  const [decisions, openThreads, recentMessages, latestDeliberation] = await Promise.all([
    prisma.meetingDecisionRecord.findMany({
      where: {
        roomId: room.id,
        ...(isExecution
          ? { status: 'COMMITTED' }
          : { status: { in: ['COMMITTED', 'ACCEPTED', 'UNDER_DISCUSSION', 'PROPOSED'] } }),
      },
      orderBy: { updatedAt: 'desc' },
      take: 8,
    }),
    isExecution
      ? Promise.resolve([])
      : prisma.meetingThread.findMany({
          where: { roomId: room.id, status: { in: ['OPEN', 'BLOCKED'] } },
          orderBy: { updatedAt: 'desc' },
          take: 5,
        }),
    isExecution
      ? Promise.resolve([])
      : prisma.meetingMessage.findMany({
          where: {
            roomId: room.id,
            ...(threadId ? { threadId } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 30,
        }),
    prisma.deliberationState.findFirst({
      where: {
        conversationId,
        ...(isExecution ? { status: 'CONCLUDED' } : {}),
      },
      orderBy: { updatedAt: 'desc' },
    }),
  ]);

  const targetLower = new Set(targetFiles.map((f) => f.toLowerCase()));
  const relevantMsgs = recentMessages
    .filter((m) => {
      if (threadId && m.threadId === threadId) return true;
      if (m.isImportant) return true;
      if (targetLower.size > 0) {
        const refs = safeParseJsonArray<string>(m.referencedFiles).map((r) => r.toLowerCase());
        if (refs.some((r) => targetLower.has(r))) return true;
      }
      return m.messageType !== 'STATUS_UPDATE';
    })
    .slice(0, limitMessages)
    .reverse();

  const sections: string[] = [];
  sections.push(`=== MEETING ROOM CONTEXT (${room.title} | Phase: ${room.phase} | Status: ${room.status}) ===`);
  sections.push(SECURITY_BOUNDARY_NOTICE);
  sections.push(`Objective: ${room.objective}`);

  if (room.summary) {
    try {
      const s = JSON.parse(room.summary);
      if (Array.isArray(s.unresolvedIssues) && s.unresolvedIssues.length > 0) {
        sections.push(
          `Previous Unresolved Issues:\n` +
            s.unresolvedIssues.map((u: any) => `- [${u.category}] ${u.title} (${u.status})`).join('\n')
        );
      }
    } catch {
      // Ignore unparseable summary
    }
  }

  if (latestDeliberation) {
    try {
      const outcome = latestDeliberation.finalOutcomeJson
        ? JSON.parse(latestDeliberation.finalOutcomeJson)
        : null;
      const openDis = (JSON.parse(latestDeliberation.disagreementsJson || '[]') as any[]).filter(
        (d) => !d.resolved
      );
      const delibLines = [
        `Deliberation Status: ${latestDeliberation.status} (Rounds: ${latestDeliberation.roundCount})`,
        `Queen Interpretation: ${latestDeliberation.queenInterpretation}`,
      ];
      if (outcome) {
        delibLines.push(`Approved CDC Decision: ${outcome.decision}`);
        delibLines.push(`Rationale: ${outcome.rationale}`);
        if (Array.isArray(outcome.unresolvedRisks) && outcome.unresolvedRisks.length > 0) {
          delibLines.push(`Unresolved Risks: ${outcome.unresolvedRisks.join('; ')}`);
        }
      }
      if (openDis.length > 0) {
        delibLines.push(`Open Disagreements: ${openDis.map((d) => d.issue).join('; ')}`);
      }
      sections.push(`Continuous Deliberative Consensus State:\n${delibLines.join('\n')}`);
    } catch {
      // Ignore malformed deliberation state
    }
  }

  if (decisions.length > 0) {
    const committed = decisions.filter((d) => d.status === 'COMMITTED');
    const acceptedUncommitted = decisions.filter((d) => d.status === 'ACCEPTED');
    const proposed = decisions.filter((d) => d.status === 'PROPOSED' || d.status === 'UNDER_DISCUSSION');
    const decLines: string[] = [];
    if (committed.length > 0) {
      decLines.push(
        ...committed.map((d) => {
          const files = safeParseJsonArray<string>(d.associatedFiles);
          return `- [COMMITTED — BINDING EXECUTION AUTHORITY] ${d.title}: ${d.decision}${files.length ? ` (Files: ${files.join(', ')})` : ''}`;
        })
      );
    }
    if (acceptedUncommitted.length > 0) {
      decLines.push(
        ...acceptedUncommitted.map((d) => {
          const files = safeParseJsonArray<string>(d.associatedFiles);
          return `- [ACCEPTED — COLLABORATION AGREEMENT ONLY (NOT YET COMMITTED)] ${d.title}: ${d.decision}${files.length ? ` (Files: ${files.join(', ')})` : ''}`;
        })
      );
    }
    if (proposed.length > 0) {
      decLines.push(
        ...proposed.map((d) => `- [${d.status} — ADVISORY DISCUSSION ONLY] ${d.title}: ${d.decision}`)
      );
    }
    sections.push(`Technical Decisions:\n${decLines.join('\n')}`);
  }

  if (openThreads.length > 0) {
    sections.push(
      `Open Technical Threads:\n` +
        openThreads.map((t) => `- [${t.category}/${t.status}] ${t.title} (${t.id})`).join('\n')
    );
  }

  if (relevantMsgs.length > 0) {
    sections.push(
      `Relevant Recent Discussion:\n` +
        relevantMsgs
          .map((m) => {
            const refs = safeParseJsonArray<string>(m.referencedFiles);
            return `- [${m.authorName} | ${m.messageType}]: ${m.content}${refs.length ? ` [Files: ${refs.join(', ')}]` : ''}`;
          })
          .join('\n')
    );
  }

  return sections.join('\n\n');
}

export async function getRoomFullState(roomId: string) {
  const room = await prisma.meetingRoom.findUnique({
    where: { id: roomId },
    include: {
      participants: { orderBy: { lastActiveAt: 'desc' } },
      threads: { orderBy: { updatedAt: 'desc' } },
      messages: { orderBy: { createdAt: 'asc' }, take: 200 },
      decisions: { orderBy: { updatedAt: 'desc' } },
      fileActivities: {
        orderBy: { createdAt: 'desc' },
        take: 40,
        select: {
          id: true,
          filePath: true,
          agentName: true,
          operation: true,
          baseHash: true,
          newHash: true,
          diffSummary: true,
          conflictDetected: true,
          conflictDetails: true,
          createdAt: true,
        },
      },
    },
  });
  return room;
}
