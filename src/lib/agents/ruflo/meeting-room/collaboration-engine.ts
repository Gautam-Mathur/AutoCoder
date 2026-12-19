import crypto from 'crypto';
import { prisma } from '../../../db';
import {
  InferenceOptions,
  InferenceTurnResult,
  Message,
  runInferenceTurn,
} from '../../inference';
import { AGENT_DEFS } from '../agents';
import { readVirtualFile } from '../vfs';
import {
  isMeetingRoomEnabled,
  sanitizePublicDiscussionContent,
  SECURITY_BOUNDARY_NOTICE,
  stageToMeetingPhase,
} from './config';
import { getRegisteredAgentDirectory, getRegisteredAgentMetadata, isRegisteredAgent } from './directory';
import {
  archiveMeetingRoom,
  createMeetingThread,
  extractMentionsFromText,
  getOrCreateMeetingRoom,
  getRelevantMeetingContext,
  isSemanticallyDuplicateMessage,
  joinMeetingRoom,
  postMeetingMessage,
  proposeDecisionRecord,
  reopenMeetingRoom,
  ThreadCategory,
  updateDecisionStatus,
} from './room-service';
import {
  reopenDeliberationOnFinding,
  runContinuousDeliberativeConsensus,
} from './deliberation-engine';
import { evaluateTaskImportance } from './importance-classifier';
import { getStageScopedRoleMandate, ROLE_SOLUTION_MANDATES, selectOrganicSpecialists } from './organic-collaboration';
import { checkUnsupportedClaims } from './validation-integrity';
import { buildAgentContext, invalidateContextLayers } from '../context';
import { startExecutionTrace, markTraceTimestamp, recordTraceMetrics } from '../runtime/telemetry';
import { getPipelineAbortSignal, isAbortError, isPipelineAborted } from '../pipeline-lifecycle';

export type CollaborationInferenceFn = (
  messages: Message[],
  options?: InferenceOptions
) => Promise<InferenceTurnResult>;

/**
 * Selects ONLY the relevant agents to wake for a discussion trigger or message.
 * Prevents unnecessary agent invocations and excessive inference consumption (Section 5).
 */
export function selectRelevantAgents(params: {
  authorName: string;
  content: string;
  category?: string;
  referencedFiles?: string[];
  explicitMentions?: string[];
  maxAgents?: number;
}): string[] {
  const {
    authorName,
    content,
    category = 'general',
    referencedFiles = [],
    explicitMentions = [],
    maxAgents = 2,
  } = params;

  const selected: string[] = [];
  const addIfEligible = (name: string) => {
    if (
      name !== authorName &&
      name !== 'Human' &&
      name !== 'System' &&
      isRegisteredAgent(name) &&
      !selected.includes(name)
    ) {
      selected.push(name);
    }
  };

  // 1. Honor explicit @mentions first
  const textMentions = extractMentionsFromText(content);
  for (const m of [...explicitMentions, ...textMentions]) {
    if (m !== 'Human') {
      addIfEligible(m);
    }
  }
  if (selected.length >= maxAgents) {
    return selected.slice(0, maxAgents);
  }

  // 2. Domain routing based on thread category, files, and technical keywords
  const lowerContent = content.toLowerCase();
  const filesLower = referencedFiles.map((f) => f.toLowerCase()).join(' ');
  const combined = `${category} ${filesLower} ${lowerContent}`;

  if (/security|auth|jwt|token|xss|csrf|vuln|bypass|injection|secret|sanitize/.test(combined)) {
    addIfEligible('Security');
    addIfEligible('Reviewer');
  }
  if (/architect|module|dependency|cycle|topology|ownership|structure/.test(combined)) {
    addIfEligible('Architect');
  }
  if (/prisma|schema|database|sql|migration|api|endpoint|route\.ts|backend/.test(combined)) {
    addIfEligible('System');
  }
  if (/\.tsx|\.css|ui|layout|design|component|responsive|frontend/.test(combined)) {
    addIfEligible('Designer');
  }
  if (/test|fail|bug|error|stack|debug|regression|typecheck/.test(combined)) {
    addIfEligible('Debugger');
  }
  if (/implement|code|patch|refactor|fix|function|export|import/.test(combined)) {
    addIfEligible('Coder');
  }
  if (/review|quality|conformance|criteria/.test(combined)) {
    addIfEligible('Reviewer');
  }

  // Fallback for open questions from Human when no keyword matched
  if (selected.length === 0 && authorName === 'Human') {
    addIfEligible('Architect');
    addIfEligible('Coder');
  }

  return selected.slice(0, maxAgents);
}

/**
 * Triggers a targeted response from a specific registered agent inside an ACTIVE Meeting Room
 * using AutoCoder's existing inference layer and selectively retrieved context.
 */
export async function triggerAgentCollaborationTurn(params: {
  roomId: string;
  agentName: string;
  threadId?: string | null;
  triggerMessageId?: string;
  promptFocus: string;
  referencedFiles?: string[];
  maxThreadTurns?: number;
  maxTokens?: number;
  skipDuplicateCheck?: boolean;
  inferenceTurnFn?: CollaborationInferenceFn;
}): Promise<{ responded: boolean; messageId?: string; skippedReason?: string }> {
  if (!isMeetingRoomEnabled()) {
    return { responded: false, skippedReason: 'MEETING_ROOM_DISABLED' };
  }

  const {
    roomId,
    agentName,
    threadId,
    triggerMessageId,
    promptFocus,
    referencedFiles = [],
    maxThreadTurns = 18,
    maxTokens = 200,
    skipDuplicateCheck = false,
    inferenceTurnFn = runInferenceTurn,
  } = params;

  const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
  if (!room) return { responded: false, skippedReason: 'ROOM_NOT_FOUND' };
  if (isPipelineAborted(room.conversationId)) {
    throw new Error(`Collaboration aborted for conversation ${room.conversationId}.`);
  }
  if (room.status !== 'ACTIVE') {
    return { responded: false, skippedReason: 'ROOM_ARCHIVED' };
  }

  const meta = getRegisteredAgentMetadata(agentName);
  const agentDef = AGENT_DEFS[agentName];
  if (!meta || !agentDef) {
    return { responded: false, skippedReason: 'UNREGISTERED_AGENT' };
  }

  // Anti-loop budget guard: limit autonomous agent turns per thread
  if (threadId) {
    const threadMsgCount = await prisma.meetingMessage.count({
      where: { roomId, threadId, authorType: 'AGENT' },
    });
    if (threadMsgCount >= maxThreadTurns) {
      return { responded: false, skippedReason: 'THREAD_TURN_BUDGET_REACHED' };
    }
  }

  await joinMeetingRoom({
    roomId,
    agentName,
    currentAssignment: promptFocus.slice(0, 120),
  });

  const collabTrace = startExecutionTrace({
    agentName,
    conversationId: room.conversationId,
    pipelineRunId: room.pipelineRunId || undefined,
    threadId: threadId || undefined,
    mode: 'COLLABORATION',
    stageName: room.phase,
    modelTier: agentDef.modelTier ?? null,
  });

  // Selective, scoped context via Shared Context Builder + Room Service
  const [relevantContext, builtCollab] = await Promise.all([
    getRelevantMeetingContext({
      roomId,
      conversationId: room.conversationId,
      targetFiles: referencedFiles,
      threadId,
      limitMessages: 8,
    }),
    buildAgentContext({
      conversationId: room.conversationId,
      pipelineRunId: room.pipelineRunId || 'meeting-room',
      agentName,
      mode: 'COLLABORATION',
      stageName: room.phase,
      threadId: threadId || undefined,
      assignment: promptFocus,
      maxInputTokens: 6144,
      referencedFiles,
      correlationId: collabTrace.correlationId,
    }).catch(() => null),
  ]);

  // Inspect up to 2 referenced repository/VFS files for technical grounding + gather actual VFS inventory
  const allVfsRows = await prisma.virtualFile
    .findMany({ where: { conversationId: room.conversationId }, select: { filePath: true } })
    .catch(() => []);
  const existingVfsFiles = allVfsRows.map((r) => r.filePath);
  const existingCodeFiles = existingVfsFiles.filter((f) => /\.(?:ts|tsx|js|jsx|css|html)$/i.test(f));

  const fileExcerpts: string[] = [];
  for (const fp of referencedFiles.slice(0, 2)) {
    const content = await readVirtualFile(room.conversationId, fp).catch(() => null);
    if (content) {
      fileExcerpts.push(`--- File: ${fp} ---\n${content.slice(0, 2500)}`);
    }
  }

  // Collective reasoning: fetch prior points already raised in THIS thread so agent builds on them without repeating
  let priorThreadPointsBlock = '';
  let priorThreadContents: string[] = [];
  if (threadId) {
    const threadMsgs = await prisma.meetingMessage.findMany({
      where: { roomId, threadId, authorType: { in: ['AGENT', 'HUMAN'] } },
      orderBy: { createdAt: 'asc' },
      take: 15,
    });
    priorThreadContents = threadMsgs.map((m) => m.content);
    if (threadMsgs.length > 0) {
      priorThreadPointsBlock =
        `=== PRIOR TEAMMATE POINTS IN THIS THREAD (RESPOND OR ADD NEW INFO — DO NOT REPEAT) ===\n` +
        threadMsgs
          .map((m) => `- ${m.authorName} [${m.messageType}]: ${m.content.slice(0, 260)}`)
          .join('\n');
    }
  }

  const inferredStage = referencedFiles.includes('architecture.md')
    ? 'Architect'
    : referencedFiles.includes('requirements.md')
    ? 'Planner'
    : referencedFiles.includes('plan.md') || room.phase === 'Planning'
    ? 'Queen'
    : undefined;
  const roleMandate = getStageScopedRoleMandate(agentName, inferredStage) || meta.specialization;
  const solutionFirstGuidance =
    agentName === 'Reviewer'
      ? `REVIEWER MANDATE: Identify compliance gaps and question Queen with evidence. Do NOT redesign solutions or take over deliverable ownership.`
      : `SOLUTION-FIRST RULE: Whenever raising a problem, risk, or challenge, you MUST include a concrete PROPOSED SOLUTION with implementation details, alternatives/trade-offs, dependencies, and acceptance criteria (never vague slogans like "implement security best practices", "use encryption", or "add proper authentication"). Distinguish explicit requirements from unverified regulatory/compliance assumptions (never assert HIPAA/GDPR as mandatory without confirmed jurisdiction/operator context).`;

  const systemContent = [
    `You are ${agentName} (${meta.role}) in AutoCoder's live Engineering Meeting Room.`,
    `Role Responsibility: ${roleMandate}`,
    `STRICT ROLE BOUNDARY & QUEEN CAP RULE: Do ONLY your assigned job (${meta.role}). NEVER author, redesign, or demand deliverables belonging to another stage/agent. @Queen moderates disputes and caps discussion rounds.`,
    `Talk naturally like a real engineer collaborating around a whiteboard in crisp, concrete sentences.`,
    solutionFirstGuidance,
    `COLLECTIVE REASONING RULE: Read teammates' prior points carefully. Advance existing solutions with implementation details, trade-offs, evidence, or concrete alternatives. If your points are already covered, reply "NO_CONTRIBUTION" rather than repeating.`,
    `EVIDENCE GROUNDING RULE: Strictly distinguish PROPOSED files/architecture from EXISTING files in VFS, planned code from implemented code, and static spec review from executed tests. NEVER claim code in an uncreated file "is implemented" or "works" when Existing Code Files in VFS = (NONE).`,
    `Avoid generic filler or essays. Do NOT expose internal chain-of-thought or XML tool markup.`,
    `If recommending a formal decision, optionally append one line: DECISION_PROPOSAL: <title> | <decision summary>.`,
    SECURITY_BOUNDARY_NOTICE,
  ].join('\n\n');

  const workspaceGroundTruth =
    `=== WORKSPACE FACTUAL INVENTORY ===\n` +
    `- Phase: ${room.phase}\n` +
    `- Existing Code Files in VFS: ${existingCodeFiles.length > 0 ? existingCodeFiles.slice(0, 20).join(', ') : '(NONE — implementation has not executed yet)'}`;

  const userContent = [
    workspaceGroundTruth,
    relevantContext,
    builtCollab?.integrityReport?.status === 'PASS' || builtCollab?.integrityReport?.status === 'PASS_WITH_WARNINGS'
      ? builtCollab.sourceRefs.length > 0
        ? `=== CONTEXT CONTINUITY PROVENANCE ===\nSources: ${builtCollab.sourceRefs.map((s) => `${s.kind}:${s.id}`).join(', ')} (hash:${builtCollab.contextHash.slice(0, 8)})`
        : ''
      : '',
    priorThreadPointsBlock,
    fileExcerpts.length > 0 ? `=== REFERENCED WORKSPACE FILES ===\n${fileExcerpts.join('\n\n')}` : '',
    `=== CURRENT DISCUSSION PROMPT ===\n${promptFocus}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const effectiveSignal = getPipelineAbortSignal(room.conversationId);
  let rawResponse = '';
  try {
    if (isPipelineAborted(room.conversationId, effectiveSignal)) {
      throw new Error(`Collaboration aborted for conversation ${room.conversationId}.`);
    }
    const result = await inferenceTurnFn(
      [
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent },
      ],
      {
        agentName,
        mode: 'COLLABORATION',
        correlationId: collabTrace.correlationId,
        conversationId: room.conversationId,
        signal: effectiveSignal,
        temperature: Math.min(agentDef.temperature ?? 0.3, 0.4),
        maxTokens,
      }
    );
    rawResponse = result.content || '';
    markTraceTimestamp(collabTrace.correlationId, 'completedAt');
    recordTraceMetrics(collabTrace.correlationId, { status: 'COMPLETED' });
  } catch (err: any) {
    markTraceTimestamp(collabTrace.correlationId, 'completedAt');
    recordTraceMetrics(collabTrace.correlationId, { status: 'FAILED', failureReason: err?.message || String(err) });
    if (isAbortError(err, effectiveSignal) || isPipelineAborted(room.conversationId, effectiveSignal)) {
      throw err;
    }
    return { responded: false, skippedReason: `INFERENCE_UNAVAILABLE: ${err?.message || err}` };
  }

  const cleaned = sanitizePublicDiscussionContent(rawResponse);
  if (!cleaned || /^NO_CONTRIBUTION$/i.test(cleaned.trim())) {
    return { responded: false, skippedReason: 'NO_MEANINGFUL_CONTRIBUTION' };
  }

  // Priority 1: Semantic deduplication — suppress near-verbatim repetitive echoes with no new code/content
  const hasCodeSnippet = /```[\s\S]*?```/.test(cleaned);
  if (!skipDuplicateCheck && !hasCodeSnippet && isSemanticallyDuplicateMessage(cleaned, priorThreadContents, 0.86)) {
    return { responded: false, skippedReason: 'SEMANTIC_DUPLICATE_SUPPRESSED' };
  }

  // Priority 5: Enforce unsupported-claim grounding before posting to Meeting Room
  const claimCheck = checkUnsupportedClaims({
    text: cleaned,
    existingVfsFiles,
    testsExecuted: room.phase === 'VERIFICATION',
    phase: room.phase,
  });

  // Extract optional DECISION_PROPOSAL marker without altering pipeline authority
  let messageBody = claimCheck.annotatedContent;
  const decisionMatch = cleaned.match(/^DECISION_PROPOSAL:\s*([^|\n]+)\|([^\n]+)$/im);
  if (decisionMatch) {
    const title = decisionMatch[1].trim();
    const decisionText = decisionMatch[2].trim();
    await proposeDecisionRecord({
      roomId,
      threadId,
      title,
      context: `Proposed during Meeting Room discussion by ${agentName}`,
      problem: promptFocus.slice(0, 300),
      decision: decisionText,
      participatingAgents: [agentName],
      associatedFiles: referencedFiles,
      status: 'PROPOSED',
      proposedBy: agentName,
    }).catch(() => {});
  }

  // Classify message type heuristically
  let messageType: 'DISCUSSION' | 'CHALLENGE' | 'REVIEW_REQUEST' | 'ASSISTANCE_REQUEST' | 'CODE_SHARE' = 'DISCUSSION';
  if (/disagree|challenge|concern|risk|vulnerab|unsafe|bypass/i.test(messageBody)) {
    messageType = 'CHALLENGE';
  } else if (/```[\s\S]*?```/.test(messageBody)) {
    messageType = 'CODE_SHARE';
  } else if (/please\s+(?:review|check|verify)/i.test(messageBody)) {
    messageType = 'REVIEW_REQUEST';
  }

  const posted = await postMeetingMessage({
    roomId,
    threadId,
    parentId: triggerMessageId || null,
    authorName: agentName,
    authorType: 'AGENT',
    messageType,
    content: messageBody,
    referencedFiles,
    isImportant: messageType === 'CHALLENGE' || Boolean(decisionMatch),
  });

  if (threadId) {
    invalidateContextLayers({ conversationId: room.conversationId, changedThreadId: threadId });
  }

  return { responded: true, messageId: posted.id };
}

/**
 * Handles a message (from Human or an initiating Agent) inside a Meeting Room and wakes ONLY relevant agents.
 */
export async function dispatchCollaborativeResponses(params: {
  roomId: string;
  triggerMessageId: string;
  authorName: string;
  content: string;
  threadId?: string | null;
  category?: string;
  referencedFiles?: string[];
  explicitMentions?: string[];
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return [];

  const room = await prisma.meetingRoom.findUnique({ where: { id: params.roomId } });
  if (!room || room.status !== 'ACTIVE') {
    return [];
  }

  const targetAgents = selectRelevantAgents({
    authorName: params.authorName,
    content: params.content,
    category: params.category,
    referencedFiles: params.referencedFiles,
    explicitMentions: params.explicitMentions,
    maxAgents: 2,
  });

  const responses = [];
  for (const agent of targetAgents) {
    const res = await triggerAgentCollaborationTurn({
      roomId: params.roomId,
      agentName: agent,
      threadId: params.threadId,
      triggerMessageId: params.triggerMessageId,
      promptFocus: `${params.authorName} wrote: "${params.content}"`,
      referencedFiles: params.referencedFiles,
      inferenceTurnFn: params.inferenceTurnFn,
    });
    responses.push({ agentName: agent, ...res });
  }
  return responses;
}

/**
 * Brings all registered agents from AGENT_DEFS into the Meeting Room before any stage
 * discussions begin, conducting a brief kickoff roll-call when live inference is active.
 */
export async function initiateKickoffMeetingRollCall(params: {
  conversationId: string;
  pipelineRunId?: string;
  userPrompt: string;
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, pipelineRunId, userPrompt, inferenceTurnFn } = params;
  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    objective: userPrompt,
    stageName: 'Queen',
  });

  const directory = getRegisteredAgentDirectory();
  for (const meta of directory) {
    await joinMeetingRoom({
      roomId: room.id,
      agentName: meta.agentName,
      currentAssignment: meta.role,
    }).catch(() => {});
  }

  const existingRollCall = await prisma.meetingThread.findFirst({
    where: { roomId: room.id, topic: 'kickoff-roll-call' },
  });
  if (existingRollCall) return room;

  const thread = await createMeetingThread({
    roomId: room.id,
    topic: 'kickoff-roll-call',
    title: 'Team Roll Call & Opening Alignment',
    category: 'general',
    createdBy: 'System',
  });

  await postMeetingMessage({
    roomId: room.id,
    threadId: thread.id,
    authorName: 'System',
    authorType: 'SYSTEM',
    messageType: 'STATUS_UPDATE',
    content: `All ${directory.length} registered AutoCoder agents (${directory.map((d) => d.agentName).join(', ')}) have joined the Meeting Room prior to execution.`,
  }).catch(() => {});

  // Skip 11-agent sequential LLM kickoff in live runs so Queen starts immediately without 20+ min idle wait;
  // run in parallel only when an explicit inferenceTurnFn is injected (e.g. unit tests).
  if (!inferenceTurnFn) {
    return room;
  }

  await Promise.all(
    directory.map((meta) =>
      triggerAgentCollaborationTurn({
        roomId: room.id,
        agentName: meta.agentName,
        threadId: thread.id,
        maxThreadTurns: directory.length + 4,
        promptFocus: `Kickoff check-in before Queen issues its directive for objective: "${userPrompt.slice(0, 400)}". State your initial focus area and potential risks from your ${meta.role} perspective in 1-2 sentences.`,
        inferenceTurnFn,
      }).catch(() => null)
    )
  );

  return room;
}

/**
 * Facilitates live discussion right after Queen issues its directive (plan.md):
 * 1. Queen posts the directive summary in the Meeting Room.
 * 2. Planner discusses directly with @Queen line-by-line (clarifying scope, constraints, and requirements).
 * 3. All remaining registered agents weigh in live on feasibility, architecture, security, UX, and testing.
 * 4. Records a live Decision Record capturing the team consensus & presented arguments before Planner runs.
 */
export async function runQueenDirectiveTeamDiscussion(params: {
  conversationId: string;
  pipelineRunId?: string;
  queenPlanMd: string;
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, pipelineRunId, queenPlanMd, inferenceTurnFn } = params;
  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    stageName: 'Queen',
  });

  const directory = getRegisteredAgentDirectory();
  for (const meta of directory) {
    await joinMeetingRoom({
      roomId: room.id,
      agentName: meta.agentName,
      currentAssignment: meta.agentName === 'Planner' ? 'Reviewing Queen directive' : meta.role,
    }).catch(() => {});
  }

  const thread = await createMeetingThread({
    roomId: room.id,
    topic: 'queen-directive-alignment',
    title: 'Queen Directive Alignment (Queen ↔ Planner ↔ Team)',
    category: 'architecture',
    createdBy: 'Queen',
  });

  const queenPost = await postMeetingMessage({
    roomId: room.id,
    threadId: thread.id,
    authorName: 'Queen',
    authorType: 'AGENT',
    messageType: 'DECISION_PROPOSAL',
    content:
      `@Planner Team, I have formulated the initial project directive in \`plan.md\`. Let's review scope, technical constraints, and risks together before @Planner locks \`requirements.md\`:\n\n` +
      queenPlanMd.slice(0, 1400),
    referencedFiles: ['plan.md'],
    mentions: ['Planner', ...directory.map((d) => d.agentName).filter((n) => n !== 'Queen' && n !== 'Planner')],
    isImportant: true,
  });

  if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
    return { roomId: room.id, threadId: thread.id, queenMessageId: queenPost.id };
  }

  const participatingAgents: string[] = ['Queen'];
  const argumentsPresented: Array<{ agent: string; argument: string }> = [];

  // Step 1: Planner discusses directly with @Queen first
  const plannerTurn = await triggerAgentCollaborationTurn({
    roomId: room.id,
    agentName: 'Planner',
    threadId: thread.id,
    triggerMessageId: queenPost.id,
    maxThreadTurns: directory.length + 6,
    promptFocus:
      `@Queen just issued the project directive in plan.md. Discuss directly with @Queen: validate the operational scope, highlight any ambiguous requirements or technical constraints line-by-line, and confirm what Planner will specify in requirements.md.`,
    referencedFiles: ['plan.md'],
    inferenceTurnFn,
  });

  if (plannerTurn.responded && plannerTurn.messageId) {
    participatingAgents.push('Planner');
    const msg = await prisma.meetingMessage.findUnique({ where: { id: plannerTurn.messageId } });
    if (msg) argumentsPresented.push({ agent: 'Planner', argument: msg.content.slice(0, 300) });
  }

  // Step 2: All remaining specialists discuss live before recording the decision
  const specialists = directory
    .map((d) => d.agentName)
    .filter((name) => name !== 'Queen' && name !== 'Planner');

  for (const specialist of specialists) {
    const turn = await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: specialist,
      threadId: thread.id,
      triggerMessageId: queenPost.id,
      maxThreadTurns: directory.length + 6,
      promptFocus:
        `Review @Queen's directive (plan.md) and @Planner's discussion above. Provide your live technical input, challenges, or dependencies from your role before the team finalizes the kickoff decision.`,
      referencedFiles: ['plan.md'],
      inferenceTurnFn,
    });
    if (turn.responded && turn.messageId) {
      participatingAgents.push(specialist);
      const msg = await prisma.meetingMessage.findUnique({ where: { id: turn.messageId } });
      if (msg) argumentsPresented.push({ agent: specialist, argument: msg.content.slice(0, 260) });
    } else if (turn.skippedReason?.startsWith('INFERENCE_UNAVAILABLE')) {
      break;
    }
  }

  // Step 3: Record live Decision Record after all participating agents discussed
  const decision = await proposeDecisionRecord({
    roomId: room.id,
    threadId: thread.id,
    title: 'Project Scope & Execution Alignment (Post-Queen Directive)',
    context: 'Live multi-agent discussion reviewing Queen directive (plan.md) with Planner and all engineering specialists',
    problem: 'Align functional requirements, architecture, security, UX, and verification strategy before Planner generates requirements.md',
    participatingAgents,
    argumentsPresented,
    decision:
      argumentsPresented.length > 0
        ? `Team consensus across ${participatingAgents.join(', ')}: Proceed to requirements.md incorporating constraints and risks discussed in thread.`
        : 'Proceed with Queen directive in plan.md.',
    supportingEvidence: `Recorded live from ${participatingAgents.length} participating agent(s).`,
    associatedFiles: ['plan.md', 'requirements.md'],
    status: 'PROPOSED',
    proposedBy: 'Queen',
  });

  if (participatingAgents.length >= 2) {
    await updateDecisionStatus({
      decisionId: decision.id,
      status: 'ACCEPTED',
      actor: 'Queen',
      supportingEvidence: `Accepted live after discussion with ${participatingAgents.join(', ')}`,
    });
  }

  return {
    roomId: room.id,
    threadId: thread.id,
    decisionId: decision.id,
    participatingAgents,
  };
}

/**
 * Facilitates live multi-agent roundtable discussion + live Decision Record when key downstream
 * architectural/spec/review stages complete (Architect, System, Security, Reviewer).
 */
export async function runAllAgentRoundtableDecision(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  artifactContent: string;
  referencedFiles?: string[];
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const {
    conversationId,
    pipelineRunId,
    stageName,
    artifactContent,
    referencedFiles = [],
    inferenceTurnFn,
  } = params;

  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    stageName,
  });

  const directory = getRegisteredAgentDirectory();
  for (const meta of directory) {
    await joinMeetingRoom({
      roomId: room.id,
      agentName: meta.agentName,
      currentAssignment: meta.role,
    }).catch(() => {});
  }

  const category: ThreadCategory =
    stageName === 'Security'
      ? 'security'
      : stageName === 'System'
      ? 'api'
      : stageName === 'Designer'
      ? 'frontend'
      : stageName === 'Reviewer'
      ? 'integration'
      : 'architecture';

  const thread = await createMeetingThread({
    roomId: room.id,
    topic: `roundtable-${stageName.toLowerCase()}`,
    title: `${stageName} Artifact Review & Team Decision`,
    category,
    createdBy: stageName,
  });

  const leadPost = await postMeetingMessage({
    roomId: room.id,
    threadId: thread.id,
    authorName: stageName,
    authorType: 'AGENT',
    messageType: 'DECISION_PROPOSAL',
    content: `Completed **${stageName}** output. Opening live team review so everyone can inspect, challenge, or approve before downstream stages commit:\n\n${artifactContent.slice(0, 900)}`,
    referencedFiles,
    isImportant: true,
  });

  if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
    return { roomId: room.id, threadId: thread.id, leadMessageId: leadPost.id };
  }

  // Run targeted specialist reviews in parallel (max 3 in live runs to avoid idle wait; all when test-mocked)
  const allReviewers = directory.map((d) => d.agentName).filter((n) => n !== stageName);
  const reviewers = inferenceTurnFn
    ? allReviewers
    : selectOrganicSpecialists({
        problem: artifactContent.slice(0, 600),
        category: category,
        maxSpecialists: 3,
      }).filter((n) => n !== stageName);
  const participatingAgents: string[] = [stageName];
  const argumentsPresented: Array<{ agent: string; argument: string }> = [];

  const turns = await Promise.all(
    reviewers.map(async (agent) => {
      const turn = await triggerAgentCollaborationTurn({
        roomId: room.id,
        agentName: agent,
        threadId: thread.id,
        triggerMessageId: leadPost.id,
        maxThreadTurns: directory.length + 4,
        maxTokens: inferenceTurnFn ? undefined : 180,
        promptFocus: `${stageName} just completed its artifact. Review for compatibility with your ${agent} responsibilities, highlight any conflicts or improvements, or confirm agreement.`,
        referencedFiles,
        inferenceTurnFn,
      });
      return { agent, turn };
    })
  );

  for (const { agent, turn } of turns) {
    if (turn.responded && turn.messageId) {
      participatingAgents.push(agent);
      const msg = await prisma.meetingMessage.findUnique({ where: { id: turn.messageId } });
      if (msg) argumentsPresented.push({ agent, argument: msg.content.slice(0, 240) });
    }
  }

  const decision = await proposeDecisionRecord({
    roomId: room.id,
    threadId: thread.id,
    title: `${stageName} Milestone Alignment`,
    context: `All-agent roundtable following ${stageName} completion`,
    problem: `Validate ${stageName} decisions across frontend, backend, security, and QA perspectives`,
    participatingAgents,
    argumentsPresented,
    decision: `${stageName} output reviewed live by ${participatingAgents.join(', ')}.`,
    associatedFiles: referencedFiles,
    status: participatingAgents.length >= 2 ? 'ACCEPTED' : 'UNDER_DISCUSSION',
    proposedBy: stageName,
  });

  return { roomId: room.id, threadId: thread.id, decisionId: decision.id, participatingAgents };
}

const UPSTREAM_PRODUCERS: Record<string, string[]> = {
  Planner: ['Queen'],
  Architect: ['Queen', 'Planner'],
  System: ['Planner', 'Architect'],
  Designer: ['Planner', 'Architect', 'System'],
  Blueprinter: ['Architect', 'System', 'Designer'],
  Coder: ['Architect', 'System', 'Designer', 'Blueprinter'],
  Debugger: ['Coder', 'Tester'],
  Security: ['Architect', 'System', 'Coder'],
  Reviewer: ['Architect', 'Coder', 'Security', 'Tester'],
};

const CRITIC_BY_STAGE: Record<string, { critic: string; secondary: string }> = {
  Queen: { critic: 'Reviewer', secondary: 'Planner' },
  Planner: { critic: 'Architect', secondary: 'Queen' },
  Architect: { critic: 'Reviewer', secondary: 'System' },
  System: { critic: 'Security', secondary: 'Architect' },
  Designer: { critic: 'Architect', secondary: 'Planner' },
  Blueprinter: { critic: 'Coder', secondary: 'Architect' },
  Coder: { critic: 'Tester', secondary: 'Security' },
  Debugger: { critic: 'Tester', secondary: 'Reviewer' },
  Security: { critic: 'Reviewer', secondary: 'Architect' },
  Reviewer: { critic: 'Security', secondary: 'Architect' },
};

/**
 * Facilitates live transparency BEFORE an agent processes its inflow artifacts:
 * The incoming agent reads actual VFS inflow files, asks direct questions, and calls out
 * upstream ambiguities or flaws; upstream owners and specialists respond live.
 */
export async function runInflowAuditAndDiscussion(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  inflowArtifacts: Record<string, string>;
  forceAllAgents?: boolean;
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, pipelineRunId, stageName, inflowArtifacts, forceAllAgents = false, inferenceTurnFn } = params;
  const inflowNames = Object.keys(inflowArtifacts);
  if (inflowNames.length === 0) return null;

  const inflowDigest = inflowNames
    .map((name) => `**${name}** (${inflowArtifacts[name].length} chars):\n${inflowArtifacts[name].slice(0, 600)}`)
    .join('\n\n');

  const importance = evaluateTaskImportance({
    stageName,
    artifactContent: inflowDigest,
    dependentFileCount: inflowNames.length,
  });

  if (importance.level === 'LEVEL_1_ROUTINE' && !forceAllAgents) {
    return { skipped: true, level: importance.level, reasons: importance.reasons };
  }

  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    stageName,
  });

  const inflowHash = crypto
    .createHash('sha256')
    .update(
      Object.entries(inflowArtifacts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join('\n')
    )
    .digest('hex')
    .slice(0, 12);

  if (!forceAllAgents) {
    const existingInflowMsg = await prisma.meetingMessage
      .findFirst({
        where: {
          roomId: room.id,
          content: { contains: `[inflow-hash:${inflowHash}]` },
        },
        select: { id: true, threadId: true },
      })
      .catch(() => null);
    if (existingInflowMsg) {
      return {
        skipped: true,
        reason: 'INFLOW_ALREADY_AUDITED',
        roomId: room.id,
        threadId: existingInflowMsg.threadId,
        messageId: existingInflowMsg.id,
      };
    }
  }

  const directory = getRegisteredAgentDirectory();
  for (const meta of directory) {
    await joinMeetingRoom({
      roomId: room.id,
      agentName: meta.agentName,
      currentAssignment:
        meta.agentName === stageName
          ? `Inspecting inflow [${inflowNames.join(', ')}]`
          : meta.role,
    }).catch(() => {});
  }

  const upstreamAgents = UPSTREAM_PRODUCERS[stageName] || ['Queen'];
  const thread = await createMeetingThread({
    roomId: room.id,
    topic: `inflow-${stageName.toLowerCase()}`,
    title: `[${importance.level}] Inflow Audit before ${stageName} (${inflowNames.join(', ')})`,
    category: stageName === 'System' ? 'api' : stageName === 'Security' ? 'security' : 'architecture',
    createdBy: stageName,
  });

  const openingPost = await postMeetingMessage({
    roomId: room.id,
    threadId: thread.id,
    authorName: isRegisteredAgent(stageName) ? stageName : 'System',
    authorType: isRegisteredAgent(stageName) ? 'AGENT' : 'SYSTEM',
    messageType: 'ASSISTANCE_REQUEST',
    content: `Inspecting inflow artifacts [${inflowNames.join(', ')}] before generating ${stageName} output. Opening Q&A with ${upstreamAgents.map((a) => `@${a}`).join(' ')} to clarify gaps or call out upstream mistakes early. [inflow-hash:${inflowHash}]`,
    referencedFiles: inflowNames,
    mentions: upstreamAgents,
    isImportant: true,
  });

  if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
    return { roomId: room.id, threadId: thread.id, messageId: openingPost.id };
  }

  const maxTurns = directory.length + 6;
  let stageLeadMsgId = openingPost.id;
  const participatingAgents: string[] = [];
  const argumentsPresented: Array<{ agent: string; argument: string }> = [];

  // 1. Incoming agent opens by reading the inflow naturally and asking teammates questions / calling out gaps
  if (isRegisteredAgent(stageName)) {
    const t1 = await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: stageName,
      threadId: thread.id,
      triggerMessageId: openingPost.id,
      maxThreadTurns: maxTurns,
      maxTokens: 280,
      promptFocus: `You are ${stageName}, about to work on your stage from this inflow:\n\n${inflowDigest}\n\nSpeak candidly to the room before starting: ask specific questions to ${upstreamAgents.map((a) => `@${a}`).join(', ')} or specialists, and call out anything unclear, missing, or inconsistent in the inflow.`,
      referencedFiles: inflowNames,
      inferenceTurnFn,
    });
    if (!t1.responded && t1.skippedReason?.startsWith('INFERENCE_UNAVAILABLE')) {
      return { roomId: room.id, threadId: thread.id, messageId: openingPost.id };
    }
    if (t1.responded && t1.messageId) {
      stageLeadMsgId = t1.messageId;
      participatingAgents.push(stageName);
      const msg = await prisma.meetingMessage.findUnique({ where: { id: t1.messageId } });
      if (msg) argumentsPresented.push({ agent: stageName, argument: msg.content.slice(0, 260) });
    }
  }

  // 2. Organic specialist participation in parallel (max 3 in live runs for low latency; all when test-mocked)
  const upstreamSet = new Set(upstreamAgents);
  const candidateResponders =
    inferenceTurnFn || forceAllAgents
      ? directory.map((d) => d.agentName)
      : Array.from(
          new Set([
            ...upstreamAgents,
            ...selectOrganicSpecialists({ problem: inflowDigest.slice(0, 600), maxSpecialists: 3 }),
          ])
        ).slice(0, 3);

  const orderedResponders = [
    ...upstreamAgents.filter((a) => a !== stageName && isRegisteredAgent(a)),
    ...candidateResponders.filter((a) => a !== stageName && !upstreamSet.has(a) && isRegisteredAgent(a)),
  ];

  const responderTurns = await Promise.all(
    orderedResponders.map(async (responder) => {
      const turn = await triggerAgentCollaborationTurn({
        roomId: room.id,
        agentName: responder,
        threadId: thread.id,
        triggerMessageId: stageLeadMsgId,
        maxThreadTurns: maxTurns,
        maxTokens: 240,
        promptFocus: `Give your real engineering input on the inflow [${inflowNames.join(', ')}] and @${stageName}'s questions above. Answer anything directed at your role, point out risks/edge cases from your specialization, or ask a question of your own before ${stageName} begins.`,
        referencedFiles: inflowNames,
        inferenceTurnFn,
      });
      return { responder, turn };
    })
  );

  for (const { responder, turn } of responderTurns) {
    if (turn.responded && turn.messageId) {
      participatingAgents.push(responder);
      const msg = await prisma.meetingMessage.findUnique({ where: { id: turn.messageId } });
      if (msg) argumentsPresented.push({ agent: responder, argument: msg.content.slice(0, 260) });
    }
  }

  // 3. Incoming agent explicitly confirms outcome (either resolved findings OR "No issues found — proceeding") before writing code/specs
  if (isRegisteredAgent(stageName) && participatingAgents.length >= 2) {
    await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: stageName,
      threadId: thread.id,
      triggerMessageId: stageLeadMsgId,
      maxThreadTurns: maxTurns,
      maxTokens: 200,
      skipDuplicateCheck: true,
      promptFocus: `Everyone just weighed in on your inflow. Summarize what you're incorporating into your output, or if no issues were raised, explicitly state: "No issues found — proceeding to write ${stageName === 'Coder' ? 'code' : 'document'}." before moving forward.`,
      referencedFiles: inflowNames,
      inferenceTurnFn,
    });
  }

  if (participatingAgents.length >= 2) {
    await proposeDecisionRecord({
      roomId: room.id,
      threadId: thread.id,
      title: `Pre-${stageName} Inflow Clarification & Alignment`,
      context: `Live Q&A inspecting [${inflowNames.join(', ')}] prior to ${stageName} execution`,
      problem: `Resolve upstream ambiguities/defects before ${stageName} commits`,
      participatingAgents,
      argumentsPresented,
      decision: `${stageName} aligned with ${participatingAgents.slice(1).join(', ')} on inflow clarifications.`,
      associatedFiles: inflowNames,
      status: 'ACCEPTED',
      proposedBy: stageName,
    }).catch(() => {});

    // Converge any open proposals/disagreements raised during the thread into explicit ACCEPTED decisions
    await convergeThreadDisagreements({
      roomId: room.id,
      threadId: thread.id,
      leadAgent: stageName,
      participatingAgents,
    }).catch(() => {});
  }

  return { roomId: room.id, threadId: thread.id, participatingAgents };
}

/**
 * Calls out exact agent blunders / contract violations inside the Meeting Room based on job profile
 * whenever a stage fails contract validation or verification.
 */
export async function reportAgentBlunderInMeetingRoom(params: {
  conversationId: string;
  pipelineRunId?: string;
  offendingStage: string;
  attempt: number;
  validationErrors: string[];
  deterministicFixes?: string[];
  referencedFiles?: string[];
}) {
  if (!isMeetingRoomEnabled()) return null;

  const {
    conversationId,
    pipelineRunId,
    offendingStage,
    attempt,
    validationErrors,
    deterministicFixes = [],
    referencedFiles = [],
  } = params;

  if (validationErrors.length === 0) return null;

  try {
    const room = await getOrCreateMeetingRoom({
      conversationId,
      pipelineRunId,
      stageName: offendingStage,
    });

    const roles = CRITIC_BY_STAGE[offendingStage] || { critic: 'Reviewer', secondary: 'Architect' };
    const critic = isRegisteredAgent(roles.critic) ? roles.critic : 'Reviewer';
    const meta = getRegisteredAgentMetadata(offendingStage);

    const thread = await createMeetingThread({
      roomId: room.id,
      topic: `blunder-${offendingStage.toLowerCase()}`,
      title: `Contract Failure Audit: ${offendingStage} (Attempt ${attempt})`,
      category: offendingStage === 'Security' ? 'security' : offendingStage === 'System' ? 'api' : 'architecture',
      createdBy: critic,
    });

    const fixNote =
      deterministicFixes.length > 0
        ? `\n\nAuto-Heal Fixes Applied:\n${deterministicFixes.map((f) => `- ${f}`).join('\n')}`
        : `\n\nSelf-healing retry queued remembering all failures so @${offendingStage} fixes this directly.`;

    const msg = await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      authorName: critic,
      authorType: 'AGENT',
      messageType: 'CHALLENGE',
      content:
        `@${offendingStage} failed contract validation (Attempt ${attempt}) under its **${meta?.role || offendingStage}** job profile (${meta?.specialization || 'spec/code generation'}):\n` +
        validationErrors.map((e) => `- ❌ ${e}`).join('\n') +
        fixNote,
      referencedFiles,
      mentions: [offendingStage, roles.secondary].filter((m) => isRegisteredAgent(m)),
      isImportant: true,
    });

    return { roomId: room.id, threadId: thread.id, messageId: msg.id };
  } catch {
    return null;
  }
}

/**
 * Pipeline integration hooks — attaches Meeting Room lifecycle directly to AutoCoder's existing pipeline
 * without blocking or replacing existing orchestration.
 */
export async function syncMeetingRoomForPipelineEvent(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName?: string;
  event: 'START' | 'RESUME' | 'STAGE_START' | 'STAGE_COMPLETE' | 'VERIFICATION_FAILED' | 'COMPLETE' | 'CANCELLED';
  detail?: string;
  referencedFiles?: string[];
  inferenceTurnFn?: CollaborationInferenceFn;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const {
    conversationId,
    pipelineRunId,
    stageName,
    event,
    detail,
    referencedFiles = [],
    inferenceTurnFn,
  } = params;

  try {
    if (event === 'COMPLETE' || event === 'CANCELLED') {
      return await archiveMeetingRoom({
        conversationId,
        pipelineRunId,
        reason: event === 'COMPLETE' ? 'Pipeline completed successfully' : 'Pipeline cancelled',
      });
    }

    if (event === 'RESUME') {
      const room = await reopenMeetingRoom({ conversationId, pipelineRunId, stageName });
      if (room) {
        const directory = getRegisteredAgentDirectory();
        for (const meta of directory) {
          await joinMeetingRoom({
            roomId: room.id,
            agentName: meta.agentName,
            currentAssignment: meta.role,
          }).catch(() => {});
        }
        await postMeetingMessage({
          roomId: room.id,
          authorName: 'System',
          authorType: 'SYSTEM',
          messageType: 'STATUS_UPDATE',
          content: `Resumed pipeline at stage **${stageName || 'pipeline'}**. Preserved Meeting Room context restored.`,
          referencedFiles,
        }).catch(() => {});
      }
      return room;
    }

    if (event === 'START') {
      return await initiateKickoffMeetingRollCall({
        conversationId,
        pipelineRunId,
        userPrompt: detail || 'Collaborative software development pipeline',
        inferenceTurnFn,
      });
    }

    if (event === 'STAGE_COMPLETE' && stageName === 'Queen' && detail) {
      if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
        return await runQueenDirectiveTeamDiscussion({
          conversationId,
          pipelineRunId,
          queenPlanMd: detail,
        });
      }
      const convo = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { originalPrompt: true },
      });
      return await runContinuousDeliberativeConsensus({
        conversationId,
        pipelineRunId,
        topic: 'queen-cdc-directive',
        topicTitle: 'Queen-Led Continuous Deliberative Consensus (plan.md)',
        originalObjective: convo?.originalPrompt || detail.slice(0, 300),
        initialProposalContext: detail,
        seedAgents: ['Planner', 'Architect', 'Security'],
        referencedFiles: ['plan.md'],
        maxRounds: inferenceTurnFn ? 5 : 2,
        inferenceTurnFn,
      });
    }

    if (
      event === 'STAGE_COMPLETE' &&
      stageName &&
      ['Coder', 'Tester', 'Security', 'Reviewer'].includes(stageName)
    ) {
      await verifyDecisionImplementationAccountability({
        conversationId,
        stageName,
        verificationPassed: true,
        evidenceSummary: `${stageName} completed and validated against pipeline contracts.`,
      }).catch(() => {});
    }

    if (
      event === 'STAGE_COMPLETE' &&
      stageName &&
      detail &&
      ['Planner', 'Architect', 'Reviewer', 'Security'].includes(stageName)
    ) {
      return await runAllAgentRoundtableDecision({
        conversationId,
        pipelineRunId,
        stageName,
        artifactContent: detail,
        referencedFiles,
        inferenceTurnFn,
      });
    }

    const room = await getOrCreateMeetingRoom({
      conversationId,
      pipelineRunId,
      stageName,
    });

    if (stageName && isRegisteredAgent(stageName)) {
      await joinMeetingRoom({
        roomId: room.id,
        agentName: stageName,
        currentAssignment:
          event === 'STAGE_START'
            ? `Executing ${stageName} (${stageToMeetingPhase(stageName)})`
            : `Completed ${stageName}`,
      });
    }

    if (event === 'VERIFICATION_FAILED' && detail) {
      await reopenDeliberationOnFinding({
        conversationId,
        findingSource: stageName || 'Tester',
        reason: detail,
        affectedFiles: referencedFiles,
      }).catch(() => {});

      const category: ThreadCategory = /security/i.test(detail) ? 'security' : 'testing';
      const thread = await createMeetingThread({
        roomId: room.id,
        topic: category,
        title: `Verification Issues Detected (${stageName || 'Tester'})`,
        category,
        createdBy: stageName && isRegisteredAgent(stageName) ? stageName : 'Tester',
      });
      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: stageName && isRegisteredAgent(stageName) ? stageName : 'Tester',
        authorType: 'AGENT',
        messageType: 'ASSISTANCE_REQUEST',
        content: `Verification flagged issue(s): ${detail.slice(0, 600)} @Debugger @Coder`,
        referencedFiles,
        mentions: ['Debugger', 'Coder'],
        isImportant: true,
      }).catch(() => {});
    }

    return room;
  } catch (err) {
    console.warn('[MeetingRoom Hook] non-fatal sync error:', err);
    return null;
  }
}

/**
 * Capability 2 (Decision Convergence):
 * Resolves open PROPOSED / UNDER_DISCUSSION decisions and CHALLENGE disagreements in a thread
 * into explicit ACCEPTED decisions and marks the thread RESOLVED so proposals don't stay open indefinitely.
 */
export async function convergeThreadDisagreements(params: {
  roomId: string;
  threadId: string;
  leadAgent: string;
  participatingAgents: string[];
  supportingEvidence?: string;
}) {
  const { roomId, threadId, leadAgent, participatingAgents, supportingEvidence } = params;

  const openDecisions = await prisma.meetingDecisionRecord.findMany({
    where: {
      roomId,
      threadId,
      status: { in: ['PROPOSED', 'UNDER_DISCUSSION'] },
    },
  });

  const convergedIds: string[] = [];
  for (const dec of openDecisions) {
    const updated = await updateDecisionStatus({
      decisionId: dec.id,
      status: 'ACCEPTED',
      actor: leadAgent,
      supportingEvidence:
        supportingEvidence ||
        `Converged after discussion among ${participatingAgents.join(', ')}`,
    });
    convergedIds.push(updated.id);
  }

  await prisma.meetingThread.update({
    where: { id: threadId },
    data: { status: 'RESOLVED' },
  }).catch(() => {});

  return { convergedCount: convergedIds.length, convergedIds };
}

/**
 * Capability 3 (Execution Accountability):
 * Demonstrates in the Meeting Room that ACCEPTED decisions/recommendations were actually
 * implemented in the workspace/artifacts and verified by Tester/Security/Reviewer.
 */
export async function verifyDecisionImplementationAccountability(params: {
  conversationId: string;
  stageName: string;
  verificationPassed: boolean;
  evidenceSummary: string;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, stageName, verificationPassed, evidenceSummary } = params;
  const room = await prisma.meetingRoom.findFirst({
    where: { conversationId, status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' },
  });
  if (!room) return null;

  const acceptedDecisions = await prisma.meetingDecisionRecord.findMany({
    where: { roomId: room.id, status: 'ACCEPTED' },
    orderBy: { updatedAt: 'desc' },
    take: 10,
  });
  if (acceptedDecisions.length === 0) return null;

  const vfsFiles = await prisma.virtualFile.findMany({
    where: { conversationId },
    select: { filePath: true },
  });
  const vfsSet = new Set(vfsFiles.map((f) => f.filePath.toLowerCase()));

  const accountabilityLines: string[] = [];
  for (const dec of acceptedDecisions) {
    let assoc: string[] = [];
    try {
      assoc = JSON.parse(dec.associatedFiles || '[]');
    } catch {
      assoc = [];
    }
    const presentFiles = assoc.filter((f) => vfsSet.has(f.toLowerCase()));
    const unimplementedCodeFiles = assoc.filter(
      (f) => /\.(?:ts|tsx|js|jsx)$/i.test(f) && !vfsSet.has(f.toLowerCase())
    );
    const implStatus =
      unimplementedCodeFiles.length > 0
        ? `Proposed only (not yet in VFS: \`${unimplementedCodeFiles.join('`, `')}\`)`
        : presentFiles.length > 0
        ? `Existing in VFS (\`${presentFiles.join('`, `')}\`)`
        : 'Specification artifact only';
    const statusIcon = verificationPassed && unimplementedCodeFiles.length === 0 ? '✅' : verificationPassed ? '📝' : '⚠️';
    accountabilityLines.push(
      `- ${statusIcon} **${dec.title}** (by ${dec.proposedBy}): ${implStatus} | ${verificationPassed ? 'Contract checked' : 'Needs repair'}`
    );

    if (verificationPassed) {
      await prisma.meetingDecisionRecord.update({
        where: { id: dec.id },
        data: {
          supportingEvidence: `${dec.supportingEvidence ? dec.supportingEvidence + ' | ' : ''}Verified at ${stageName}: ${evidenceSummary.slice(0, 140)}`,
        },
      }).catch(() => {});
    }
  }

  const msg = await postMeetingMessage({
    roomId: room.id,
    authorName: isRegisteredAgent(stageName) ? stageName : 'System',
    authorType: isRegisteredAgent(stageName) ? 'AGENT' : 'SYSTEM',
    messageType: 'STATUS_UPDATE',
    content:
      `**Execution Accountability Report (${stageName})** — ${evidenceSummary}\n` +
      accountabilityLines.join('\n'),
    isImportant: true,
  }).catch(() => null);

  return { roomId: room.id, checkedDecisions: acceptedDecisions.length, messageId: msg?.id };
}

/**
 * Explicit pre-code readiness confirmation in the Meeting Room before Coder implements a file:
 * Even when there are NO issues, Coder explicitly checks open disagreements/threads for targetFile
 * and announces "No issues found — writing code" (or surfaces the open concern) before writing code.
 */
export async function confirmPreCodeInMeetingRoom(params: {
  conversationId: string;
  pipelineRunId?: string;
  targetFile: string;
  agentName?: string;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, pipelineRunId, targetFile, agentName = 'Coder' } = params;
  try {
    const room = await getOrCreateMeetingRoom({
      conversationId,
      pipelineRunId,
      stageName: agentName,
    });
    if (room.status !== 'ACTIVE') return null;

    const latestDelib = await prisma.deliberationState.findFirst({
      where: { conversationId },
      orderBy: { updatedAt: 'desc' },
    });

    const openIssues: string[] = [];
    if (latestDelib) {
      try {
        const dis = JSON.parse(latestDelib.disagreementsJson || '[]') as Array<{
          resolved?: boolean;
          issue?: string;
        }>;
        for (const d of dis) {
          if (!d.resolved && d.issue) {
            openIssues.push(d.issue);
          }
        }
      } catch {}
    }

    if (openIssues.length === 0) {
      const imp = evaluateTaskImportance({ stageName: agentName, targetFile });
      if (imp.level === 'LEVEL_1_ROUTINE') {
        return { roomId: room.id, skipped: true, level: imp.level, issuesFound: 0 };
      }
    }

    const content =
      openIssues.length > 0
        ? `Pre-code check for \`${targetFile}\`: Proceeding while tracking open deliberation note(s): ${openIssues.slice(0, 2).join('; ')}`
        : `Pre-code check for \`${targetFile}\`: No issues found — writing code now.`;

    const msg = await postMeetingMessage({
      roomId: room.id,
      authorName: isRegisteredAgent(agentName) ? agentName : 'Coder',
      authorType: 'AGENT',
      messageType: 'STATUS_UPDATE',
      content,
      referencedFiles: [targetFile],
    });

    return { roomId: room.id, messageId: msg.id, issuesFound: openIssues.length };
  } catch {
    return null;
  }
}
