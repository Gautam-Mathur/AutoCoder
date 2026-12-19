import crypto from 'crypto';
import { prisma } from '../../../db';
import {
  InferenceOptions,
  InferenceTurnResult,
  Message,
  runInferenceTurn,
} from '../../inference';
import {
  getPipelineAbortSignal,
  isAbortError,
  isPipelineAborted,
  pipelineEvents,
} from '../pipeline-lifecycle';
import { AGENT_DEFS } from '../agents';
import { readVirtualFile } from '../vfs';
import {
  isMeetingRoomEnabled,
  sanitizePublicDiscussionContent,
  SECURITY_BOUNDARY_NOTICE,
} from './config';
import { getRegisteredAgentDirectory, getRegisteredAgentMetadata, isRegisteredAgent } from './directory';
import {
  createMeetingThread,
  getOrCreateMeetingRoom,
  isSemanticallyDuplicateMessage,
  joinMeetingRoom,
  postMeetingMessage,
  proposeDecisionRecord,
  updateDecisionStatus,
} from './room-service';
import { checkUnsupportedClaims } from './validation-integrity';
import { buildQueenSpecificQuestion } from './organic-collaboration';
import {
  buildDraftReviewBatches,
  buildRequirementReferenceIndex,
  consolidateFindings,
  detectDeterministicFindingViolation,
  parseDraftIntoSections,
  SECURITY_INVARIANTS_VERSION,
  validateRequirementReference,
  verifyFindingAgainstDraft,
  type StructuredReviewFinding,
} from './draft-review-grounding';
import {
  markTraceTimestamp,
  recordTraceMetrics,
  startExecutionTrace,
} from '../runtime/telemetry';

const DISAGREEMENT_STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'missing', 'lack', 'regarding',
  'about', 'should', 'could', 'would', 'there', 'their', 'which', 'into',
  'challenge', 'unverified', 'claim', 'current', 'interpretation', 'detail',
  'details', 'specification', 'specify', 'insufficient', 'specificity',
]);

function findMatchingOpenDisagreement(
  candidateText: string,
  disagreements: DeliberationDisagreement[]
): DeliberationDisagreement | undefined {
  const open = disagreements.filter((d) => !d.resolved);
  if (open.length === 0) return undefined;
  const extractTerms = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !DISAGREEMENT_STOPWORDS.has(w))
    );
  const candTerms = extractTerms(candidateText);
  return open.find((d) => {
    if (isSemanticallyDuplicateMessage(candidateText, [d.issue], 0.58)) return true;
    if (candTerms.size < 2) return false;
    const issueTerms = extractTerms(d.issue);
    if (issueTerms.size < 2) return false;
    let overlap = 0;
    for (const t of candTerms) {
      if (issueTerms.has(t)) overlap++;
    }
    return overlap / Math.min(candTerms.size, issueTerms.size) >= 0.5;
  });
}

export type EpistemicType =
  | 'VERIFIED_FACT'
  | 'TECHNICAL_REASONING'
  | 'ASSUMPTION'
  | 'PREFERENCE'
  | 'UNVERIFIED_CLAIM';

export type ArgumentStance =
  | 'PROPOSE'
  | 'CHALLENGE'
  | 'CLARIFY'
  | 'REVISE_POSITION'
  | 'WITHDRAW'
  | 'ACKNOWLEDGE'
  | 'SUPPORT';

export interface DeliberationProposal {
  id: string;
  author: string;
  title: string;
  summary: string;
  status: 'ACTIVE' | 'REVISED' | 'ACCEPTED' | 'REJECTED';
}

export interface DeliberationArgument {
  id: string;
  round: number;
  agent: string;
  directedTo: string;
  stance: ArgumentStance;
  epistemicType: EpistemicType;
  proposalId?: string;
  content: string;
  disagreementTopic?: string;
}

export interface DeliberationDisagreement {
  id: string;
  issue: string;
  parties: string[];
  assumptions: string[];
  resolved: boolean;
  resolutionNote?: string;
}

export interface DeliberationPositionChange {
  round: number;
  agent: string;
  fromPosition: string;
  toPosition: string;
  reason: string;
}

export interface DeliberationQuestion {
  id: string;
  askedBy: string;
  directedTo: string;
  question: string;
  resolved: boolean;
  answer?: string;
}

export interface RejectedAlternative {
  proposal: string;
  reason: string;
}

export interface QueenGateCriteria {
  objectiveAlignment: boolean;
  technicalCoherence: boolean;
  feasibility: boolean;
  qualityAndSafety: boolean;
  reasonedAgreement: boolean;
}

export interface QueenFinalOutcome {
  decision: string;
  interpretation: string;
  rationale: string;
  collectiveContributions: string[];
  rejectedAlternatives: RejectedAlternative[];
  unresolvedRisks: string[];
  implementationPlan: string[];
  validationCriteria: string[];
}

export interface ObservableDeliberationLog {
  round: number;
  actor: string;
  addressedTo: string;
  topicOrProposal: string;
  stance?: ArgumentStance;
  positionChanged?: boolean;
  queenAction?: 'CONTINUE' | 'CONCLUDE' | 'NEEDS_CLARIFICATION' | 'REOPEN';
  reason: string;
}

export type DeliberationInferenceFn = (
  messages: Message[],
  options?: InferenceOptions
) => Promise<InferenceTurnResult>;

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractJsonObject(raw: string): Record<string, any> | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = sanitizePublicDiscussionContent(raw);
  const fenced = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned.trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

function emitDeliberationLog(conversationId: string, log: ObservableDeliberationLog) {
  pipelineEvents.emit(`event:${conversationId}`, {
    type: 'DELIBERATION_LOG',
    agent: log.actor,
    message: `[CDC Round ${log.round}] ${log.actor} -> ${log.addressedTo} (${log.stance || log.queenAction}): ${log.reason}`,
    data: log,
  });
}

export function formatQueenFinalOutcomeMarkdown(outcome: QueenFinalOutcome): string {
  return [
    `**DECISION:** ${outcome.decision}`,
    `**INTERPRETATION:** ${outcome.interpretation}`,
    `**RATIONALE:** ${outcome.rationale}`,
    `**COLLECTIVE CONTRIBUTIONS:**\n${
      outcome.collectiveContributions.length > 0
        ? outcome.collectiveContributions.map((c) => `- ${c}`).join('\n')
        : '- Synthesized across team inputs'
    }`,
    `**REJECTED ALTERNATIVES:**\n${
      outcome.rejectedAlternatives.length > 0
        ? outcome.rejectedAlternatives.map((r) => `- ${r.proposal}: ${r.reason}`).join('\n')
        : '- None explicitly proposed'
    }`,
    `**UNRESOLVED RISKS:**\n${
      outcome.unresolvedRisks.length > 0
        ? outcome.unresolvedRisks.map((r) => `- ${r}`).join('\n')
        : '- None identified'
    }`,
    `**IMPLEMENTATION PLAN:**\n${
      outcome.implementationPlan.length > 0
        ? outcome.implementationPlan.map((s, idx) => `${idx + 1}. ${s}`).join('\n')
        : '1. Execute downstream stages according to approved decision'
    }`,
    `**VALIDATION CRITERIA:**\n${
      outcome.validationCriteria.length > 0
        ? outcome.validationCriteria.map((v) => `- ${v}`).join('\n')
        : '- Verify functional alignment, security boundaries, and build/test pass'
    }`,
  ].join('\n\n');
}

function summarizeDeliberationMemory(state: {
  originalObjective: string;
  queenInterpretation: string;
  constraints: string[];
  proposals: DeliberationProposal[];
  args: DeliberationArgument[];
  disagreements: DeliberationDisagreement[];
  positionChanges: DeliberationPositionChange[];
  questions: DeliberationQuestion[];
  rejected: RejectedAlternative[];
}): string {
  const parts: string[] = [
    `Original Objective: ${state.originalObjective}`,
    `Queen Current Interpretation: ${state.queenInterpretation}`,
  ];

  if (state.constraints.length > 0) {
    parts.push(`Constraints:\n${state.constraints.map((c) => `- ${c}`).join('\n')}`);
  }
  if (state.proposals.length > 0) {
    parts.push(
      `Active Proposals:\n${state.proposals
        .map((p) => `- [${p.id} | ${p.status}] ${p.title} (by ${p.author}): ${p.summary}`)
        .join('\n')}`
    );
  }
  if (state.disagreements.length > 0) {
    parts.push(
      `Disagreements:\n${state.disagreements
        .map(
          (d) =>
            `- [${d.resolved ? 'RESOLVED' : 'OPEN'}] ${d.issue} (Parties: ${d.parties.join(', ')}; Assumptions: ${d.assumptions.join('; ')})`
        )
        .join('\n')}`
    );
  }
  if (state.questions.filter((q) => !q.resolved).length > 0) {
    parts.push(
      `Unresolved Questions:\n${state.questions
        .filter((q) => !q.resolved)
        .map((q) => `- ${q.askedBy} -> @${q.directedTo}: ${q.question}`)
        .join('\n')}`
    );
  }
  if (state.positionChanges.length > 0) {
    parts.push(
      `Position Changes:\n${state.positionChanges
        .map((pc) => `- [R${pc.round}] ${pc.agent}: "${pc.fromPosition}" -> "${pc.toPosition}" (${pc.reason})`)
        .join('\n')}`
    );
  }
  if (state.rejected.length > 0) {
    parts.push(
      `Rejected Alternatives:\n${state.rejected.map((r) => `- ${r.proposal}: ${r.reason}`).join('\n')}`
    );
  }
  if (state.args.length > 0) {
    parts.push(
      `Recent Technical Arguments (Do NOT repeat points already stated):\n${state.args
        .slice(-14)
        .map(
          (a) =>
            `- [R${a.round}] ${a.agent} -> ${a.directedTo} (${a.stance} | ${a.epistemicType}): ${a.content}`
        )
        .join('\n')}`
    );
  }

  return parts.join('\n\n');
}

export function allQueenCriteriaSatisfied(c?: Partial<QueenGateCriteria> | null): boolean {
  if (!c) return false;
  return Boolean(
    c.objectiveAlignment &&
      c.technicalCoherence &&
      c.feasibility &&
      c.qualityAndSafety &&
      c.reasonedAgreement
  );
}

/**
 * Reopens an existing deliberation when downstream implementation, testing, debugging,
 * security, or review exposes a fundamental flaw (Section 8).
 */
export async function reopenDeliberationOnFinding(params: {
  conversationId: string;
  findingSource: string;
  reason: string;
  affectedFiles?: string[];
  newEvidence?: string;
}) {
  if (!isMeetingRoomEnabled()) return null;

  const { conversationId, findingSource, reason, affectedFiles = [], newEvidence } = params;
  const state = await prisma.deliberationState.findFirst({
    where: { conversationId },
    orderBy: { updatedAt: 'desc' },
  });
  if (!state) return null;

  const disagreements = safeParseJson<DeliberationDisagreement[]>(state.disagreementsJson, []);
  const questions = safeParseJson<DeliberationQuestion[]>(state.unresolvedQuestionsJson, []);

  const issueLabel = newEvidence
    ? `Implementation finding from ${findingSource}: ${reason.slice(0, 200)} (New Evidence: ${newEvidence.slice(0, 120)})`
    : `Implementation finding from ${findingSource}: ${reason.slice(0, 260)}`;

  // Priority 6: Do not allow the exact same issue to reopen repeatedly without new evidence
  const normalizedReason = reason.trim().toLowerCase();
  const alreadyTracked = disagreements.some(
    (d) =>
      isSemanticallyDuplicateMessage(issueLabel, [d.issue], 0.75) ||
      (normalizedReason.length >= 12 && d.issue.toLowerCase().includes(normalizedReason))
  );
  if (alreadyTracked && !newEvidence) {
    return state;
  }

  disagreements.push({
    id: `dis-${disagreements.length + 1}`,
    issue: issueLabel,
    parties: [findingSource, 'Queen', 'Architect'],
    assumptions: ['Prior design/assumption contradicted during implementation/verification'],
    resolved: false,
  });

  questions.push({
    id: `q-${questions.length + 1}`,
    askedBy: findingSource,
    directedTo: 'Queen',
    question: `How should we revise the approved design given: ${reason.slice(0, 240)}?`,
    resolved: false,
  });

  const updated = await prisma.deliberationState.update({
    where: { id: state.id },
    data: {
      status: 'REOPENED',
      disagreementsJson: JSON.stringify(disagreements),
      unresolvedQuestionsJson: JSON.stringify(questions),
      lastAssessmentReason: `Reopened by ${findingSource}: ${reason.slice(0, 200)}`,
    },
  });

  await postMeetingMessage({
    roomId: state.roomId,
    threadId: state.threadId,
    authorName: isRegisteredAgent(findingSource) ? findingSource : 'System',
    authorType: isRegisteredAgent(findingSource) ? 'AGENT' : 'SYSTEM',
    messageType: 'CHALLENGE',
    content: `@Queen @Architect Reopening deliberation due to implementation finding: ${reason}`,
    referencedFiles: affectedFiles,
    mentions: ['Queen', 'Architect'],
    isImportant: true,
  }).catch(() => {});

  emitDeliberationLog(conversationId, {
    round: state.roundCount,
    actor: findingSource,
    addressedTo: 'Queen',
    topicOrProposal: reason.slice(0, 80),
    queenAction: 'REOPEN',
    reason: `Implementation finding reopened deliberation: ${reason.slice(0, 140)}`,
  });

  return updated;
}

export interface RunContinuousDeliberationParams {
  conversationId: string;
  pipelineRunId?: string;
  topic: string;
  topicTitle: string;
  originalObjective: string;
  initialProposalContext: string;
  seedAgents?: string[];
  referencedFiles?: string[];
  maxRounds?: number;
  signal?: AbortSignal;
  inferenceTurnFn?: DeliberationInferenceFn;
}

export interface ContinuousDeliberationResult {
  roomId: string;
  threadId: string;
  deliberationId: string;
  status: 'CONCLUDED' | 'NEEDS_CLARIFICATION' | 'SKIPPED';
  roundsExecuted: number;
  decisionId?: string;
  finalOutcome?: QueenFinalOutcome;
  observableLogs: ObservableDeliberationLog[];
  participatingAgents: string[];
}

/**
 * Core Continuous Deliberative Consensus (CDC) Engine:
 * - Maintains persistent structured DeliberationState (Section 10)
 * - Allows repeated, targeted multi-agent turns (challenge, revise, withdraw, acknowledge)
 * - Requires epistemic labeling (facts vs reasoning vs assumptions vs unverified claims)
 * - Uses Queen Decision Gate across all 5 criteria (A-E) rather than fixed rounds or majority vote
 * - Prevents duplicate/zero-value loops & premature convergence
 */
export async function runContinuousDeliberativeConsensus(
  params: RunContinuousDeliberationParams
): Promise<ContinuousDeliberationResult> {
  if (!isMeetingRoomEnabled()) {
    throw new Error('Meeting Room feature is disabled by configuration.');
  }

  const {
    conversationId,
    pipelineRunId,
    topic,
    topicTitle,
    originalObjective,
    initialProposalContext,
    seedAgents = ['Planner', 'Architect', 'Security'],
    referencedFiles = [],
    maxRounds = 6,
    signal,
    inferenceTurnFn = runInferenceTurn,
  } = params;
  const effectiveSignal = signal || getPipelineAbortSignal(conversationId);
  if (isPipelineAborted(conversationId, effectiveSignal)) {
    throw new Error(`Deliberation aborted for conversation ${conversationId}.`);
  }

  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    objective: originalObjective,
    stageName: 'Queen',
  });

  if (room.status !== 'ACTIVE') {
    return {
      roomId: room.id,
      threadId: '',
      deliberationId: '',
      status: 'SKIPPED',
      roundsExecuted: 0,
      observableLogs: [],
      participatingAgents: [],
    };
  }

  const directory = getRegisteredAgentDirectory();
  for (const meta of directory) {
    await joinMeetingRoom({
      roomId: room.id,
      agentName: meta.agentName,
      currentAssignment: meta.role,
    }).catch(() => {});
  }

  const thread = await createMeetingThread({
    roomId: room.id,
    topic,
    title: topicTitle,
    category: 'architecture',
    createdBy: 'Queen',
  });

  // Load or create structured DeliberationState
  let stateRow = await prisma.deliberationState.create({
    data: {
      conversationId,
      roomId: room.id,
      threadId: thread.id,
      status: 'DELIBERATING',
      roundCount: 0,
      maxRounds,
      originalObjective,
      queenInterpretation: originalObjective,
      constraintsJson: '[]',
      activeProposalsJson: JSON.stringify([
        {
          id: 'P1',
          author: 'Queen',
          title: topicTitle,
          summary: initialProposalContext.slice(0, 800),
          status: 'ACTIVE',
        },
      ]),
      argumentsJson: '[]',
      disagreementsJson: '[]',
      positionChangesJson: '[]',
      unresolvedQuestionsJson: '[]',
      rejectedAlternativesJson: '[]',
    },
  });

  const observableLogs: ObservableDeliberationLog[] = [];
  const seenArgHashes = new Set<string>();
  const participatingSet = new Set<string>(['Queen']);

  const constraints = safeParseJson<string[]>(stateRow.constraintsJson, []);
  const proposals = safeParseJson<DeliberationProposal[]>(stateRow.activeProposalsJson, []);
  const args = safeParseJson<DeliberationArgument[]>(stateRow.argumentsJson, []);
  const disagreements = safeParseJson<DeliberationDisagreement[]>(stateRow.disagreementsJson, []);
  const positionChanges = safeParseJson<DeliberationPositionChange[]>(stateRow.positionChangesJson, []);
  const questions = safeParseJson<DeliberationQuestion[]>(stateRow.unresolvedQuestionsJson, []);
  const rejected = safeParseJson<RejectedAlternative[]>(stateRow.rejectedAlternativesJson, []);

  // Load referenced workspace files (bounded)
  const fileExcerpts: string[] = [];
  for (const fp of referencedFiles.slice(0, 2)) {
    const content = await readVirtualFile(conversationId, fp).catch(() => null);
    if (content) {
      fileExcerpts.push(`--- File: ${fp} ---\n${content.slice(0, 2200)}`);
    }
  }

  let nextSpeakers: string[] = seedAgents.filter((a) => isRegisteredAgent(a) && a !== 'Queen');
  let queenPromptDirective = `Evaluate the initial objective & context, challenge assumptions, and surface disagreements or missing constraints.`;

  const effectiveMaxRounds = inferenceTurnFn === runInferenceTurn ? Math.min(maxRounds, 2) : maxRounds;
  for (let round = 1; round <= effectiveMaxRounds; round++) {
    // 1. Targeted Agent Deliberation Turns (agents may speak repeatedly across rounds when needed)
    const speakersThisRound = Array.from(new Set(nextSpeakers)).slice(0, 3);
    for (const agentName of speakersThisRound) {
      const meta = getRegisteredAgentMetadata(agentName);
      if (!meta || AGENT_DEFS[agentName]?.modelTier === null) continue;

      const memoryText = summarizeDeliberationMemory({
        originalObjective,
        queenInterpretation: stateRow.queenInterpretation,
        constraints,
        proposals,
        args,
        disagreements,
        positionChanges,
        questions,
        rejected,
      });

      const inferredStage = referencedFiles.includes('architecture.md')
        ? 'Architect'
        : referencedFiles.includes('requirements.md')
        ? 'Planner'
        : referencedFiles.includes('plan.md') || room.phase === 'Planning'
        ? 'Queen'
        : '';
      const activeStageScope = STAGE_SCOPE_GUIDANCE[inferredStage] || '';
      const sysMsg = [
        `You are ${agentName} (${meta.role}) in AutoCoder's Continuous Deliberative Consensus (CDC).`,
        `STRICT ROLE BOUNDARY: ${meta.specialization}. Stay strictly within your assigned role — do NOT invent deliverables or demand out-of-stage details owned by other agents. @Queen enforces role discipline and caps discussion rounds.`,
        activeStageScope ? `DETERMINISTIC STAGE CONTRACT BOUNDARY (NON-NEGOTIABLE): ${activeStageScope}` : '',
        `DETERMINISTIC PIPELINE INVARIANTS (DO NOT DEBATE OR CONTRADICT): Client/browser modules must never import server/DB/Prisma modules directly; Next.js App Router and Pages Router must not collide; Authentication must match upstream scope ("Authentication: None" forbids protected endpoints, server auth requires an owning auth module).`,
        `You may propose, challenge another agent (or @Queen if flawed), clarify, revise your earlier position, withdraw an error, or acknowledge a superior solution.`,
        `Do NOT repeat arguments already in memory. Distinguish VERIFIED_FACT, TECHNICAL_REASONING, ASSUMPTION, PREFERENCE, and UNVERIFIED_CLAIM. Never fabricate evidence.`,
        `Respond STRICTLY with JSON: { "message": string, "directedTo": string, "stance": "PROPOSE"|"CHALLENGE"|"CLARIFY"|"REVISE_POSITION"|"WITHDRAW"|"ACKNOWLEDGE"|"SUPPORT", "epistemicType": "VERIFIED_FACT"|"TECHNICAL_REASONING"|"ASSUMPTION"|"PREFERENCE"|"UNVERIFIED_CLAIM", "challengesQueenInterpretation": boolean, "revisedFrom": string|null, "revisedTo": string|null, "revisionReason": string|null, "newDisagreement": string|null, "resolvedDisagreementId": string|null, "newQuestion": string|null, "alternativeProposal": { "title": string, "summary": string }|null, "nextNeededAgent": string|null }`,
        SECURITY_BOUNDARY_NOTICE,
      ]
        .filter(Boolean)
        .join('\n\n');

      const usrMsg = [
        memoryText,
        fileExcerpts.length > 0 ? `=== REFERENCED FILES ===\n${fileExcerpts.join('\n\n')}` : '',
        `=== ROUND ${round} FOCUS (Directed by @Queen) ===\n${queenPromptDirective}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const isLiveInference = inferenceTurnFn === runInferenceTurn;
      const speakerTrace = startExecutionTrace({
        agentName,
        conversationId,
        pipelineRunId: pipelineRunId || undefined,
        threadId: thread.id,
        mode: 'COLLABORATION',
        stageName: 'Queen',
        modelTier: AGENT_DEFS[agentName]?.modelTier ?? null,
      });

      let turnRes: InferenceTurnResult;
      try {
        if (isPipelineAborted(conversationId, effectiveSignal)) {
          throw new Error(`Deliberation aborted for conversation ${conversationId}.`);
        }
        turnRes = await inferenceTurnFn(
          [
            { role: 'system', content: sysMsg },
            { role: 'user', content: usrMsg },
          ],
          {
            agentName,
            mode: 'COLLABORATION',
            correlationId: speakerTrace.correlationId,
            conversationId,
            signal: effectiveSignal,
            temperature: Math.min(AGENT_DEFS[agentName].temperature ?? 0.3, 0.4),
            maxTokens: isLiveInference ? 220 : 450,
          }
        );
        markTraceTimestamp(speakerTrace.correlationId, 'completedAt');
        recordTraceMetrics(speakerTrace.correlationId, { status: 'COMPLETED' });
      } catch (err: any) {
        markTraceTimestamp(speakerTrace.correlationId, 'completedAt');
        recordTraceMetrics(speakerTrace.correlationId, { status: 'FAILED', failureReason: err?.message || String(err) });
        if (isAbortError(err, effectiveSignal) || isPipelineAborted(conversationId, effectiveSignal)) {
          throw err;
        }
        continue;
      }

      const parsed = extractJsonObject(turnRes.content);
      const rawMessage = sanitizePublicDiscussionContent(
        typeof parsed?.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : turnRes.content
      );
      if (!rawMessage) continue;

      // Deduplication / zero-value guard per agent
      const msgHash = crypto
        .createHash('sha256')
        .update(`${agentName}:${rawMessage.toLowerCase().trim()}`)
        .digest('hex');
      if (seenArgHashes.has(msgHash)) continue;
      seenArgHashes.add(msgHash);

      participatingSet.add(agentName);
      const stance: ArgumentStance = (parsed?.stance as ArgumentStance) || 'SUPPORT';
      const epistemicType: EpistemicType =
        (parsed?.epistemicType as EpistemicType) || 'TECHNICAL_REASONING';
      const directedTo = typeof parsed?.directedTo === 'string' && parsed.directedTo.trim()
        ? parsed.directedTo.trim()
        : 'Queen';

      args.push({
        id: `A${args.length + 1}`,
        round,
        agent: agentName,
        directedTo,
        stance,
        epistemicType,
        content: rawMessage,
      });

      const posChanged = Boolean(
        (stance === 'REVISE_POSITION' || stance === 'WITHDRAW' || stance === 'ACKNOWLEDGE') &&
          parsed?.revisedTo
      );
      if (posChanged) {
        positionChanges.push({
          round,
          agent: agentName,
          fromPosition: String(parsed?.revisedFrom || 'Prior position'),
          toPosition: String(parsed?.revisedTo),
          reason: String(parsed?.revisionReason || 'Addressed technical counterargument'),
        });
      }

      const candidateIssue =
        typeof parsed?.newDisagreement === 'string' && parsed.newDisagreement.trim()
          ? parsed.newDisagreement.trim()
          : stance === 'CHALLENGE'
          ? rawMessage.slice(0, 180)
          : '';
      if (candidateIssue) {
        const matchedExisting = findMatchingOpenDisagreement(candidateIssue, disagreements);
        if (matchedExisting) {
          if (!matchedExisting.parties.includes(agentName)) {
            matchedExisting.parties.push(agentName);
          }
        } else {
          disagreements.push({
            id: `D${disagreements.length + 1}`,
            issue: candidateIssue,
            parties: [agentName, directedTo],
            assumptions: [
              typeof parsed?.newDisagreement === 'string' && parsed.newDisagreement.trim()
                ? epistemicType === 'ASSUMPTION'
                  ? rawMessage.slice(0, 140)
                  : 'Requires verification'
                : epistemicType,
            ],
            resolved: false,
          });
        }
      }

      if (typeof parsed?.resolvedDisagreementId === 'string') {
        const targetDis = disagreements.find((d) => d.id === parsed.resolvedDisagreementId);
        if (targetDis) {
          targetDis.resolved = true;
          targetDis.resolutionNote = `Resolved by ${agentName} in round ${round}`;
        }
      }

      if (typeof parsed?.newQuestion === 'string' && parsed.newQuestion.trim()) {
        questions.push({
          id: `Q${questions.length + 1}`,
          askedBy: agentName,
          directedTo,
          question: parsed.newQuestion.trim(),
          resolved: false,
        });
      }

      if (parsed?.alternativeProposal?.title && parsed?.alternativeProposal?.summary) {
        proposals.push({
          id: `P${proposals.length + 1}`,
          author: agentName,
          title: String(parsed.alternativeProposal.title),
          summary: String(parsed.alternativeProposal.summary),
          status: 'ACTIVE',
        });
      }

      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: agentName,
        authorType: 'AGENT',
        messageType: stance === 'CHALLENGE' ? 'CHALLENGE' : stance === 'CLARIFY' ? 'ASSISTANCE_REQUEST' : 'DISCUSSION',
        content: `[${epistemicType}${posChanged ? ' | POSITION REVISED' : ''}] ${rawMessage}`,
        referencedFiles,
        mentions: isRegisteredAgent(directedTo) ? [directedTo] : [],
        isImportant: stance === 'CHALLENGE' || posChanged,
      });

      const logEntry: ObservableDeliberationLog = {
        round,
        actor: agentName,
        addressedTo: directedTo,
        topicOrProposal: topicTitle,
        stance,
        positionChanged: posChanged,
        reason: rawMessage.slice(0, 160),
      };
      observableLogs.push(logEntry);
      emitDeliberationLog(conversationId, logEntry);
    }

    // 2. Queen Central Evaluation & Decision Gate (Sections 2, 6, 7, 11)
    const memoryForQueen = summarizeDeliberationMemory({
      originalObjective,
      queenInterpretation: stateRow.queenInterpretation,
      constraints,
      proposals,
      args,
      disagreements,
      positionChanges,
      questions,
      rejected,
    });

    const isFinalBudgetRound = round >= maxRounds;
    const queenSys = [
      `You are Queen, central interpretation and decision authority of AutoCoder's Continuous Deliberative Consensus.`,
      `Do NOT blindly follow majority vote or treat agreement as correctness. Reject any proposal that violates deterministic stage contracts (e.g., client-to-DB imports, unowned modules, out-of-stage deliverables, or auth scope mismatches).`,
      `Evaluate ALL 5 Decision Gate criteria strictly within the active stage scope: (A) objectiveAlignment, (B) technicalCoherence, (C) feasibility, (D) qualityAndSafety, (E) reasonedAgreement. Stylistic preferences or downstream-stage details do NOT block Criteria A–E.`,
      `You may output action="CONCLUDE" ONLY if ALL 5 criteria are true and meaningful in-scope objections are addressed. Otherwise output action="CONTINUE" with specific nextAgents (who may speak again) and a targeted directive question, OR action="NEEDS_CLARIFICATION" if critical user info is missing.`,
      isFinalBudgetRound
        ? `FINAL BUDGET ASSESSMENT (Round ${round}/${maxRounds}): You are at the iteration limit. Choose CONCLUDE if all in-scope deterministic constraints are satisfied, otherwise NEEDS_CLARIFICATION with unresolved risks.`
        : '',
      `Respond STRICTLY in JSON: { "action": "CONTINUE"|"CONCLUDE"|"NEEDS_CLARIFICATION", "updatedInterpretation": string, "assessmentReason": string, "criteria": { "objectiveAlignment": boolean, "technicalCoherence": boolean, "feasibility": boolean, "qualityAndSafety": boolean, "reasonedAgreement": boolean }, "resolvedDisagreementIds": string[], "rejectedAlternatives": [{"proposal": string, "reason": string}], "nextAgents": string[], "nextDirective": string, "finalOutcome": { "decision": string, "interpretation": string, "rationale": string, "collectiveContributions": string[], "rejectedAlternatives": [{"proposal": string, "reason": string}], "unresolvedRisks": string[], "implementationPlan": string[], "validationCriteria": string[] } | null }`,
      SECURITY_BOUNDARY_NOTICE,
    ]
      .filter(Boolean)
      .join('\n\n');

    const isLiveQueenInference = inferenceTurnFn === runInferenceTurn;
    const queenTrace = startExecutionTrace({
      agentName: 'Queen',
      conversationId,
      pipelineRunId: pipelineRunId || undefined,
      threadId: thread.id,
      mode: 'COLLABORATION',
      stageName: 'Queen',
      modelTier: AGENT_DEFS.Queen?.modelTier ?? null,
    });

    let queenTurn: InferenceTurnResult;
    try {
      if (isPipelineAborted(conversationId, effectiveSignal)) {
        throw new Error(`Deliberation aborted for conversation ${conversationId}.`);
      }
      queenTurn = await inferenceTurnFn(
        [
          { role: 'system', content: queenSys },
          { role: 'user', content: memoryForQueen },
        ],
        {
          agentName: 'Queen',
          mode: 'COLLABORATION',
          correlationId: queenTrace.correlationId,
          conversationId,
          signal: effectiveSignal,
          temperature: 0.2,
          maxTokens: isLiveQueenInference ? 280 : 700,
        }
      );
      markTraceTimestamp(queenTrace.correlationId, 'completedAt');
      recordTraceMetrics(queenTrace.correlationId, { status: 'COMPLETED' });
    } catch (err: any) {
      markTraceTimestamp(queenTrace.correlationId, 'completedAt');
      recordTraceMetrics(queenTrace.correlationId, { status: 'FAILED', failureReason: err?.message || String(err) });
      if (isAbortError(err, effectiveSignal) || isPipelineAborted(conversationId, effectiveSignal)) {
        throw err;
      }
      return {
        roomId: room.id,
        threadId: thread.id,
        deliberationId: stateRow.id,
        status: 'SKIPPED',
        roundsExecuted: round,
        observableLogs,
        participatingAgents: Array.from(participatingSet),
      };
    }

    const qJson = extractJsonObject(queenTurn.content) || {};
    if (typeof qJson.updatedInterpretation === 'string' && qJson.updatedInterpretation.trim()) {
      stateRow.queenInterpretation = qJson.updatedInterpretation.trim();
    }
    if (Array.isArray(qJson.resolvedDisagreementIds)) {
      for (const id of qJson.resolvedDisagreementIds) {
        const found = disagreements.find((d) => d.id === id);
        if (found) {
          found.resolved = true;
          found.resolutionNote = qJson.assessmentReason || 'Resolved at Queen Gate';
        }
      }
    }
    if (Array.isArray(qJson.rejectedAlternatives)) {
      for (const ra of qJson.rejectedAlternatives) {
        if (ra?.proposal && !rejected.some((x) => x.proposal === ra.proposal)) {
          rejected.push({ proposal: String(ra.proposal), reason: String(ra.reason || 'Rejected by Queen') });
        }
      }
    }

    const criteria: QueenGateCriteria = {
      objectiveAlignment: Boolean(qJson.criteria?.objectiveAlignment),
      technicalCoherence: Boolean(qJson.criteria?.technicalCoherence),
      feasibility: Boolean(qJson.criteria?.feasibility),
      qualityAndSafety: Boolean(qJson.criteria?.qualityAndSafety),
      reasonedAgreement: Boolean(qJson.criteria?.reasonedAgreement),
    };

    let requestedAction: 'CONTINUE' | 'CONCLUDE' | 'NEEDS_CLARIFICATION' =
      qJson.action === 'CONCLUDE' || qJson.action === 'NEEDS_CLARIFICATION' ? qJson.action : 'CONTINUE';

    // Fail-closed Gate invariant (Section 7): reject premature CONCLUDE if any criterion A-E is false
    const hasOpenDisagreement = disagreements.some((d) => !d.resolved);
    if (requestedAction === 'CONCLUDE' && !allQueenCriteriaSatisfied(criteria)) {
      requestedAction = isFinalBudgetRound ? 'NEEDS_CLARIFICATION' : 'CONTINUE';
    }
    if (requestedAction === 'CONCLUDE' && hasOpenDisagreement && !isFinalBudgetRound) {
      requestedAction = 'CONTINUE';
    }

    const assessmentReason =
      typeof qJson.assessmentReason === 'string' && qJson.assessmentReason.trim()
        ? qJson.assessmentReason.trim()
        : `Queen evaluated Round ${round}`;

    const qLog: ObservableDeliberationLog = {
      round,
      actor: 'Queen',
      addressedTo: requestedAction === 'CONTINUE' ? (qJson.nextAgents || []).join(', ') || 'Team' : 'All',
      topicOrProposal: topicTitle,
      queenAction: requestedAction,
      reason: assessmentReason,
    };
    observableLogs.push(qLog);
    emitDeliberationLog(conversationId, qLog);

    if (requestedAction === 'CONCLUDE') {
      const outcome: QueenFinalOutcome = {
        decision: qJson.finalOutcome?.decision || `Proceed with aligned technical plan for "${topicTitle}"`,
        interpretation: qJson.finalOutcome?.interpretation || stateRow.queenInterpretation,
        rationale: qJson.finalOutcome?.rationale || assessmentReason,
        collectiveContributions: Array.isArray(qJson.finalOutcome?.collectiveContributions)
          ? qJson.finalOutcome.collectiveContributions
          : args.map((a) => `${a.agent}: ${a.content.slice(0, 140)}`),
        rejectedAlternatives: Array.isArray(qJson.finalOutcome?.rejectedAlternatives)
          ? qJson.finalOutcome.rejectedAlternatives
          : rejected,
        unresolvedRisks: Array.isArray(qJson.finalOutcome?.unresolvedRisks)
          ? qJson.finalOutcome.unresolvedRisks
          : disagreements.filter((d) => !d.resolved).map((d) => d.issue),
        implementationPlan: Array.isArray(qJson.finalOutcome?.implementationPlan)
          ? qJson.finalOutcome.implementationPlan
          : ['Execute downstream pipeline stages against this approved decision'],
        validationCriteria: Array.isArray(qJson.finalOutcome?.validationCriteria)
          ? qJson.finalOutcome.validationCriteria
          : ['All contract checks, Tester verification, and Security gate pass'],
      };

      await prisma.deliberationState.update({
        where: { id: stateRow.id },
        data: {
          status: 'CONCLUDED',
          roundCount: round,
          queenInterpretation: stateRow.queenInterpretation,
          activeProposalsJson: JSON.stringify(proposals),
          argumentsJson: JSON.stringify(args),
          disagreementsJson: JSON.stringify(disagreements),
          positionChangesJson: JSON.stringify(positionChanges),
          unresolvedQuestionsJson: JSON.stringify(questions),
          rejectedAlternativesJson: JSON.stringify(rejected),
          finalOutcomeJson: JSON.stringify(outcome),
          lastAssessmentReason: assessmentReason,
        },
      });

      const formatted = formatQueenFinalOutcomeMarkdown(outcome);
      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'DECISION_PROPOSAL',
        content: formatted,
        referencedFiles,
        isImportant: true,
      });

      const rec = await proposeDecisionRecord({
        roomId: room.id,
        threadId: thread.id,
        title: outcome.decision.slice(0, 120),
        context: outcome.interpretation,
        problem: topicTitle,
        alternatives: proposals.map((p) => `${p.title} (${p.author})`),
        participatingAgents: Array.from(participatingSet),
        argumentsPresented: args.map((a) => ({ agent: a.agent, argument: `[${a.stance}/${a.epistemicType}] ${a.content}` })),
        decision: outcome.decision,
        supportingEvidence: `CDC concluded in ${round} round(s): ${outcome.rationale}`,
        associatedFiles: referencedFiles,
        status: 'PROPOSED',
        proposedBy: 'Queen',
      });

      await updateDecisionStatus({
        decisionId: rec.id,
        status: 'ACCEPTED',
        actor: 'Queen',
        supportingEvidence: `Queen Decision Gate passed (A-E) after ${round} iterative round(s).`,
      });

      await prisma.meetingThread.update({
        where: { id: thread.id },
        data: { status: 'RESOLVED' },
      }).catch(() => {});

      return {
        roomId: room.id,
        threadId: thread.id,
        deliberationId: stateRow.id,
        status: 'CONCLUDED',
        roundsExecuted: round,
        decisionId: rec.id,
        finalOutcome: outcome,
        observableLogs,
        participatingAgents: Array.from(participatingSet),
      };
    }

    if (requestedAction === 'NEEDS_CLARIFICATION' || isFinalBudgetRound) {
      await prisma.deliberationState.update({
        where: { id: stateRow.id },
        data: {
          status: 'NEEDS_CLARIFICATION',
          roundCount: round,
          queenInterpretation: stateRow.queenInterpretation,
          activeProposalsJson: JSON.stringify(proposals),
          argumentsJson: JSON.stringify(args),
          disagreementsJson: JSON.stringify(disagreements),
          positionChangesJson: JSON.stringify(positionChanges),
          unresolvedQuestionsJson: JSON.stringify(questions),
          rejectedAlternativesJson: JSON.stringify(rejected),
          lastAssessmentReason: assessmentReason,
        },
      });

      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'CHALLENGE',
        content: `[DELIBERATION PAUSED — CLARIFICATION REQUIRED]\n${assessmentReason}\nUnresolved Disagreements:\n${
          disagreements.filter((d) => !d.resolved).map((d) => `- ${d.issue}`).join('\n') || '- Criteria A-E not yet satisfied'
        }`,
        referencedFiles,
        isImportant: true,
      });

      return {
        roomId: room.id,
        threadId: thread.id,
        deliberationId: stateRow.id,
        status: 'NEEDS_CLARIFICATION',
        roundsExecuted: round,
        observableLogs,
        participatingAgents: Array.from(participatingSet),
      };
    }

    // CONTINUE: persist state & schedule next targeted agents (including repeated turns!)
    await prisma.deliberationState.update({
      where: { id: stateRow.id },
      data: {
        status: 'DELIBERATING',
        roundCount: round,
        queenInterpretation: stateRow.queenInterpretation,
        activeProposalsJson: JSON.stringify(proposals),
        argumentsJson: JSON.stringify(args),
        disagreementsJson: JSON.stringify(disagreements),
        positionChangesJson: JSON.stringify(positionChanges),
        unresolvedQuestionsJson: JSON.stringify(questions),
        rejectedAlternativesJson: JSON.stringify(rejected),
        lastAssessmentReason: assessmentReason,
      },
    });

    const requestedNext = Array.isArray(qJson.nextAgents)
      ? qJson.nextAgents.filter((a: unknown) => typeof a === 'string' && isRegisteredAgent(a) && a !== 'Queen')
      : [];
    nextSpeakers = requestedNext.length > 0 ? requestedNext : ['Architect', 'Security'];
    const rawDirective =
      typeof qJson.nextDirective === 'string' && qJson.nextDirective.trim()
        ? qJson.nextDirective.trim()
        : assessmentReason;

    // Section 5: Ensure Queen asks specific, answer-constrained specialist requests instead of vague open questions
    queenPromptDirective =
      rawDirective.length >= 90
        ? rawDirective
        : buildQueenSpecificQuestion({
            targetAgent: nextSpeakers[0],
            issueTitle: topicTitle,
            missingDecision: rawDirective,
          });

    await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      authorName: 'Queen',
      authorType: 'AGENT',
      messageType: 'ASSISTANCE_REQUEST',
      content: `${nextSpeakers.map((a) => `@${a}`).join(' ')} ${queenPromptDirective}`,
      mentions: nextSpeakers,
      referencedFiles,
    });
  }

  return {
    roomId: room.id,
    threadId: thread.id,
    deliberationId: stateRow.id,
    status: 'NEEDS_CLARIFICATION',
    roundsExecuted: maxRounds,
    observableLogs,
    participatingAgents: Array.from(participatingSet),
  };
}

export interface ReviewDraftArtifactParams {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  artifactName: string;
  draftContent: string;
  upstreamArtifacts?: Record<string, string>;
  importanceLevel: 'LEVEL_1_ROUTINE' | 'LEVEL_2_CROSS_FUNCTIONAL' | 'LEVEL_3_COLLECTIVE';
  recommendedAgents: string[];
  originalObjective: string;
  reviseDraftFn?: (
    revisionDirectives: string,
    currentDraft: string,
    reviewContext?: { trackedFindings: StructuredReviewFinding[]; cycle: number }
  ) => Promise<string>;
  maxRevisionCycles?: number;
  signal?: AbortSignal;
  inferenceTurnFn?: DeliberationInferenceFn;
}

export interface DraftReviewResult {
  finalized: boolean;
  skippedReview: boolean;
  finalContent: string;
  revisionCount: number;
  deliberationId?: string;
  decisionId?: string;
  blockingReason?: string;
  unresolvedConcerns: string[];
  participatingAgents: string[];
  structuredFindings?: StructuredReviewFinding[];
  rejectedFindings?: Array<{ agent: string; issue: string; reason: string }>;
  reviewedBatchCount?: number;
  coveredSectionIds?: string[];
}

const STAGE_SCOPE_GUIDANCE: Record<string, string> = {
  Queen:
    'plan.md ONLY defines Project Name, Project Goal, Product Overview, User Personas, Core User Workflows, Scope Boundaries, and High-Level Technical Constraints. Do NOT demand file paths, DB schemas, REST endpoints, CSS styling, or code.',
  Planner:
    'requirements.md ONLY defines Features, Functional Requirements (FR-xxx), Non-Functional Requirements, Acceptance Criteria, and Constraints. Do NOT demand Prisma/SQL table schemas, API endpoint payloads, CSS layouts, or source code.',
  Architect:
    'architecture.md ONLY defines Tech Stack, Project Folder Structure, Project Files, Modules (Responsibility, Owned Files, Depends On, Supports Features — NO extra module keys like "Additional Routes"), and Conventions. Every file path must be concrete with zero spaces or bracketed folder placeholders (never "[migration files]"), and any added file MUST appear in Project Folder Structure, Project Files, and exactly one Module Owned Files list. Architect is FORBIDDEN from defining database SQL/Prisma schemas, API CRUD endpoint contracts, Express middleware code, or implementation code (those belong to System, Blueprinter, and Coder).',
  System:
    'backend_spec.md defines Database Design, Seed Data, Middleware, and API Endpoints mapped strictly to file paths already approved in architecture.md. Do NOT demand frontend React JSX/CSS styling, implemented JS source files, or automated unit/E2E tests.',
  Designer:
    'ui_spec.md defines Design System, Pages, Components, Global Feedback, and Non-UI Requirements (for backend-only FR-xxx IDs). Do NOT demand SQL/Prisma schemas, Express backend controllers, bcrypt/JWT server verification code, or fake UI for backend-only requirements.',
  Blueprinter:
    'blueprint.md defines per-file interfaces, exports, and dependencies strictly for files authorized in architecture.md (1:1 parity, exact Owner Module match). Do NOT invent unauthorized files absent from architecture.md.',
  Coder:
    'Coder implements complete, syntactically valid workspace source files matching blueprint.md contracts.',
  Debugger:
    'Debugger investigates verified runtime/test/build failures and produces minimal verified repairs.',
  Security:
    'Security audits real security invariants (auth, authz, hashing, secret hygiene, validation) strictly within the current artifact scope.',
  Reviewer:
    'Reviewer verifies requirement coverage and stage contract completeness strictly within the current stage scope.',
};

const STAGE_REVIEW_PANEL: Record<string, string[]> = {
  Queen: ['Planner', 'Architect', 'Reviewer'],
  Planner: ['Architect', 'Security', 'Reviewer'],
  Architect: ['Planner', 'System', 'Security', 'Reviewer'],
  System: ['Architect', 'Security', 'Reviewer'],
  Designer: ['Architect', 'System', 'Reviewer'],
  Blueprinter: ['Architect', 'Coder', 'Security', 'Reviewer'],
  Coder: ['Tester', 'Security', 'Reviewer'],
  Debugger: ['Tester', 'Security', 'Reviewer'],
  Security: ['Architect', 'Reviewer'],
  Reviewer: ['Security', 'Architect'],
};

function classifyReviewerSpecialtyScope(
  reviewer: string,
  stageName: string,
  issue: string
): { allowed: boolean; reason?: string } {
  const lower = issue.toLowerCase();
  if (reviewer === 'Designer' && (stageName === 'System' || /\b(?:prisma|sql|database schema|table column|bcrypt|server\.js|routes\/|backend endpoint)\b/i.test(lower))) {
    return { allowed: false, reason: 'Designer only reviews UI/UX, client state, and frontend interactions.' };
  }
  if (reviewer === 'Planner' && /\b(?:server\.js|prisma|column|bcrypt|jwt token signing|css|tailwind|additional routes)\b/i.test(lower) && !/\b(?:fr-\d+|requirement|feature)\b/i.test(lower)) {
    return { allowed: false, reason: 'Planner only audits functional/user requirements coverage, not backend implementation or schema internals.' };
  }
  if (reviewer === 'System' && stageName === 'Designer' && /\b(?:css|tailwind|color palette|typography|spacing|dark mode|hover)\b/i.test(lower)) {
    return { allowed: false, reason: 'System only audits backend contracts and API/data consistency, not visual UI styling.' };
  }
  if (reviewer === 'Architect' && stageName === 'Designer' && /\b(?:color|font|padding|margin|button style|animation)\b/i.test(lower)) {
    return { allowed: false, reason: 'Architect audits module topology and file ownership, not visual CSS details.' };
  }
  if (reviewer === 'Coder' && (stageName === 'Queen' || stageName === 'Planner') && !/\b(?:missing endpoint|interface|type|export|import|dependency)\b/i.test(lower)) {
    return { allowed: false, reason: 'Coder audits build interfaces and implementation feasibility, not high-level product requirements.' };
  }
  return { allowed: true };
}

function classifyStageDraftObjectionScope(
  stageName: string,
  issue: string,
  draftContent: string = ''
): { scope: 'IN_STAGE_SCOPE' | 'DOWNSTREAM_HANDOFF'; targetOwner?: string } {
  const lower = issue.toLowerCase();

  if (stageName === 'Queen' || stageName === 'Planner') {
    if (
      /\b(?:database schema|prisma\/schema\.prisma|table columns?|foreign keys?|api endpoints?|\/api\/|request\/response|http status codes?|middleware implementation|css|tailwind|unit tests?|integration tests?|e2e tests?|source code files?)\b/i.test(
        lower
      )
    ) {
      return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'Architect / System / Designer' };
    }
    return { scope: 'IN_STAGE_SCOPE' };
  }

  if (stageName !== 'Architect') {
    if (stageName === 'System') {
      if (/\b(?:react component|jsx|tsx|css|tailwind|page layout|responsive|ui styling)\b/i.test(lower)) {
        return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'Designer / Coder' };
      }
    }
    if (stageName === 'Designer') {
      if (/\b(?:prisma schema|sql schema|database table|bcrypt|jwt signing|express controller|middleware\.js)\b/i.test(lower)) {
        return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'System / Coder' };
      }
    }
    // On specification stages (Queen, Planner, System, Designer, Blueprinter),
    // source-code / test implementation objections for symbols already specified in the draft belong downstream.
    if (['Queen', 'Planner', 'System', 'Designer', 'Blueprinter'].includes(stageName)) {
      const middlewareImplMatch = lower.match(/\b([a-z0-9_]*middleware)\s+is\s+not\s+implemented\b/i);
      if (middlewareImplMatch && draftContent.toLowerCase().includes(middlewareImplMatch[1].toLowerCase())) {
        return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'Coder / Security' };
      }
      if (/\b(?:unit tests?|integration tests?|e2e tests?|implementation code|source code files|executed tests)\b/i.test(lower)) {
        return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'Coder / Tester' };
      }
    }
    return { scope: 'IN_STAGE_SCOPE' };
  }

  // On Architect: check downstream leaks FIRST so tagging [Modules] or [Project Files] cannot smuggle
  // System/Designer/Coder deliverables (like REST API endpoints, DB column schemas, or implementation code) into architecture.md.
  if (
    /\b(?:database schema|prisma\/schema\.prisma|tables for|columns|foreign key|relationships and constraints|data model definitions|persisted and managed server-side)\b/i.test(
      lower
    )
  ) {
    return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'System' };
  }

  if (
    /\b(?:api endpoint|endpoint contracts?|\/api\/[a-z0-9_\/-]+|crud operations|input validation and sanitization|request\/response|http status codes|additional routes)\b/i.test(
      lower
    ) &&
    !/\b(?:no backend|missing backend|backend:\s*none|authentication:\s*none)\b/i.test(lower)
  ) {
    return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'System' };
  }

  if (
    /\b(?:secret management|loading .*keys.*environment variables|secure vaults|implementation code|unit tests?|e2e tests?|bcrypt|password hashing implementation)\b/i.test(
      lower
    )
  ) {
    return { scope: 'DOWNSTREAM_HANDOFF', targetOwner: 'Coder / Security' };
  }

  const citesArchInScopeConcept =
    /\b(?:tech stack|project folder structure|project files|owned files|depends on|dependency cycle|cycle|authentication:\s*none|missing file|unclaimed|orphan|conventions|dynamic segment|next\.js)\b/i.test(
      lower
    );

  if (citesArchInScopeConcept) {
    return { scope: 'IN_STAGE_SCOPE' };
  }

  return { scope: 'IN_STAGE_SCOPE' };
}

/**
 * Section 3 Collective Artifact Review Before Finalization:
 * Distinguishes Draft Generation -> Collective Review -> Revision -> Finalization.
 * Foundational artifacts (e.g., Blueprinter blueprint.md, Architect architecture.md, System backend_spec.md)
 * cannot be finalized while in-scope critical specialist objections remain unresolved;
 * downstream implementation/schema/endpoint concerns are routed cleanly as DOWNSTREAM_HANDOFF directives.
 */
export async function reviewDraftArtifactBeforeFinalization(
  params: ReviewDraftArtifactParams
): Promise<DraftReviewResult> {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    artifactName,
    draftContent,
    upstreamArtifacts = {},
    importanceLevel,
    recommendedAgents,
    originalObjective,
    reviseDraftFn,
    maxRevisionCycles = 2,
    signal,
    inferenceTurnFn,
  } = params;
  const effectiveSignal = signal || getPipelineAbortSignal(conversationId);
  if (isPipelineAborted(conversationId, effectiveSignal)) {
    throw new Error(`Draft review aborted for conversation ${conversationId}.`);
  }

  if (!isMeetingRoomEnabled() || importanceLevel === 'LEVEL_1_ROUTINE') {
    return {
      finalized: true,
      skippedReview: true,
      finalContent: draftContent,
      revisionCount: 0,
      unresolvedConcerns: [],
      participatingAgents: [stageName],
    };
  }

  if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
    return {
      finalized: true,
      skippedReview: true,
      finalContent: draftContent,
      revisionCount: 0,
      unresolvedConcerns: [],
      participatingAgents: [stageName],
    };
  }

  const turnFn = inferenceTurnFn || runInferenceTurn;
  const room = await getOrCreateMeetingRoom({
    conversationId,
    pipelineRunId,
    objective: originalObjective,
    stageName,
  });

  const thread = await createMeetingThread({
    roomId: room.id,
    topic: `draft-review-${artifactName.replace(/[^a-z0-9]/gi, '-').toLowerCase()}`,
    title: `[${importanceLevel}] Collective Draft Review: ${artifactName}`,
    category: stageName === 'System' ? 'api' : stageName === 'Designer' ? 'frontend' : 'architecture',
    createdBy: stageName,
  });

  const delib = await prisma.deliberationState.create({
    data: {
      conversationId,
      roomId: room.id,
      threadId: thread.id,
      importanceLevel,
      relatedArtifact: artifactName,
      revisionCount: 0,
      status: 'DELIBERATING',
      roundCount: 0,
      maxRounds: maxRevisionCycles,
      originalObjective,
      queenInterpretation: originalObjective,
      activeProposalsJson: JSON.stringify([
        {
          id: 'DRAFT-1',
          author: stageName,
          title: `Draft ${artifactName}`,
          summary: draftContent.slice(0, 600),
          status: 'ACTIVE',
        },
      ]),
    },
  });

  await postMeetingMessage({
    roomId: room.id,
    threadId: thread.id,
    authorName: isRegisteredAgent(stageName) ? stageName : 'System',
    authorType: isRegisteredAgent(stageName) ? 'AGENT' : 'SYSTEM',
    messageType: 'REVIEW_REQUEST',
    content: `[DRAFT AWAITING REVIEW] Submitting draft \`${artifactName}\` (${draftContent.length} chars) for ${importanceLevel} review before finalization.`,
    referencedFiles: [artifactName, ...Object.keys(upstreamArtifacts)],
    mentions: recommendedAgents.filter((a) => isRegisteredAgent(a)),
    isImportant: true,
  });

  let currentDraft = draftContent;
  let revisionCount = 0;
  const participatingSet = new Set<string>([stageName, 'Queen']);
  const significantChallenges: string[] = [];
  const revisionsSummary: string[] = [];

  const refIndex = buildRequirementReferenceIndex({ upstreamArtifacts, originalObjective });
  let trackedFindings: StructuredReviewFinding[] = [];
  const rejectedFindings: Array<{ agent: string; issue: string; reason: string }> = [];
  let totalBatchesReviewed = 0;
  const coveredSectionIdSet = new Set<string>();

  const REVIEWER_SPECIALTY_BOUNDARY: Record<string, string> = {
    Security: 'Audit ONLY authentication, authorization, token/password handling, secrets hygiene, tenant isolation, and input validation.',
    Architect: 'Audit ONLY module boundaries, canonical owned files, dependency directions, and tech-stack coherence.',
    Coder: 'Audit ONLY missing endpoints, data types, exports/imports, or interfaces that would prevent building cleanly.',
    System: 'Audit ONLY database models, relations, API request/response contracts, and server data consistency.',
    Reviewer: 'Audit ONLY explicit requirement coverage, structural contract completeness, and cross-document consistency.',
    Designer: 'Audit ONLY UI views, user flows, client state, and frontend-to-backend API binding completeness.',
  };

  const upstreamContextExcerpt = Object.entries(upstreamArtifacts)
    .slice(0, 4)
    .map(([k, v]) => `--- Upstream ${k} ---\n${v.slice(0, 2200)}`)
    .join('\n\n');

  for (let cycle = 1; cycle <= maxRevisionCycles; cycle++) {
    const sections = parseDraftIntoSections(currentDraft);
    const isLiveDraftTurn = turnFn === runInferenceTurn;
    const batches = buildDraftReviewBatches(sections, isLiveDraftTurn ? 8500 : 12000);
    const rawNewCycleFindings: StructuredReviewFinding[] = [];
    const downstreamHandoffs: Array<{ agent: string; targetOwner: string; issue: string }> = [];
    const cycleParseFailures: string[] = [];
    const cycleReviewerVerifications = new Map<string, { resolvedIds: Set<string>; reintroducedIds: Set<string>; evidence: string }>();

    // Pass-2+ deterministic resolution & reintroduction check before specialist turns
    if (cycle >= 2 && trackedFindings.length > 0) {
      for (const f of trackedFindings) {
        const det = detectDeterministicFindingViolation({ finding: f, draftContent: currentDraft });
        if (f.status === 'RESOLVED' && det.deterministicChecked && det.stillViolated) {
          f.status = 'REINTRODUCED';
          f.reintroducedInCycle = cycle;
          f.reintroductionEvidence = det.evidence;
        } else if (f.status === 'OPEN' && det.deterministicChecked && !det.stillViolated) {
          f.status = 'RESOLVED';
          f.resolvedInCycle = cycle;
        }
      }
    }

    const priorFindingsBlock =
      trackedFindings.length > 0
        ? `=== PRIOR TRACKED FINDINGS (${trackedFindings.length}) ===\n` +
          trackedFindings
            .map(
              (f) =>
                `- [${f.id}] [${f.status}] [${f.severity}] (${f.targetSection} | ref:${f.requirementRef}): ${f.issue}`
            )
            .join('\n')
        : '';

    const rawEligibleReviewers = recommendedAgents.filter(
      (r) => r !== stageName && r !== 'Queen' && isRegisteredAgent(r) && AGENT_DEFS[r]?.modelTier !== null
    );
    const panelAllowlist = STAGE_REVIEW_PANEL[stageName];
    const eligibleReviewers =
      !isLiveDraftTurn || !panelAllowlist
        ? rawEligibleReviewers
        : (() => {
            const scoped = rawEligibleReviewers.filter((r) => panelAllowlist.includes(r));
            if (scoped.length > 0) return scoped.slice(0, 4);
            return panelAllowlist.filter((r) => r !== stageName && r !== 'Queen' && isRegisteredAgent(r)).slice(0, 4);
          })();

    for (const reviewer of eligibleReviewers) {
      const meta = getRegisteredAgentMetadata(reviewer);
      if (!meta) continue;

      const scopeRule = STAGE_SCOPE_GUIDANCE[stageName] || '';
      const specialtyBoundary =
        REVIEWER_SPECIALTY_BOUNDARY[reviewer] || `Stay strictly within your ${meta.role} specialization: ${meta.specialization}.`;

      let reviewerObservedCleanPass = false;
      let reviewerReportedAny = false;
      let reviewerUsedLegacySingleMsg = false;

      for (const batch of batches) {
        totalBatchesReviewed++;
        for (const sid of batch.sectionIds) coveredSectionIdSet.add(sid);

        const sysMsg = [
          `You are ${reviewer} (${meta.role}) inspecting draft foundational artifact "${artifactName}" created by ${stageName}.`,
          `SPECIALTY BOUNDARY: ${specialtyBoundary}`,
          scopeRule ? `STAGE SCOPE BOUNDARY: ${scopeRule}` : '',
          `SECURITY INVARIANTS VERSION: ${SECURITY_INVARIANTS_VERSION} (valid IDs: SEC-INV-01..SEC-INV-05).`,
          cycle === 1
            ? `EXHAUSTIVE PASS-1 RULE: Inspect every section in this batch (${batch.sectionIds.join(', ')}) and report ALL in-scope issues in "findings[]" at once. Every CRITICAL finding MUST cite a valid requirementRef (plan.md/requirements.md/architecture.md section, FR/REQ/MOD ID, or SEC-INV-01..05).`
            : `PASS-${cycle} VERIFICATION & REGRESSION CHECK: Verify each prior OPEN/RESOLVED finding touching sections (${batch.sectionIds.join(', ')}) with explicit evidence in "resolvedFindingIds" / "reintroducedFindingIds". Report ONLY unresolved issues or newly introduced regressions in "findings[]".`,
          `DO NOT demand work belonging strictly to downstream stages or invent unreferenced requirements. If there are zero findings in this batch, set "hasContribution": false and "findings": [].`,
          `FORMAT CONSTRAINT: Keep each finding's "issue" and "proposedFix" concise (<= 120 chars each) so all findings fit cleanly inside compact JSON.`,
          `Respond STRICTLY in JSON: { "hasContribution": boolean, "findings": [{ "severity": "CRITICAL"|"ADVISORY", "targetSection": string, "requirementRef": string, "issue": string, "proposedFix": string, "evidence": string }], "resolvedFindingIds": string[], "reintroducedFindingIds": string[], "verificationEvidence": string }`,
          SECURITY_BOUNDARY_NOTICE,
        ]
          .filter(Boolean)
          .join('\n\n');

        const relevantPriorFindings =
          batches.length <= 1
            ? trackedFindings
            : trackedFindings.filter((f) => {
                const fSec = f.targetSection.toLowerCase();
                return batch.sections.some(
                  (s) =>
                    s.id.toLowerCase() === fSec ||
                    s.heading.toLowerCase().includes(fSec) ||
                    fSec.includes(s.heading.toLowerCase())
                );
              });
        const scopedPriorFindingsBlock =
          relevantPriorFindings.length > 0
            ? `=== PRIOR TRACKED FINDINGS (${relevantPriorFindings.length}) ===\n` +
              relevantPriorFindings
                .map(
                  (f) =>
                    `- [${f.id}] [${f.status}] [${f.severity}] (${f.targetSection} | ref:${f.requirementRef}): ${f.issue}`
                )
                .join('\n')
            : '';

        const usrMsg = [
          `Original Objective: ${originalObjective}`,
          upstreamContextExcerpt,
          scopedPriorFindingsBlock || priorFindingsBlock,
          `=== DRAFT ARTIFACT: ${artifactName} (Revision ${revisionCount} | Batch ${batch.batchIndex}/${batch.totalBatches}: ${batch.headings.join(', ')}) ===\n${batch.formattedContent}`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const revTrace = startExecutionTrace({
          agentName: reviewer,
          conversationId,
          pipelineRunId: pipelineRunId || undefined,
          threadId: thread.id,
          mode: 'COLLABORATION',
          stageName,
          modelTier: AGENT_DEFS[reviewer]?.modelTier ?? null,
        });

        const pass2ReviewerBudget = Math.min(1500, Math.max(1024, 720 + trackedFindings.length * 60));

        let res: InferenceTurnResult;
        try {
          if (isPipelineAborted(conversationId, effectiveSignal)) {
            throw new Error(`Draft review aborted for conversation ${conversationId}.`);
          }
          res = await turnFn(
            [
              { role: 'system', content: sysMsg },
              { role: 'user', content: usrMsg },
            ],
            {
              agentName: reviewer,
              mode: 'COLLABORATION',
              correlationId: revTrace.correlationId,
              conversationId,
              signal: effectiveSignal,
              temperature: 0.2,
              maxTokens: isLiveDraftTurn ? (cycle === 1 ? 1200 : pass2ReviewerBudget) : 1024,
            }
          );
          markTraceTimestamp(revTrace.correlationId, 'completedAt');
          recordTraceMetrics(revTrace.correlationId, { status: 'COMPLETED' });
        } catch (err: any) {
          markTraceTimestamp(revTrace.correlationId, 'completedAt');
          recordTraceMetrics(revTrace.correlationId, { status: 'FAILED', failureReason: err?.message || String(err) });
          if (isAbortError(err, effectiveSignal) || isPipelineAborted(conversationId, effectiveSignal)) {
            throw err;
          }
          cycleParseFailures.push(`${reviewer} batch ${batch.batchIndex} inference failed: ${err?.message || err}`);
          continue;
        }

        let parsed = extractJsonObject(res.content);
        if (!parsed && !/NO_CONTRIBUTION/i.test(res.content)) {
          // Bounded 1-shot strict JSON repair retry (never silently turn broken JSON into clean pass)
          const repairTrace = startExecutionTrace({
            agentName: reviewer,
            conversationId,
            pipelineRunId: pipelineRunId || undefined,
            threadId: thread.id,
            mode: 'COLLABORATION',
            stageName,
            modelTier: AGENT_DEFS[reviewer]?.modelTier ?? null,
          });
          try {
            if (isPipelineAborted(conversationId, effectiveSignal)) {
              throw new Error(`Draft review aborted for conversation ${conversationId}.`);
            }
            const repairRes = await turnFn(
              [
                { role: 'system', content: 'Convert the review output strictly into valid JSON matching { "hasContribution": boolean, "findings": [], "resolvedFindingIds": [], "reintroducedFindingIds": [], "verificationEvidence": "" }. Return JSON only.' },
                { role: 'user', content: res.content.slice(0, 2400) },
              ],
              {
                agentName: reviewer,
                mode: 'COLLABORATION',
                correlationId: repairTrace.correlationId,
                conversationId,
                signal: effectiveSignal,
                temperature: 0.1,
                maxTokens: 1200,
              }
            );
            markTraceTimestamp(repairTrace.correlationId, 'completedAt');
            recordTraceMetrics(repairTrace.correlationId, { status: 'COMPLETED' });
            parsed = extractJsonObject(repairRes.content);
          } catch (repErr: any) {
            markTraceTimestamp(repairTrace.correlationId, 'completedAt');
            recordTraceMetrics(repairTrace.correlationId, { status: 'FAILED', failureReason: repErr?.message || String(repErr) });
            if (isAbortError(repErr, effectiveSignal) || isPipelineAborted(conversationId, effectiveSignal)) {
              throw repErr;
            }
            // Handled below via cycleParseFailures
          }
        }

        if (!parsed && !/NO_CONTRIBUTION/i.test(res.content)) {
          cycleParseFailures.push(`${reviewer} returned malformed/incomplete JSON in batch ${batch.batchIndex}/${batch.totalBatches}.`);
          continue;
        }

        if (parsed && (Array.isArray(parsed.resolvedFindingIds) || Array.isArray(parsed.reintroducedFindingIds))) {
          const prev = cycleReviewerVerifications.get(reviewer) || {
            resolvedIds: new Set<string>(),
            reintroducedIds: new Set<string>(),
            evidence: '',
          };
          for (const id of Array.isArray(parsed.resolvedFindingIds) ? parsed.resolvedFindingIds : []) {
            prev.resolvedIds.add(String(id));
          }
          for (const id of Array.isArray(parsed.reintroducedFindingIds) ? parsed.reintroducedFindingIds : []) {
            prev.reintroducedIds.add(String(id));
          }
          if (typeof parsed.verificationEvidence === 'string' && parsed.verificationEvidence.trim()) {
            prev.evidence = parsed.verificationEvidence.trim();
          }
          cycleReviewerVerifications.set(reviewer, prev);
        }

        const hasContrib = parsed ? Boolean(parsed.hasContribution) : !/NO_CONTRIBUTION/i.test(res.content);
        const rawFindingsList: Array<Record<string, any>> = Array.isArray(parsed?.findings)
          ? parsed.findings
          : parsed?.message && typeof parsed.message === 'string' && !/^NO_CONTRIBUTION$/i.test(parsed.message.trim())
          ? (() => {
              reviewerUsedLegacySingleMsg = true;
              return [
                {
                  severity: parsed.severity || 'ADVISORY',
                  targetSection: parsed.targetSection || batch.headings[0] || artifactName,
                  requirementRef: parsed.requirementRef || '',
                  issue: parsed.message,
                  proposedFix: parsed.proposedFix || parsed.message,
                  evidence: parsed.evidence || '',
                },
              ];
            })()
          : [];

        if (!hasContrib || rawFindingsList.length === 0) {
          reviewerObservedCleanPass = true;
          continue;
        }

        participatingSet.add(reviewer);
        reviewerReportedAny = true;

        const existingVfsRows = await prisma.virtualFile
          .findMany({ where: { conversationId }, select: { filePath: true } })
          .catch(() => []);
        const existingVfsPaths = existingVfsRows.map((r) => r.filePath);

        for (const rawItem of rawFindingsList) {
          const rawIssue = sanitizePublicDiscussionContent(String(rawItem?.issue || rawItem?.message || ''));
          if (!rawIssue || /^NO_CONTRIBUTION$/i.test(rawIssue.trim())) continue;

          const severity: 'CRITICAL' | 'ADVISORY' =
            String(rawItem?.severity || '').toUpperCase() === 'CRITICAL' ? 'CRITICAL' : 'ADVISORY';
          const targetSection = String(rawItem?.targetSection || batch.headings[0] || artifactName).trim();
          const proposedFix = sanitizePublicDiscussionContent(String(rawItem?.proposedFix || rawIssue));
          const evidence = sanitizePublicDiscussionContent(String(rawItem?.evidence || ''));

          const specialtyCheck = classifyReviewerSpecialtyScope(reviewer, stageName, rawIssue);
          if (!specialtyCheck.allowed) {
            rejectedFindings.push({
              agent: reviewer,
              issue: rawIssue,
              reason: `[QUEEN_ROLE_BOUNDARY] ${specialtyCheck.reason || `${reviewer} acted outside assigned role.`}`,
            });
            continue;
          }

          const scopeCheck = classifyStageDraftObjectionScope(stageName, rawIssue, currentDraft);
          const claimCheck = checkUnsupportedClaims({
            text: rawIssue,
            existingVfsFiles: existingVfsPaths,
            testsExecuted: stageName === 'Tester',
            phase: stageName,
          });

          if (scopeCheck.scope === 'DOWNSTREAM_HANDOFF') {
            const targetOwner = scopeCheck.targetOwner || 'Downstream Stages';
            if (!isSemanticallyDuplicateMessage(rawIssue, downstreamHandoffs.map((h) => h.issue), 0.72)) {
              downstreamHandoffs.push({ agent: reviewer, targetOwner, issue: claimCheck.annotatedContent });
              await postMeetingMessage({
                roomId: room.id,
                threadId: thread.id,
                authorName: reviewer,
                authorType: 'AGENT',
                messageType: 'DISCUSSION',
                content: `[DOWNSTREAM_HANDOFF -> ${targetOwner}] ${claimCheck.annotatedContent}`,
                referencedFiles: [artifactName],
                mentions: [targetOwner.split('/')[0].trim()].filter((m) => isRegisteredAgent(m)),
                isImportant: false,
              });
            }
            continue;
          }

          const rawReqRef = typeof rawItem?.requirementRef === 'string' ? rawItem.requirementRef : '';
          let grounding = validateRequirementReference({
            requirementRef: rawReqRef,
            issue: rawIssue,
            index: refIndex,
            severity,
          });

          if (
            !grounding.valid &&
            reviewerUsedLegacySingleMsg &&
            !rawReqRef &&
            Object.keys(upstreamArtifacts).length === 0 &&
            /\b(?:dependency cycle|owned files|missing file|orphan|contract|auth)\b/i.test(rawIssue)
          ) {
            grounding = {
              valid: true,
              normalizedRef: `${stageName}-CONTRACT`,
              matchedSource: `Stage contract invariant (${stageName})`,
            };
          }

          if (!grounding.valid) {
            rejectedFindings.push({
              agent: reviewer,
              issue: rawIssue,
              reason: grounding.rejectionReason || 'Invalid requirement reference.',
            });
            continue;
          }

          const draftTruth = verifyFindingAgainstDraft({
            issue: rawIssue,
            proposedFix,
            targetSection,
            requirementRef: grounding.normalizedRef,
            draftContent: currentDraft,
            upstreamArtifacts,
          });
          if (!draftTruth.verified) {
            rejectedFindings.push({
              agent: reviewer,
              issue: rawIssue,
              reason: draftTruth.rejectionReason || 'Finding contradicted by current draft.',
            });
            continue;
          }

          rawNewCycleFindings.push({
            id: `FND-${cycle}-${rawNewCycleFindings.length + 1}`,
            severity,
            targetSection,
            requirementRef: grounding.normalizedRef,
            validatedSource: grounding.matchedSource || grounding.normalizedRef,
            issue: claimCheck.annotatedContent,
            proposedFix,
            evidence,
            reportedBy: [reviewer],
            status: 'OPEN',
            firstCycle: cycle,
          });
        }
      }

      // Apply Pass-2+ explicit reviewer resolution / reintroduction updates
      if (cycle >= 2 && trackedFindings.length > 0) {
        const revVerif = cycleReviewerVerifications.get(reviewer);
        for (const f of trackedFindings) {
          if (!f.reportedBy.includes(reviewer) && !revVerif) continue;
          if (revVerif?.reintroducedIds.has(f.id)) {
            f.status = 'REINTRODUCED';
            f.reintroducedInCycle = cycle;
            f.reintroductionEvidence = revVerif.evidence || `${reviewer} confirmed defect ${f.id} was reintroduced.`;
            continue;
          }
          if (f.status === 'OPEN') {
            const explicitlyResolved =
              Boolean(revVerif?.resolvedIds.has(f.id) && revVerif.evidence.length > 0);
            const det = detectDeterministicFindingViolation({ finding: f, draftContent: currentDraft });
            const legacyCleanPass =
              !revVerif &&
              reviewerObservedCleanPass &&
              !reviewerReportedAny &&
              !reviewerUsedLegacySingleMsg &&
              !det.stillViolated;
            if (explicitlyResolved || (det.deterministicChecked && !det.stillViolated) || legacyCleanPass) {
              f.status = 'RESOLVED';
              f.resolvedInCycle = cycle;
            }
          }
        }
      }
    }

    // Consolidate cycle findings and merge into trackedFindings (suppressing cross-agent dupes & preserving history)
    const consolidatedNew = consolidateFindings(rawNewCycleFindings);
    if (cycle === 1) {
      trackedFindings = consolidatedNew.map((f, idx) => ({
        ...f,
        id: `FND-1-${idx + 1}`,
      }));
    } else {
      for (const item of consolidatedNew) {
        const existingMatch = trackedFindings.find((tf) =>
          isSemanticallyDuplicateMessage(item.issue, [tf.issue], 0.72)
        );
        if (existingMatch) {
          for (const a of item.reportedBy) {
            if (!existingMatch.reportedBy.includes(a)) existingMatch.reportedBy.push(a);
          }
          if (existingMatch.status === 'RESOLVED') {
            existingMatch.status = 'REINTRODUCED';
            existingMatch.reintroducedInCycle = cycle;
            existingMatch.reintroductionEvidence =
              item.evidence || `Reintroduced in revision cycle ${cycle}: ${item.issue}`;
          }
        } else {
          trackedFindings.push({
            ...item,
            id: `FND-${cycle}-${trackedFindings.length + 1}`,
          });
        }
      }
    }

    // Post ONE consolidated message per unique finding (instead of duplicate cross-agent noise)
    for (const f of trackedFindings.filter((item) => item.firstCycle === cycle || item.status === 'REINTRODUCED')) {
      if (f.severity === 'CRITICAL') {
        significantChallenges.push(`[${f.id}] (${f.reportedBy.join(', ')}) ${f.issue}`);
      }
      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: f.reportedBy[0] || 'Reviewer',
        authorType: 'AGENT',
        messageType: f.severity === 'CRITICAL' ? 'CHALLENGE' : 'DISCUSSION',
        content: `[${f.status === 'REINTRODUCED' ? `REINTRODUCED ${f.id}` : `${f.severity} ${f.id}`}] (${f.reportedBy.join(', ')} | ${f.targetSection} | ref:${f.requirementRef}) ${f.issue}${f.proposedFix ? `\nProposed fix: ${f.proposedFix}` : ''}`,
        referencedFiles: [artifactName],
        mentions: [stageName],
        isImportant: f.severity === 'CRITICAL',
      });
    }

    const activeCriticals = trackedFindings.filter(
      (f) => f.severity === 'CRITICAL' && (f.status === 'OPEN' || f.status === 'REINTRODUCED')
    );

    // Queen Decision Gate on Draft Finalization
    const queenSys = [
      `You are Queen evaluating whether draft "${artifactName}" is ready for FINALIZATION.`,
      STAGE_SCOPE_GUIDANCE[stageName] ? `STAGE SCOPE BOUNDARY: ${STAGE_SCOPE_GUIDANCE[stageName]}` : '',
      `Check all 5 Decision Gate criteria (objectiveAlignment, technicalCoherence, feasibility, qualityAndSafety, reasonedAgreement).`,
      `CRITICAL: Do NOT reject ${stageName} for concerns belonging strictly to downstream stages.`,
      `If ANY active CRITICAL or REINTRODUCED findings remain (or review parse failed), set "approveFinalization": false and provide batched "revisionDirectives" covering ALL open findings at once. Otherwise set "approveFinalization": true.`,
      `Respond STRICTLY in JSON: { "approveFinalization": boolean, "rationale": string, "revisionDirectives": string, "unresolvedConcerns": string[] }`,
      SECURITY_BOUNDARY_NOTICE,
    ]
      .filter(Boolean)
      .join('\n\n');

    const queenUsr = [
      `Original Objective: ${originalObjective}`,
      `Cycle: ${cycle}/${maxRevisionCycles}`,
      `Tracked Findings:\n${
        trackedFindings.length > 0
          ? trackedFindings
              .map(
                (f) =>
                  `- [${f.id}] [${f.status}] [${f.severity}] (${f.reportedBy.join(', ')} | ${f.targetSection} | ref:${f.requirementRef}): ${f.issue}${f.reintroductionEvidence ? ` | Reintroduced: ${f.reintroductionEvidence}` : ''}`
              )
              .join('\n')
          : '- No grounded in-scope findings raised'
      }`,
      cycleParseFailures.length > 0
        ? `Incomplete/Malformed Reviewer Outputs:\n${cycleParseFailures.map((e) => `- ${e}`).join('\n')}`
        : '',
      downstreamHandoffs.length > 0
        ? `Routed to Downstream Stages (Do NOT block ${stageName} for these):\n${downstreamHandoffs
            .map((h) => `- [${h.agent} -> ${h.targetOwner}] ${h.issue}`)
            .join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    let qApprove = activeCriticals.length === 0 && cycleParseFailures.length === 0;
    let qRationale = 'All grounded critical findings resolved.';
    let qRevisionDirectives = '';
    let qUnresolved: string[] = [];

    const qDraftTrace = startExecutionTrace({
      agentName: 'Queen',
      conversationId,
      pipelineRunId: pipelineRunId || undefined,
      threadId: thread.id,
      mode: 'COLLABORATION',
      stageName,
      modelTier: AGENT_DEFS.Queen?.modelTier ?? null,
    });

    try {
      if (isPipelineAborted(conversationId, effectiveSignal)) {
        throw new Error(`Draft review aborted for conversation ${conversationId}.`);
      }
      const qRes = await turnFn(
        [
          { role: 'system', content: queenSys },
          { role: 'user', content: queenUsr },
        ],
        {
          agentName: 'Queen',
          mode: 'COLLABORATION',
          correlationId: qDraftTrace.correlationId,
          conversationId,
          signal: effectiveSignal,
          temperature: 0.2,
          maxTokens: isLiveDraftTurn ? (trackedFindings.length > 4 ? 480 : 360) : 500,
        }
      );
      markTraceTimestamp(qDraftTrace.correlationId, 'completedAt');
      recordTraceMetrics(qDraftTrace.correlationId, { status: 'COMPLETED' });
      const qJson = extractJsonObject(qRes.content);
      if (qJson) {
        qApprove = Boolean(qJson.approveFinalization);
        qRationale = String(qJson.rationale || qRationale);
        qRevisionDirectives = String(qJson.revisionDirectives || '');
        qUnresolved = Array.isArray(qJson.unresolvedConcerns) ? qJson.unresolvedConcerns.map(String) : [];
      }
    } catch (qErr: any) {
      markTraceTimestamp(qDraftTrace.correlationId, 'completedAt');
      recordTraceMetrics(qDraftTrace.correlationId, { status: 'FAILED', failureReason: qErr?.message || String(qErr) });
      if (isAbortError(qErr, effectiveSignal) || isPipelineAborted(conversationId, effectiveSignal)) {
        throw qErr;
      }
    }

    // Fail closed if OPEN/REINTRODUCED critical findings or incomplete parses exist,
    // while allowing Queen to cap non-deterministic reviewer parse hiccups / soft non-SEC churn on final cycle.
    const hasReintroduced = activeCriticals.some((f) => f.status === 'REINTRODUCED');
    const hasHardDeterministicCritical = activeCriticals.some(
      (f) =>
        f.requirementRef.startsWith('SEC-INV-') ||
        detectDeterministicFindingViolation({ finding: f, draftContent: currentDraft }).stillViolated
    );
    const queenCanCapParseNoise =
      !hasReintroduced &&
      !hasHardDeterministicCritical &&
      activeCriticals.length === 0 &&
      cycleParseFailures.length > 0 &&
      participatingSet.size > 2; // At least one peer reviewer succeeded cleanly alongside stage author + Queen

    if ((activeCriticals.length > 0 || (cycleParseFailures.length > 0 && !queenCanCapParseNoise)) && qApprove) {
      qApprove = false;
    }
    if (queenCanCapParseNoise && !qApprove) {
      qApprove = true;
      qRationale = `[QUEEN PARSE-NOISE CAP] Approved ${artifactName} at cycle ${cycle}/${maxRevisionCycles}: zero grounded critical defects remain (${cycleParseFailures.length} non-blocking reviewer JSON truncation warning(s) recorded).`;
    }
    if (!qApprove && activeCriticals.length > 0) {
      // Send ONLY grounded artifact findings to the stage author — never ask the author to revise over a reviewer's truncated JSON.
      const formattedCriticals = activeCriticals
        .map(
          (f) =>
            `- [${f.id}]${f.status === 'REINTRODUCED' ? ' [REINTRODUCED]' : ''} [${f.targetSection}] (ref: ${f.requirementRef}): ${f.issue}${f.proposedFix ? ` -> Fix: ${f.proposedFix}` : ''}${f.reintroductionEvidence ? ` (${f.reintroductionEvidence})` : ''}`
        )
        .join('\n');
      qRevisionDirectives = qRevisionDirectives ? `${qRevisionDirectives}\n${formattedCriticals}` : formattedCriticals;
    } else if (
      activeCriticals.length === 0 &&
      cycleParseFailures.length === 0 &&
      !qApprove &&
      trackedFindings.filter((f) => f.status !== 'RESOLVED').length === 0
    ) {
      qApprove = true;
      qRationale =
        downstreamHandoffs.length > 0
          ? `Approved ${artifactName}: all in-scope objections resolved; ${downstreamHandoffs.length} downstream concern(s) handed off.`
          : 'Approved: zero unresolved critical findings.';
    }

    // Persist tracked findings inside DeliberationState
    await prisma.deliberationState.update({
      where: { id: delib.id },
      data: {
        disagreementsJson: JSON.stringify(
          trackedFindings.map((f) => ({
            id: f.id,
            issue: `[${f.targetSection} | ref:${f.requirementRef}] ${f.issue}`,
            parties: f.reportedBy,
            assumptions: [f.validatedSource],
            resolved: f.status === 'RESOLVED',
            resolutionNote:
              f.status === 'REINTRODUCED'
                ? `REINTRODUCED cycle ${f.reintroducedInCycle}: ${f.reintroductionEvidence || ''}`
                : f.status === 'RESOLVED'
                ? `Resolved in cycle ${f.resolvedInCycle}`
                : undefined,
          }))
        ),
      },
    }).catch(() => {});

    if (qApprove) {
      const decisionRec = await prisma.meetingDecisionRecord.create({
        data: {
          roomId: room.id,
          threadId: thread.id,
          title: `Finalize ${artifactName}`,
          context: `Collective Draft Review (${importanceLevel}) across ${cycle} cycle(s), ${totalBatchesReviewed} batch(es)`,
          problem: `Validate ${artifactName} against upstream contracts, feasibility, security, and objective`,
          alternatives: JSON.stringify(revisionsSummary),
          participatingAgents: JSON.stringify(Array.from(participatingSet)),
          argumentsPresented: JSON.stringify(significantChallenges.map((c) => ({ argument: c }))),
          decision: `Approved and finalized ${artifactName}`,
          supportingEvidence: qRationale,
          associatedFiles: JSON.stringify([artifactName]),
          importanceLevel,
          relatedArtifact: artifactName,
          status: 'ACCEPTED',
          proposedBy: 'Queen',
        },
      });

      await prisma.deliberationState.update({
        where: { id: delib.id },
        data: {
          status: 'CONCLUDED',
          roundCount: cycle,
          revisionCount,
          lastAssessmentReason: qRationale,
        },
      });

      await prisma.meetingThread.update({
        where: { id: thread.id },
        data: { status: 'RESOLVED' },
      }).catch(() => {});

      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'STATUS_UPDATE',
        content: `[ARTIFACT FINALIZED] \`${artifactName}\` approved after ${cycle} review cycle(s) and ${revisionCount} revision(s). Covered ${coveredSectionIdSet.size} section(s). Rationale: ${qRationale}`,
        referencedFiles: [artifactName],
        isImportant: true,
      });

      return {
        finalized: true,
        skippedReview: false,
        finalContent: currentDraft,
        revisionCount,
        deliberationId: delib.id,
        decisionId: decisionRec.id,
        unresolvedConcerns: qUnresolved,
        participatingAgents: Array.from(participatingSet),
        structuredFindings: trackedFindings,
        rejectedFindings,
        reviewedBatchCount: totalBatchesReviewed,
        coveredSectionIds: Array.from(coveredSectionIdSet),
      };
    }

    // Revision requested!
    if (cycle < maxRevisionCycles && reviseDraftFn) {
      revisionCount++;
      const combinedDirectives =
        qRevisionDirectives ||
        activeCriticals.map((f) => `- [${f.id}] (${f.targetSection}): ${f.issue} -> Fix: ${f.proposedFix}`).join('\n');

      revisionsSummary.push(`Revision ${revisionCount}: ${combinedDirectives.slice(0, 180)}`);

      await prisma.deliberationState.update({
        where: { id: delib.id },
        data: {
          status: 'REVISION_REQUESTED',
          roundCount: cycle,
          revisionCount,
          lastAssessmentReason: `Revision requested before finalization: ${combinedDirectives.slice(0, 180)}`,
        },
      });

      await postMeetingMessage({
        roomId: room.id,
        threadId: thread.id,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'CHALLENGE',
        content: `[REVISION REQUESTED] @${stageName} must resolve ALL ${activeCriticals.length} finding(s) in \`${artifactName}\` before finalization:\n${combinedDirectives}`,
        referencedFiles: [artifactName],
        mentions: isRegisteredAgent(stageName) ? [stageName] : [],
        isImportant: true,
      });

      currentDraft = await reviseDraftFn(combinedDirectives, currentDraft, {
        trackedFindings,
        cycle,
      });
      continue;
    }

    // Exhausted cycles with unresolved critical / reintroduced concerns -> Fail closed!
    const blockingReason =
      qRevisionDirectives ||
      activeCriticals
        .map((f) => `[${f.id}]${f.status === 'REINTRODUCED' ? ' [REINTRODUCED]' : ''} ${f.issue}`)
        .join('; ') ||
      cycleParseFailures.join('; ') ||
      qRationale;

    await prisma.deliberationState.update({
      where: { id: delib.id },
      data: {
        status: 'NEEDS_CLARIFICATION',
        roundCount: cycle,
        revisionCount,
        lastAssessmentReason: `Blocked finalization: ${blockingReason.slice(0, 200)}`,
      },
    });

    return {
      finalized: false,
      skippedReview: false,
      finalContent: currentDraft,
      revisionCount,
      deliberationId: delib.id,
      blockingReason,
      unresolvedConcerns:
        qUnresolved.length > 0
          ? qUnresolved
          : [
              ...activeCriticals.map((f) => `[${f.id}] ${f.issue}${f.reintroductionEvidence ? ` (${f.reintroductionEvidence})` : ''}`),
              ...cycleParseFailures,
            ],
      participatingAgents: Array.from(participatingSet),
      structuredFindings: trackedFindings,
      rejectedFindings,
      reviewedBatchCount: totalBatchesReviewed,
      coveredSectionIds: Array.from(coveredSectionIdSet),
    };
  }

  return {
    finalized: false,
    skippedReview: false,
    finalContent: currentDraft,
    revisionCount,
    deliberationId: delib.id,
    blockingReason: 'Max revision cycles exhausted without Queen finalization approval.',
    unresolvedConcerns:
      trackedFindings.filter((f) => f.status !== 'RESOLVED').map((f) => `[${f.id}] ${f.issue}`).length > 0
        ? trackedFindings.filter((f) => f.status !== 'RESOLVED').map((f) => `[${f.id}] ${f.issue}`)
        : significantChallenges,
    participatingAgents: Array.from(participatingSet),
    structuredFindings: trackedFindings,
    rejectedFindings,
    reviewedBatchCount: totalBatchesReviewed,
    coveredSectionIds: Array.from(coveredSectionIdSet),
  };
}
