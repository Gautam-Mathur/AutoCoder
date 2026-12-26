import crypto from 'crypto';
import { prisma } from '../../../db';
import {
  InferenceOptions,
  InferenceTurnResult,
  Message,
  runInferenceTurn,
} from '../../inference';
import { getPipelineAbortSignal, pipelineEvents } from '../pipeline-lifecycle';
import {
  isMeetingRoomEnabled,
  sanitizePublicDiscussionContent,
  SECURITY_BOUNDARY_NOTICE,
} from './config';
import { getRegisteredAgentMetadata, isRegisteredAgent } from './directory';
import {
  createMeetingThread,
  getOrCreateMeetingRoom,
  isSemanticallyDuplicateMessage,
  joinMeetingRoom,
  postMeetingMessage,
  proposeDecisionRecord,
  updateDecisionStatus,
} from './room-service';
import {
  classifyValidationFailures,
  CorrectionTarget,
  CriticalIssueOwnershipRecord,
  DependencyCheckId,
  evaluateValidationDependencies,
  FailureClassification,
  investigateOwnedFilesError,
  OwnedFilesInvestigationReport,
  validateProposedCorrectionNoCosmeticFix,
} from './validation-integrity';

export type ChallengeLifecycleState =
  | 'DETECTED'
  | 'INCIDENT_OPENED'
  | 'INVESTIGATION'
  | 'DELIBERATION'
  | 'DECISION'
  | 'CORRECTION'
  | 'REVALIDATION'
  | 'RESUMPTION'
  | 'HUMAN_CLARIFICATION_REQUIRED'
  | 'HALTED_DUPLICATE';

export type ResolutionEventName =
  | 'CHALLENGE_RAISED'
  | 'INCIDENT_OPENED'
  | 'INVESTIGATION_STARTED'
  | 'AGENT_RESPONSE'
  | 'AGENT_DISAGREEMENT'
  | 'EVIDENCE_SUBMITTED'
  | 'DECISION_REQUESTED'
  | 'DECISION_RECORDED'
  | 'CORRECTION_REQUESTED'
  | 'ARTIFACT_REVISED'
  | 'VALIDATION_STARTED'
  | 'VALIDATION_PASSED'
  | 'VALIDATION_FAILED'
  | 'INCIDENT_RESOLVED';

export type QueenDetermination =
  | 'FIX_STAGE_ARTIFACT'
  | 'FIX_UPSTREAM_SPEC'
  | 'AMBIGUOUS_NEED_HUMAN'
  | 'FIX_VALIDATOR_CONTRACT';

export interface StructuredChallengeDetails {
  exactContradiction: string;
  sourceArtifacts: string[];
  conflictingValues: Record<string, string>;
  requirementReferences: string[];
  downstreamImpact: string;
  requiredResolution: string;
  classifications?: FailureClassification[];
  ownedFilesInvestigation?: OwnedFilesInvestigationReport[];
}

export interface ChallengeResolutionCycleResult {
  resolutionId: string;
  roomId?: string;
  threadId?: string;
  decisionId?: string;
  lifecycleState: ChallengeLifecycleState;
  allowRetry: boolean;
  requiresHumanClarification: boolean;
  duplicateBlocked: boolean;
  persistentRetryCount: number;
  queenDetermination: QueenDetermination | null;
  correctionTarget: CorrectionTarget | null;
  classifications: FailureClassification[];
  approvedDirective: string;
  resolutionOwnership?: CriticalIssueOwnershipRecord;
  emittedEvents: ResolutionEventName[];
  participatingAgents: string[];
  reason: string;
}

export type ChallengeInferenceFn = (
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
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first === -1 || last <= first) return null;
  try {
    return JSON.parse(candidate.slice(first, last + 1));
  } catch {
    return null;
  }
}

function emitChallengeEvent(
  conversationId: string,
  eventName: ResolutionEventName,
  agent: string,
  message: string,
  data: Record<string, any>
) {
  pipelineEvents.emit(`event:${conversationId}`, {
    type: eventName,
    agent,
    message,
    data,
  });
}

export function computeChallengeFingerprint(stageName: string, errors: string[]): string {
  const normalized = [...errors].map((e) => e.trim()).sort().join('||');
  return crypto.createHash('sha256').update(`${stageName}::${normalized}`).digest('hex');
}

/**
 * Extracts a structured challenge record from contract validation errors & upstream specs.
 */
export function extractStructuredChallenge(params: {
  stageName: string;
  validationErrors: string[];
  upstreamArtifacts?: Record<string, string>;
  candidateContent?: string;
  previouslyPassedChecks?: DependencyCheckId[];
}): StructuredChallengeDetails {
  const {
    stageName,
    validationErrors,
    upstreamArtifacts = {},
    candidateContent = '',
    previouslyPassedChecks = [],
  } = params;
  const combinedErrors = validationErrors.join('; ');
  const isAuthConflict = /auth|authentication/i.test(combinedErrors);

  const classifications = classifyValidationFailures({
    stageName,
    errors: validationErrors,
    candidateContent,
    upstreamArtifacts,
    previouslyPassedChecks,
  });

  const ownedFilesInvestigation: OwnedFilesInvestigationReport[] = [];
  if (stageName === 'Architect') {
    for (const err of validationErrors) {
      const m = err.match(/Module "([^"]+)" (?:has no "- Owned Files:" entries|is missing "- Owned Files:")/i);
      if (m) {
        ownedFilesInvestigation.push(
          investigateOwnedFilesError({
            moduleName: m[1],
            architectureContent: candidateContent,
            upstreamArtifacts,
          })
        );
      }
    }
  }

  const conflictingValues: Record<string, string> = {};
  if (isAuthConflict) {
    const planText = upstreamArtifacts['plan.md'] || '';
    const reqText = upstreamArtifacts['requirements.md'] || '';
    const archText = stageName === 'Architect' ? candidateContent : upstreamArtifacts['architecture.md'] || '';
    const archAuth = archText.match(/\*\*Authentication\*\*:\s*([^\n]+)/i)?.[1]?.trim();
    const planAuth = planText.match(/(?:Authentication|Auth)[^:\n]*:\s*([^\n]+)/i)?.[1]?.trim();
    const reqAuth = reqText.match(/(?:Authentication|auth)[^.\n]*/i)?.[0]?.trim();

    if (archAuth) conflictingValues['architecture.md'] = `Authentication = ${archAuth}`;
    if (planAuth) conflictingValues['plan.md'] = planAuth;
    if (reqAuth) conflictingValues['requirements.md'] = reqAuth;
  } else {
    conflictingValues[stageName] = combinedErrors.slice(0, 300);
  }

  return {
    exactContradiction: combinedErrors,
    sourceArtifacts: Array.from(new Set([...Object.keys(upstreamArtifacts), stageName])),
    conflictingValues,
    requirementReferences: Array.from(new Set(classifications.map((c) => `${c.category} (${c.authoritativeSource})`))),
    downstreamImpact:
      stageName === 'Architect'
        ? 'Blocks System API/DB schema, Security boundaries, Blueprinter contracts, and Coder implementation.'
        : `Blocks downstream stages relying on ${stageName} output.`,
    requiredResolution: classifications.some((c) => c.blocksBlindRetry)
      ? `Resolve ${classifications[0].category} at ${classifications[0].recommendedFixTarget} before retrying generation.`
      : isAuthConflict
      ? 'Establish authoritative authentication requirement (A: fix architecture.md, B: reconcile plan/requirements, C: request human clarification).'
      : `Investigate root cause and revise ${stageName} artifact with verified evidence.`,
    classifications,
    ...(ownedFilesInvestigation.length > 0 ? { ownedFilesInvestigation } : {}),
  };
}

export type V2FailureCategory =
  | 'SOURCE_REQUIREMENT_CONFLICT'
  | 'AGENT_OUTPUT_OMISSION'
  | 'PARSER_FAILURE'
  | 'SCHEMA_VALIDATION_FAILURE'
  | 'FILE_MANIFEST_MISMATCH'
  | 'ARTIFACT_VERSION_MISMATCH'
  | 'CONTEXT_INJECTION_FAILURE'
  | 'DEPENDENCY_MISMATCH'
  | 'VALIDATOR_FALSE_POSITIVE'
  | 'TOOL_EXECUTION_FAILURE';

export interface RepairPacketPayload {
  failureId: string;
  failureCategory: V2FailureCategory;
  originalArtifactVersion: number;
  exactValidationError: string;
  evidenceLocation: string;
  expectedCondition: string;
  actualCondition: string;
  rootCauseDiagnosis: string;
  responsibleComponent: string;
  requiredCorrection: string;
  acceptedDecisions: string[];
  relevantRequirements: string[];
  regressionConstraints: string;
  acceptanceCriteria: string;
  retryAttempt: number;
}

export function mapToV2FailureCategory(
  error: string,
  legacyCategory?: string
): V2FailureCategory {
  const lower = (error || '').toLowerCase();
  if (legacyCategory === 'PARSER_DEFECT' || /parser error|unknown module field/i.test(lower)) {
    return 'PARSER_FAILURE';
  }
  if (legacyCategory === 'CONTRACT_DEFECT' || /false positive|unsupported/i.test(lower)) {
    return 'VALIDATOR_FALSE_POSITIVE';
  }
  if (legacyCategory === 'REQUIREMENT_AMBIGUITY' || /contradiction|conflict|specification contradiction/i.test(lower)) {
    return 'SOURCE_REQUIREMENT_CONFLICT';
  }
  if (/missing required|missing\s+"?###|section.*empty|missing\s+"?-[^"]*:|no backend required/i.test(lower)) {
    return 'SCHEMA_VALIDATION_FAILURE';
  }
  if (/project files|folder structure|absent from architecture|not claimed|manifest/i.test(lower)) {
    return 'FILE_MANIFEST_MISMATCH';
  }
  if (/version|stale workspace hash/i.test(lower)) {
    return 'ARTIFACT_VERSION_MISMATCH';
  }
  if (/depends on|cycle|dependency|unknown module/i.test(lower)) {
    return 'DEPENDENCY_MISMATCH';
  }
  if (/inflow|context/i.test(lower)) {
    return 'CONTEXT_INJECTION_FAILURE';
  }
  if (/command|tool|spawn|execution failed/i.test(lower)) {
    return 'TOOL_EXECUTION_FAILURE';
  }
  return 'AGENT_OUTPUT_OMISSION';
}

export function selectDependencyAwareAgents(stageName: string, errors: string[]): string[] {
  const combined = `${stageName} ${errors.join(' ')}`.toLowerCase();
  const agents = new Set<string>(['Reviewer']);

  if (/\b(?:prisma|database|schema|sql|table|migration|entity)\b/.test(combined)) {
    agents.add('System');
    agents.add('Coder');
    agents.add('Tester');
    if (/\b(?:architecture|module|contract|auth|encryption|pii)\b/.test(combined)) {
      agents.add('Architect');
    }
    if (/\b(?:auth|security|encryption|secret|token|pii|password)\b/.test(combined)) {
      agents.add('Security');
    }
    // Note: Designer is NOT added for DB schema issues unless explicit UI/flow coupling exists
    if (/\b(?:ui|component|page|form|user[- ]flow)\b/.test(combined)) {
      agents.add('Designer');
    }
  } else if (/\b(?:auth|authentication|security|jwt|session|secret|vault)\b/.test(combined)) {
    ['Planner', 'Architect', 'System', 'Security', 'Coder', 'Tester'].forEach((a) => agents.add(a));
  } else if (/\b(?:ui|layout|design|component|css|page|responsive|drag|drop)\b/.test(combined)) {
    ['Designer', 'Architect', 'Coder', 'Tester'].forEach((a) => agents.add(a));
  } else if (/\b(?:architecture|module|owned files|depends on|project files|folder structure)\b/.test(combined)) {
    ['Architect', 'System', 'Blueprinter'].forEach((a) => agents.add(a));
  } else if (/\b(?:blueprint|interface|export)\b/.test(combined)) {
    ['Blueprinter', 'Architect', 'Coder'].forEach((a) => agents.add(a));
  } else {
    agents.add(stageName);
    agents.add('Debugger');
  }

  if (isRegisteredAgent(stageName) && stageName !== 'Queen') {
    agents.add(stageName);
  }
  return Array.from(agents).filter((a) => isRegisteredAgent(a) && a !== 'Queen');
}

function selectAgentsForChallenge(stageName: string, errors: string[]): string[] {
  return selectDependencyAwareAgents(stageName, errors);
}

/**
 * Enforces the full Challenge Resolution Lifecycle BEFORE any stage retry is allowed:
 * DETECTED -> INCIDENT_OPENED -> INVESTIGATION -> DELIBERATION -> DECISION -> CORRECTION -> REVALIDATION -> RESUMPTION
 */
export async function runChallengeResolutionCycle(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  challengerAgent?: string;
  validationErrors: string[];
  candidateContent: string;
  upstreamArtifacts?: Record<string, string>;
  originalObjective?: string;
  maxRetries?: number;
  previouslyPassedChecks?: DependencyCheckId[];
  skipAutonomousLLM?: boolean;
  inferenceTurnFn?: ChallengeInferenceFn;
  patchFailure?: { conflictCodes: string[]; patchErrors: string[] };
}): Promise<ChallengeResolutionCycleResult> {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    challengerAgent = 'Reviewer',
    validationErrors,
    candidateContent,
    upstreamArtifacts = {},
    originalObjective = '',
    maxRetries = 3,
    previouslyPassedChecks = [],
    skipAutonomousLLM = false,
    inferenceTurnFn,
    patchFailure,
  } = params;

  const challengeFingerprint = computeChallengeFingerprint(stageName, validationErrors);
  const candidateHash = crypto.createHash('sha256').update(candidateContent || '').digest('hex');
  const structuredChallenge = extractStructuredChallenge({
    stageName,
    validationErrors,
    upstreamArtifacts,
    candidateContent,
    previouslyPassedChecks,
  });
  const classifications = structuredChallenge.classifications || [];
  evaluateValidationDependencies({ errors: validationErrors });

  // Load persistent ChallengeResolution for this (conversationId, stageName, fingerprint)
  // NEVER reset retry count across pipeline interruptions/resumptions!
  let record = await prisma.challengeResolution.findFirst({
    where: {
      conversationId,
      stageName,
      challengeFingerprint,
    },
    orderBy: { createdAt: 'desc' },
  });

  const emittedEvents: ResolutionEventName[] = [];
  const recordEvent = async (
    transitions: ResolutionEventName[],
    ev: ResolutionEventName,
    agent: string,
    msg: string,
    data: Record<string, any> = {}
  ) => {
    transitions.push(ev);
    emittedEvents.push(ev);
    emitChallengeEvent(conversationId, ev, agent, msg, data);
  };

  let transitions = record ? safeParseJson<ResolutionEventName[]>(record.transitionsJson, []) : [];
  let hashHistory = record ? safeParseJson<string[]>(record.artifactHashHistoryJson, []) : [];
  const previousRetryCount = record?.persistentRetryCount ?? 0;
  const nextRetryCount = previousRetryCount + 1;

  // Duplicate unchanged artifact + identical challenge guard (Section 5)
  // Do NOT misclassify a rejected incremental patch (EMPTY_PATCH / MISSING_TARGET / UNEXPECTED_DELETION)
  // as a blind semantic duplicate when retry budget still remains.
  const causedByRejectedPatch =
    Boolean(patchFailure) &&
    ((patchFailure?.conflictCodes?.length ?? 0) > 0 || (patchFailure?.patchErrors?.length ?? 0) > 0);
  const isExactUnchangedRepeat =
    !causedByRejectedPatch &&
    hashHistory.length > 0 &&
    hashHistory[hashHistory.length - 1] === candidateHash;
  hashHistory.push(candidateHash);

  const room = isMeetingRoomEnabled()
    ? await getOrCreateMeetingRoom({
        conversationId,
        pipelineRunId: pipelineRunId || null,
        stageName,
      }).catch(() => null)
    : null;

  let threadId = record?.threadId || undefined;
  if (room && !threadId) {
    const thread = await createMeetingThread({
      roomId: room.id,
      topic: `challenge-${stageName.toLowerCase()}-${challengeFingerprint.slice(0, 8)}`,
      title: `[CHALLENGE] ${stageName}: ${structuredChallenge.exactContradiction.slice(0, 70)}`,
      category: /auth|security/i.test(structuredChallenge.exactContradiction) ? 'security' : 'architecture',
      createdBy: challengerAgent,
    }).catch(() => null);
    threadId = thread?.id;
  }

  if (!record) {
    record = await prisma.challengeResolution.create({
      data: {
        conversationId,
        pipelineRunId: pipelineRunId || null,
        roomId: room?.id || null,
        threadId: threadId || null,
        stageName,
        lifecycleState: 'DETECTED',
        challengeFingerprint,
        artifactHashHistoryJson: JSON.stringify(hashHistory),
        persistentRetryCount: nextRetryCount,
        maxRetries,
        challengerAgent,
        contradictionJson: JSON.stringify(structuredChallenge),
        classificationsJson: JSON.stringify(classifications),
      },
    });
  } else {
    record = await prisma.challengeResolution.update({
      where: { id: record.id },
      data: {
        artifactHashHistoryJson: JSON.stringify(hashHistory),
        persistentRetryCount: nextRetryCount,
        classificationsJson: JSON.stringify(classifications),
      },
    });
  }

  // Step 1: CHALLENGE_RAISED + INCIDENT_OPENED
  await recordEvent(
    transitions,
    'CHALLENGE_RAISED',
    challengerAgent,
    `[${challengerAgent}] Raised structured challenge against ${stageName}: ${structuredChallenge.exactContradiction}`,
    { resolutionId: record.id, challengeFingerprint, structuredChallenge }
  );

  if (room && threadId) {
    await postMeetingMessage({
      roomId: room.id,
      threadId,
      authorName: isRegisteredAgent(challengerAgent) ? challengerAgent : 'Reviewer',
      authorType: 'AGENT',
      messageType: 'CHALLENGE',
      content:
        `[CHALLENGE_RAISED]\n` +
        `- Exact Contradiction: ${structuredChallenge.exactContradiction}\n` +
        `- Source Artifacts: ${structuredChallenge.sourceArtifacts.join(', ')}\n` +
        `- Conflicting Values: ${JSON.stringify(structuredChallenge.conflictingValues)}\n` +
        `- Downstream Impact: ${structuredChallenge.downstreamImpact}\n` +
        `- Required Resolution: ${structuredChallenge.requiredResolution}`,
      referencedFiles: structuredChallenge.sourceArtifacts,
      mentions: ['Queen', stageName],
      isImportant: true,
    }).catch(() => {});
  }

  // Enforce loop-prevention block BEFORE allowing another retry
  if (isExactUnchangedRepeat || nextRetryCount > maxRetries) {
    const haltState: ChallengeLifecycleState =
      nextRetryCount > maxRetries ? 'HUMAN_CLARIFICATION_REQUIRED' : 'HALTED_DUPLICATE';
    const haltReason = isExactUnchangedRepeat
      ? `Blocked blind duplicate retry: ${stageName} produced unchanged artifact hash (${candidateHash.slice(0, 8)}) with identical challenge.`
      : `Blocked retry: persistent retry budget exhausted (${nextRetryCount - 1}/${maxRetries}). Escalating for human intervention.`;

    await prisma.challengeResolution.update({
      where: { id: record.id },
      data: {
        lifecycleState: haltState,
        transitionsJson: JSON.stringify(transitions),
      },
    });

    await prisma.repairPacketRecord
      .create({
        data: {
          conversationId,
          pipelineRunId: pipelineRunId || null,
          stageName,
          failureId: `FAIL-${record.id.slice(0, 8)}`,
          failureCategory: mapToV2FailureCategory(
            structuredChallenge.exactContradiction,
            classifications[0]?.category
          ),
          originalArtifactVersion: 1,
          exactValidationError: structuredChallenge.exactContradiction.slice(0, 1000),
          evidenceLocation: stageName,
          expectedCondition: 'Modified artifact resolving prior failure',
          actualCondition: haltReason,
          rootCauseDiagnosis: haltReason,
          responsibleComponent: stageName,
          requiredCorrection: isExactUnchangedRepeat
            ? 'Artifact must be modified before retrying validation.'
            : 'Escalate to Queen for decision resolution (bounded retry limit reached).',
          retryAttempt: nextRetryCount,
          validationResult: isExactUnchangedRepeat ? 'BLOCKED_UNCHANGED' : 'ESCALATED_TO_QUEEN',
          unchangedArtifactBlocked: isExactUnchangedRepeat,
        },
      })
      .catch(() => {});

    if (room && threadId) {
      await postMeetingMessage({
        roomId: room.id,
        threadId,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'CHALLENGE',
        content: `[${haltState}] ${haltReason}`,
        isImportant: true,
      }).catch(() => {});
    }

    return {
      resolutionId: record.id,
      roomId: room?.id,
      threadId,
      lifecycleState: haltState,
      allowRetry: false,
      requiresHumanClarification: haltState === 'HUMAN_CLARIFICATION_REQUIRED',
      duplicateBlocked: isExactUnchangedRepeat,
      persistentRetryCount: nextRetryCount,
      queenDetermination: null,
      correctionTarget: null,
      classifications,
      approvedDirective: '',
      emittedEvents,
      participatingAgents: [challengerAgent, 'Queen'],
      reason: haltReason,
    };
  }

  // Transition: INCIDENT_OPENED -> INVESTIGATION
  await recordEvent(
    transitions,
    'INCIDENT_OPENED',
    'Queen',
    `Queen opened resolution incident ${record.id.slice(0, 8)} for ${stageName} challenge.`,
    { resolutionId: record.id }
  );

  const participatingAgents = selectAgentsForChallenge(stageName, validationErrors);
  if (room) {
    await joinMeetingRoom({ roomId: room.id, agentName: 'Queen', currentAssignment: `Resolving ${stageName} challenge` }).catch(() => {});
    for (const ag of participatingAgents) {
      await joinMeetingRoom({ roomId: room.id, agentName: ag, currentAssignment: `Investigating ${stageName} contradiction` }).catch(() => {});
    }
  }

  await recordEvent(
    transitions,
    'INVESTIGATION_STARTED',
    'Queen',
    `Investigation started with specialists: ${participatingAgents.join(', ')}`,
    { resolutionId: record.id, participatingAgents }
  );

  // If MOCK_INFERENCE=true and no explicit inferenceTurnFn injected, do not hit live localhost Ollama
  const canInvokeLLM = !skipAutonomousLLM && !(process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn);
  const turnFn = inferenceTurnFn || runInferenceTurn;
  const effectiveSignal = getPipelineAbortSignal(conversationId);

  const agentEvidence: Array<{ agent: string; finding: string; proposedAction: string }> = [];

  if (canInvokeLLM) {
    for (const agent of participatingAgents) {
      const meta = getRegisteredAgentMetadata(agent);
      if (!meta) continue;

      const sysMsg = [
        `You are ${agent} (${meta.role}) investigating Contract Challenge ${record.id.slice(0, 8)} on stage "${stageName}".`,
        `Specialization: ${meta.specialization}.`,
        `Address the exact contradiction using evidence from the source artifacts. Do NOT repeat prior findings or claim resolution without verification evidence.`,
        `Prior Agent Findings So Far:\n${
          agentEvidence.length > 0
            ? agentEvidence.map((e) => `- ${e.agent}: ${e.finding}`).join('\n')
            : '(First investigator)'
        }`,
        `Respond STRICTLY in JSON: { "disagreesWithPrior": boolean, "response": string, "evidence": string, "recommendedDetermination": "FIX_STAGE_ARTIFACT"|"FIX_UPSTREAM_SPEC"|"AMBIGUOUS_NEED_HUMAN", "correctionStep": string }`,
        SECURITY_BOUNDARY_NOTICE,
      ].join('\n\n');

      const usrMsg = [
        `Original User Objective: ${originalObjective || '(see plan.md)'}`,
        `Structured Challenge:\n${JSON.stringify(structuredChallenge, null, 2)}`,
        `Upstream Artifacts Present: ${Object.keys(upstreamArtifacts).join(', ')}`,
        candidateContent ? `Current ${stageName} Candidate Excerpt:\n${candidateContent.slice(0, 2000)}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      let res: InferenceTurnResult;
      try {
        res = await turnFn(
          [
            { role: 'system', content: sysMsg },
            { role: 'user', content: usrMsg },
          ],
          {
            agentName: agent,
            mode: 'COLLABORATION',
            conversationId,
            signal: effectiveSignal,
            temperature: 0.2,
            maxTokens: 360,
          }
        );
      } catch {
        continue;
      }

      const parsed = extractJsonObject(res.content);
      const body = sanitizePublicDiscussionContent(parsed?.response || res.content);
      if (!body) continue;

      // Priority 1: Semantic deduplication — avoid repeating identical findings across agents
      if (
        !parsed?.disagreesWithPrior &&
        isSemanticallyDuplicateMessage(
          body,
          agentEvidence.map((e) => e.finding),
          0.72
        )
      ) {
        continue;
      }

      const evidence = String(parsed?.evidence || 'Inspected artifact & contract rules');
      const correctionStep = String(parsed?.correctionStep || body);
      agentEvidence.push({ agent, finding: `${body} (Evidence: ${evidence})`, proposedAction: correctionStep });

      const evType: ResolutionEventName = parsed?.disagreesWithPrior
        ? 'AGENT_DISAGREEMENT'
        : 'AGENT_RESPONSE';
      await recordEvent(transitions, evType, agent, `${agent}: ${body}`, { resolutionId: record.id });
      await recordEvent(transitions, 'EVIDENCE_SUBMITTED', agent, `${agent} submitted evidence: ${evidence}`, {
        resolutionId: record.id,
      });

      if (room && threadId) {
        await postMeetingMessage({
          roomId: room.id,
          threadId,
          authorName: agent,
          authorType: 'AGENT',
          messageType: parsed?.disagreesWithPrior ? 'CHALLENGE' : 'DISCUSSION',
          content: `[${evType}]\n${body}\nEvidence: ${evidence}\nCorrection: ${correctionStep}`,
          referencedFiles: structuredChallenge.sourceArtifacts,
        }).catch(() => {});
      }
    }
  }

  // Transition: DELIBERATION -> DECISION (Queen Determination A, B, or C)
  await recordEvent(
    transitions,
    'DECISION_REQUESTED',
    'Queen',
    `Queen evaluating evidence from ${agentEvidence.length} agent(s) to decide A (fix artifact), B (fix upstream), or C (human clarification).`,
    { resolutionId: record.id }
  );

  const primaryClassification = classifications[0];
  let queenDetermination: QueenDetermination =
    primaryClassification?.category === 'REQUIREMENT_AMBIGUITY'
      ? 'AMBIGUOUS_NEED_HUMAN'
      : primaryClassification?.category === 'PARSER_DEFECT' || primaryClassification?.category === 'CONTRACT_DEFECT'
      ? 'FIX_VALIDATOR_CONTRACT'
      : 'FIX_STAGE_ARTIFACT';
  let correctionTarget: CorrectionTarget = primaryClassification?.recommendedFixTarget || 'ARTIFACT';
  let decisionRationale =
    primaryClassification?.evidence ||
    `Revise ${stageName} artifact to resolve: ${structuredChallenge.exactContradiction}`;
  let approvedDirective =
    `[QUEEN APPROVED CORRECTION — INCIDENT ${record.id.slice(0, 8)}]:\n` +
    `Determination: ${queenDetermination} (Target: ${correctionTarget})\n` +
    `Root Cause / Classification: ${primaryClassification?.category || 'ARTIFACT_STRUCTURE_VIOLATION'} — ${structuredChallenge.exactContradiction}\n` +
    `Required Revision Steps:\n${
      agentEvidence.length > 0
        ? agentEvidence.map((e) => `- (${e.agent}) ${e.proposedAction}`).join('\n')
        : `- Fix ${structuredChallenge.requiredResolution}`
    }`;

  if (canInvokeLLM) {
    try {
      const qRes = await turnFn(
        [
          {
            role: 'system',
            content:
              `You are Queen, central decision authority. Evaluate whether the failure is in:\n` +
              `A) "FIX_STAGE_ARTIFACT": ${stageName} artifact must be revised ("ARTIFACT" or "UPSTREAM_REQUIREMENTS").\n` +
              `B) "FIX_UPSTREAM_SPEC": upstream plan.md/requirements.md conflict.\n` +
              `C) "AMBIGUOUS_NEED_HUMAN": genuine user intent ambiguity requiring human clarification.\n` +
              `D) "FIX_VALIDATOR_CONTRACT": parser defect, artifact schema gap, validation contract mismatch, or agent output instruction defect.\n` +
              `Original user objective is controlling—do NOT follow blind majority or invent cosmetic artifact workarounds for parser/validator bugs.\n` +
              `Respond STRICTLY in JSON: { "determination": "FIX_STAGE_ARTIFACT"|"FIX_UPSTREAM_SPEC"|"AMBIGUOUS_NEED_HUMAN"|"FIX_VALIDATOR_CONTRACT", "correctionTarget": "ARTIFACT"|"AGENT_INSTRUCTIONS"|"ARTIFACT_SCHEMA"|"PARSER"|"VALIDATION_CONTRACT"|"UPSTREAM_REQUIREMENTS"|"HUMAN_CLARIFICATION", "rationale": string, "correctionDirective": string }`,
          },
          {
            role: 'user',
            content:
              `Objective: ${originalObjective}\nChallenge: ${JSON.stringify(structuredChallenge)}\nAgent Evidence:\n` +
              agentEvidence.map((e) => `- ${e.agent}: ${e.finding} -> ${e.proposedAction}`).join('\n'),
          },
        ],
        {
          agentName: 'Queen',
          mode: 'COLLABORATION',
          conversationId,
          signal: effectiveSignal,
          temperature: 0.15,
          maxTokens: 450,
        }
      );
      const qJson = extractJsonObject(qRes.content);
      if (
        qJson?.determination === 'FIX_STAGE_ARTIFACT' ||
        qJson?.determination === 'FIX_UPSTREAM_SPEC' ||
        qJson?.determination === 'AMBIGUOUS_NEED_HUMAN' ||
        qJson?.determination === 'FIX_VALIDATOR_CONTRACT'
      ) {
        queenDetermination = qJson.determination;
      }
      if (
        qJson?.correctionTarget === 'ARTIFACT' ||
        qJson?.correctionTarget === 'AGENT_INSTRUCTIONS' ||
        qJson?.correctionTarget === 'ARTIFACT_SCHEMA' ||
        qJson?.correctionTarget === 'PARSER' ||
        qJson?.correctionTarget === 'VALIDATION_CONTRACT' ||
        qJson?.correctionTarget === 'UPSTREAM_REQUIREMENTS' ||
        qJson?.correctionTarget === 'HUMAN_CLARIFICATION'
      ) {
        correctionTarget = qJson.correctionTarget;
      }
      if (typeof qJson?.rationale === 'string' && qJson.rationale.trim()) {
        decisionRationale = qJson.rationale.trim();
      }
      if (typeof qJson?.correctionDirective === 'string' && qJson.correctionDirective.trim()) {
        approvedDirective =
          `[QUEEN APPROVED CORRECTION — ${queenDetermination} (${correctionTarget}) | INCIDENT ${record.id.slice(0, 8)}]:\n` +
          `${qJson.correctionDirective.trim()}\nRationale: ${decisionRationale}`;
      }
    } catch {
      // Deterministic fallback stays safe
    }
  }

  let decisionId: string | undefined;
  if (room && threadId) {
    const rec = await proposeDecisionRecord({
      roomId: room.id,
      threadId,
      title: `Resolve ${stageName} Challenge (${queenDetermination})`,
      context: `Challenge ${record.id}: ${structuredChallenge.exactContradiction}`,
      problem: structuredChallenge.exactContradiction,
      participatingAgents: ['Queen', ...agentEvidence.map((e) => e.agent)],
      argumentsPresented: agentEvidence.map((e) => ({ agent: e.agent, argument: e.finding })),
      decision: `${queenDetermination}: ${decisionRationale}`,
      supportingEvidence: agentEvidence.map((e) => e.proposedAction).join(' | ') || structuredChallenge.exactContradiction,
      associatedFiles: structuredChallenge.sourceArtifacts,
      status: 'PROPOSED',
      proposedBy: 'Queen',
    }).catch(() => null);

    if (rec) {
      await updateDecisionStatus({
        decisionId: rec.id,
        status: queenDetermination === 'AMBIGUOUS_NEED_HUMAN' ? 'UNDER_DISCUSSION' : 'ACCEPTED',
        actor: 'Queen',
        supportingEvidence: decisionRationale,
      }).catch(() => {});
      decisionId = rec.id;
    }
  }

  await recordEvent(
    transitions,
    'DECISION_RECORDED',
    'Queen',
    `Queen recorded decision ${queenDetermination}: ${decisionRationale}`,
    { resolutionId: record.id, decisionId, queenDetermination }
  );

  // Determination C (Ambiguous) OR Determination D (Parser/Validator/Schema/Contract Defect):
  // Do NOT force blind regeneration retries on an innocent artifact!
  if (
    queenDetermination === 'AMBIGUOUS_NEED_HUMAN' ||
    queenDetermination === 'FIX_VALIDATOR_CONTRACT' ||
    correctionTarget === 'PARSER' ||
    correctionTarget === 'ARTIFACT_SCHEMA' ||
    correctionTarget === 'VALIDATION_CONTRACT'
  ) {
    const haltLifecycle: ChallengeLifecycleState =
      queenDetermination === 'AMBIGUOUS_NEED_HUMAN' ? 'HUMAN_CLARIFICATION_REQUIRED' : 'DECISION';
    const requiresHuman = queenDetermination === 'AMBIGUOUS_NEED_HUMAN';
    await prisma.challengeResolution.update({
      where: { id: record.id },
      data: {
        decisionId: decisionId || null,
        lifecycleState: haltLifecycle,
        queenDetermination,
        correctionTarget,
        approvedDirective,
        transitionsJson: JSON.stringify(transitions),
      },
    });

    if (room && threadId) {
      await postMeetingMessage({
        roomId: room.id,
        threadId,
        authorName: 'Queen',
        authorType: 'AGENT',
        messageType: 'CHALLENGE',
        content: `[${haltLifecycle} — ${correctionTarget}] Blind artifact retry halted: ${decisionRationale}`,
        isImportant: true,
      }).catch(() => {});
    }

    return {
      resolutionId: record.id,
      roomId: room?.id,
      threadId,
      decisionId,
      lifecycleState: haltLifecycle,
      allowRetry: false,
      requiresHumanClarification: requiresHuman,
      duplicateBlocked: false,
      persistentRetryCount: nextRetryCount,
      queenDetermination,
      correctionTarget,
      classifications,
      approvedDirective,
      emittedEvents,
      participatingAgents: ['Queen', ...agentEvidence.map((e) => e.agent)],
      reason: decisionRationale,
    };
  }

  // Determination A/B -> Transition to CORRECTION phase and emit CORRECTION_REQUESTED
  await recordEvent(
    transitions,
    'CORRECTION_REQUESTED',
    'Queen',
    `Correction requested for ${stageName} under Queen directive (${queenDetermination} -> ${correctionTarget}).`,
    { resolutionId: record.id, queenDetermination, correctionTarget }
  );

  await prisma.challengeResolution.update({
    where: { id: record.id },
    data: {
      decisionId: decisionId || null,
      lifecycleState: 'CORRECTION',
      queenDetermination,
      correctionTarget,
      approvedDirective,
      transitionsJson: JSON.stringify(transitions),
    },
  });

  const resolvedOwner =
    correctionTarget === 'UPSTREAM_REQUIREMENTS'
      ? 'Planner'
      : correctionTarget === 'HUMAN_CLARIFICATION'
      ? 'Queen'
      : isRegisteredAgent(stageName)
      ? stageName
      : 'Architect';

  const v2Category = mapToV2FailureCategory(
    structuredChallenge.exactContradiction,
    primaryClassification?.category
  );

  await prisma.repairPacketRecord
    .create({
      data: {
        conversationId,
        pipelineRunId: pipelineRunId || null,
        stageName,
        failureId: `FAIL-${record.id.slice(0, 8)}`,
        failureCategory: v2Category,
        originalArtifactVersion: 1,
        exactValidationError: structuredChallenge.exactContradiction.slice(0, 1000),
        evidenceLocation: `${stageName} (${structuredChallenge.sourceArtifacts.join(', ')})`,
        expectedCondition: `Valid ${stageName} output complying with authoritative requirements & contract`,
        actualCondition: structuredChallenge.exactContradiction.slice(0, 500),
        rootCauseDiagnosis: `[${v2Category}] ${decisionRationale}`,
        responsibleComponent: resolvedOwner,
        requiredCorrection: approvedDirective.slice(0, 800),
        acceptedDecisionsJson: JSON.stringify(decisionId ? [decisionId] : []),
        relevantReqsJson: JSON.stringify(structuredChallenge.requirementReferences),
        regressionConstraints: 'Preserve all previously passing sections, single file ownership, and dependency integrity.',
        acceptanceCriteria: `Deterministic validation of ${stageName} passes with zero contract/requirement violations.`,
        retryAttempt: nextRetryCount,
        validationResult: nextRetryCount >= 2 ? 'ROOT_CAUSE_REASSESSMENT' : 'TARGETED_CORRECTION',
      },
    })
    .catch(() => {});

  const resolutionOwnership: CriticalIssueOwnershipRecord = {
    incidentId: record.id,
    rootCause: decisionRationale,
    participatingAgents: Array.from(new Set(['Queen', ...agentEvidence.map((e) => e.agent)])),
    resolutionOwner: resolvedOwner,
    decision: decisionId ? `${decisionId}: ${queenDetermination}` : queenDetermination,
    correctiveAction: approvedDirective.slice(0, 300),
    verificationEvidence: 'Pending revalidation after targeted correction',
  };

  return {
    resolutionId: record.id,
    roomId: room?.id,
    threadId,
    decisionId,
    lifecycleState: 'CORRECTION',
    allowRetry: true,
    requiresHumanClarification: false,
    duplicateBlocked: false,
    persistentRetryCount: nextRetryCount,
    queenDetermination,
    correctionTarget,
    classifications,
    approvedDirective,
    resolutionOwnership,
    emittedEvents,
    participatingAgents: ['Queen', ...agentEvidence.map((e) => e.agent)],
    reason: decisionRationale,
  };
}

/**
 * Steps 5 & 6: Verifies artifact revision occurred (blocking cosmetic/no-op fixes)
 * and executes revalidation transition: CORRECTION -> REVALIDATION -> RESUMPTION.
 */
export async function recordCorrectionAndRevalidation(params: {
  resolutionId: string;
  conversationId: string;
  stageName: string;
  revisedContent: string;
  previousContent?: string;
  upstreamArtifacts?: Record<string, string>;
  passed: boolean;
  validationErrors?: string[];
}): Promise<{
  lifecycleState: ChallengeLifecycleState;
  emittedEvents: ResolutionEventName[];
  artifactChanged: boolean;
  cosmeticFixBlocked: boolean;
  cosmeticViolations: string[];
}> {
  const {
    resolutionId,
    conversationId,
    stageName,
    revisedContent,
    previousContent,
    upstreamArtifacts = {},
    passed,
    validationErrors = [],
  } = params;
  const record = await prisma.challengeResolution.findUnique({ where: { id: resolutionId } });
  if (!record) {
    return {
      lifecycleState: 'DETECTED',
      emittedEvents: [],
      artifactChanged: false,
      cosmeticFixBlocked: false,
      cosmeticViolations: [],
    };
  }

  const hashHistory = safeParseJson<string[]>(record.artifactHashHistoryJson, []);
  const transitions = safeParseJson<ResolutionEventName[]>(record.transitionsJson, []);
  const newHash = crypto.createHash('sha256').update(revisedContent || '').digest('hex');
  const prevHash = hashHistory.length > 0 ? hashHistory[hashHistory.length - 1] : '';
  const artifactChanged = newHash !== prevHash;

  const cosmeticCheck =
    previousContent !== undefined
      ? validateProposedCorrectionNoCosmeticFix({
          stageName,
          previousContent,
          revisedContent,
          upstreamArtifacts,
        })
      : { allowed: true, violations: [] };
  const effectivePassed = passed && cosmeticCheck.allowed;
  const combinedValidationErrors = cosmeticCheck.allowed
    ? validationErrors
    : [...validationErrors, ...cosmeticCheck.violations];

  const emittedEvents: ResolutionEventName[] = [];
  const pushEv = (ev: ResolutionEventName, agent: string, msg: string) => {
    transitions.push(ev);
    emittedEvents.push(ev);
    emitChallengeEvent(conversationId, ev, agent, msg, { resolutionId, newHash, artifactChanged });
  };

  pushEv(
    'ARTIFACT_REVISED',
    stageName,
    `${stageName} submitted revised artifact (hash=${newHash.slice(0, 8)}, changed=${artifactChanged}).`
  );
  pushEv('VALIDATION_STARTED', 'Reviewer', `Revalidating revised ${stageName} artifact against failed contract.`);

  if (effectivePassed) {
    pushEv('VALIDATION_PASSED', 'Reviewer', `Revised ${stageName} artifact passed contract validation.`);
    pushEv(
      'INCIDENT_RESOLVED',
      'Queen',
      `Challenge resolution ${resolutionId.slice(0, 8)} verified and resolved; pipeline resumption authorized.`
    );

    await prisma.challengeResolution.update({
      where: { id: resolutionId },
      data: {
        lifecycleState: 'RESUMPTION',
        revalidationPassed: true,
        resolvedAt: new Date(),
        transitionsJson: JSON.stringify(transitions),
      },
    });

    if (record.roomId && record.threadId) {
      await postMeetingMessage({
        roomId: record.roomId,
        threadId: record.threadId,
        authorName: 'Reviewer',
        authorType: 'AGENT',
        messageType: 'STATUS_UPDATE',
        content: `[VALIDATION_PASSED / INCIDENT_RESOLVED] Verified revised \`${stageName}\` artifact (hash \`${newHash.slice(0, 8)}\`). Contract passes; pipeline authorized to resume.`,
        isImportant: true,
      }).catch(() => {});

      await prisma.meetingThread.update({
        where: { id: record.threadId },
        data: { status: 'RESOLVED' },
      }).catch(() => {});
    }

    return {
      lifecycleState: 'RESUMPTION',
      emittedEvents,
      artifactChanged,
      cosmeticFixBlocked: false,
      cosmeticViolations: [],
    };
  }

  pushEv(
    'VALIDATION_FAILED',
    'Reviewer',
    `Revised ${stageName} artifact failed validation: ${combinedValidationErrors.join('; ')}`
  );

  await prisma.challengeResolution.update({
    where: { id: resolutionId },
    data: {
      lifecycleState: 'REVALIDATION',
      revalidationPassed: false,
      transitionsJson: JSON.stringify(transitions),
    },
  });

  return {
    lifecycleState: 'REVALIDATION',
    emittedEvents,
    artifactChanged,
    cosmeticFixBlocked: !cosmeticCheck.allowed,
    cosmeticViolations: cosmeticCheck.violations,
  };
}
