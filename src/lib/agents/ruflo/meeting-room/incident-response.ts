import crypto from 'crypto';
import { prisma } from '../../../db';
import {
  InferenceOptions,
  InferenceTurnResult,
  Message,
  runInferenceTurn,
} from '../../inference';
import { getPipelineAbortSignal, pipelineEvents } from '../pipeline-lifecycle';
import { readVirtualFile } from '../vfs';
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
import { reopenDeliberationOnFinding } from './deliberation-engine';
import { CriticalIssueOwnershipRecord } from './validation-integrity';

export type IncidentSeverityLevel =
  | 'LEVEL_1_LOCAL'
  | 'LEVEL_2_CROSS_COMPONENT'
  | 'LEVEL_3_FOUNDATIONAL'
  | 'LEVEL_4_UNRESOLVED_UNSAFE';

export type RootCauseConfidence =
  | 'CONFIRMED_ROOT_CAUSE'
  | 'PROBABLE_ROOT_CAUSE'
  | 'UNVERIFIED_HYPOTHESIS'
  | 'CONTRIBUTING_FACTOR';

export interface CapturedFailureContext {
  conversationId: string;
  pipelineRunId?: string;
  failingStage: string;
  failingComponent: string;
  errorType: string;
  errorMessage: string;
  stackTrace: string;
  sourceFile?: string;
  sourceLine?: number;
  artifactId?: string;
  recentEvents: Array<{ eventType: string; stageName?: string | null; payload: string }>;
  priorAttempts: number;
}

export interface IncidentHypothesis {
  id: string;
  author: string;
  confidence: RootCauseConfidence;
  hypothesis: string;
  evidence: string;
  challengedBy?: string;
  challengeReason?: string;
  status: 'ACTIVE' | 'CHALLENGED' | 'CONFIRMED' | 'REJECTED';
}

export interface FixExecutionResult {
  applied: boolean;
  modifiedFiles: string[];
  fixSummary: string;
  error?: string;
}

export interface FixVerificationResult {
  passed: boolean;
  reproducedOriginalFailure: boolean;
  testsExecuted: boolean;
  summary: string;
}

export interface IncidentRecoveryResult {
  incidentId: string;
  roomId?: string;
  threadId?: string;
  decisionId?: string;
  severityLevel: IncidentSeverityLevel;
  status: 'RESOLVED' | 'ESCALATED' | 'RECORDED_ONLY';
  authorizedToResume: boolean;
  resumeStage: string;
  confirmedRootCause?: string;
  resolutionOwnership?: CriticalIssueOwnershipRecord;
  attemptsUsed: number;
  modifiedFiles: string[];
  rollbackRestored: boolean;
}

export type IncidentInferenceFn = (
  messages: Message[],
  options?: InferenceOptions
) => Promise<InferenceTurnResult>;

function emitIncidentEvent(
  conversationId: string,
  eventType: string,
  message: string,
  data: Record<string, any>
) {
  pipelineEvents.emit(`event:${conversationId}`, {
    type: eventType,
    agent: data.agent || 'Queen',
    message,
    data,
  });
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

export function extractLocationFromStack(stack?: string, message?: string): {
  sourceFile?: string;
  sourceLine?: number;
} {
  const combined = `${message || ''}\n${stack || ''}`;
  const match =
    combined.match(/(src\/[A-Za-z0-9_.\-\/]+\.(?:ts|tsx|js|jsx)):(\d+)/) ||
    combined.match(/\(([^():\s]+\.(?:ts|tsx|js|jsx)):(\d+):\d+\)/);
  if (!match) return {};
  return {
    sourceFile: match[1].includes(':') ? undefined : match[1],
    sourceLine: Number.isFinite(Number(match[2])) ? Number(match[2]) : undefined,
  };
}

/**
 * Section 2: Captures complete failure telemetry without discarding failed execution state.
 */
export async function captureFailureTelemetry(params: {
  conversationId: string;
  pipelineRunId?: string;
  failingStage: string;
  failingComponent?: string;
  error: unknown;
  artifactId?: string;
}): Promise<CapturedFailureContext> {
  const errObj = params.error instanceof Error ? params.error : new Error(String(params.error));
  const loc = extractLocationFromStack(errObj.stack, errObj.message);

  const [recentEvents, priorIncidents] = await Promise.all([
    prisma.pipelineEvent
      .findMany({
        where: { conversationId: params.conversationId },
        orderBy: { sequence: 'desc' },
        take: 10,
        select: { eventType: true, stageName: true, payload: true },
      })
      .catch(() => []),
    prisma.incidentRecord
      .count({
        where: {
          conversationId: params.conversationId,
          failingStage: params.failingStage,
        },
      })
      .catch(() => 0),
  ]);

  return {
    conversationId: params.conversationId,
    pipelineRunId: params.pipelineRunId,
    failingStage: params.failingStage,
    failingComponent: params.failingComponent || params.failingStage,
    errorType: errObj.name || 'Error',
    errorMessage: errObj.message || String(params.error),
    stackTrace: errObj.stack || '',
    sourceFile: loc.sourceFile,
    sourceLine: loc.sourceLine,
    artifactId: params.artifactId,
    recentEvents,
    priorAttempts: priorIncidents,
  };
}

/**
 * Section 9 & Section 3: Classifies incident severity and selects ONLY relevant agents.
 * Avoids forcing all 11 agents into trivial failures while escalating foundational ones.
 */
export function classifyIncidentSeverity(ctx: CapturedFailureContext): {
  severityLevel: IncidentSeverityLevel;
  assignedAgents: string[];
  reason: string;
} {
  const text = `${ctx.failingStage} ${ctx.failingComponent} ${ctx.errorMessage} ${ctx.sourceFile || ''}`.toLowerCase();

  // Level 3: Foundational contracts, architecture, schema, persistence, security, or repeated prior failures
  if (
    ctx.priorAttempts >= 2 ||
    ['Architect', 'System', 'Blueprinter'].includes(ctx.failingStage) ||
    /(?:architecture|blueprint|schema\.prisma|database|sqlite|postgresql|security|vulnerab|auth|bypass|contract error)/.test(
      text
    )
  ) {
    return {
      severityLevel: 'LEVEL_3_FOUNDATIONAL',
      assignedAgents: [
        'Debugger',
        'Architect',
        'System',
        'Blueprinter',
        'Coder',
        'Tester',
        'Security',
        'Reviewer',
      ],
      reason: 'Foundational contracts, persistence, security, or repeated failures implicated.',
    };
  }

  // Level 2: Cross-component / runtime initialization / TypeError undefined / API / import-export
  if (
    /(?:cannot read properties of undefined|is not a function|module not found|import|export|initialization|prisma|api|route\.ts|fetch failed|typeerror)/.test(
      text
    ) ||
    ctx.failingStage === 'Coder' ||
    ctx.failingStage === 'Tester'
  ) {
    const agents = ['Debugger', 'Coder', 'System', 'Tester', 'Reviewer'];
    if (/interface|module|contract|route/.test(text)) {
      agents.push('Architect');
    }
    if (/ui|tsx|css|layout|dom/.test(text)) {
      agents.push('Designer');
    }
    return {
      severityLevel: 'LEVEL_2_CROSS_COMPONENT',
      assignedAgents: Array.from(new Set(agents)),
      reason: 'Cross-component initialization, interface, or runtime failure detected.',
    };
  }

  // Level 1: Isolated local issue
  return {
    severityLevel: 'LEVEL_1_LOCAL',
    assignedAgents: ['Debugger', 'Coder', 'Tester'],
    reason: 'Isolated local execution or syntax failure.',
  };
}

function isDangerousProposedAction(text: string): boolean {
  return /(?:drop\s+table|rm\s+-rf|delete\s+database|skip\s+tests|bypass\s+gate|fake\s+success|ignore\s+error)/i.test(
    text
  );
}

/**
 * Sections 3–12: Autonomous Collaborative Incident Response & Recovery Engine.
 * - Preserves telemetry + rollback snapshots
 * - Conducts Queen-coordinated multi-agent root-cause analysis (distinguishing facts/causes from hypotheses)
 * - Prevents duplicate fix loops & unsafe operations
 * - Executes fix, reproduces & verifies via Tester/Reviewer, and authorizes checkpoint recovery only when verified
 */
export async function runCollaborativeIncidentRecovery(params: {
  failureContext: CapturedFailureContext;
  maxRecoveryAttempts?: number;
  inferenceTurnFn?: IncidentInferenceFn;
  applyFixFn?: (proposal: {
    targetFiles: string[];
    fixInstructions: string;
    confirmedRootCause: string;
  }) => Promise<FixExecutionResult>;
  verifyFixFn?: (modifiedFiles: string[]) => Promise<FixVerificationResult>;
  rollbackFn?: (snapshot: Record<string, string | null>) => Promise<void>;
}): Promise<IncidentRecoveryResult> {
  const {
    failureContext,
    maxRecoveryAttempts = 2,
    inferenceTurnFn,
    applyFixFn,
    verifyFixFn,
    rollbackFn,
  } = params;

  const classification = classifyIncidentSeverity(failureContext);
  const room = isMeetingRoomEnabled()
    ? await getOrCreateMeetingRoom({
        conversationId: failureContext.conversationId,
        pipelineRunId: failureContext.pipelineRunId || null,
        stageName: failureContext.failingStage,
      }).catch(() => null)
    : null;

  let threadId: string | undefined;
  if (room) {
    const thread = await createMeetingThread({
      roomId: room.id,
      topic: `incident-${failureContext.failingStage.toLowerCase()}-${Date.now()}`,
      title: `[INCIDENT | ${classification.severityLevel}] ${failureContext.failingStage}: ${failureContext.errorMessage.slice(0, 70)}`,
      category: 'testing',
      createdBy: 'Queen',
    }).catch(() => null);
    threadId = thread?.id;

    await joinMeetingRoom({ roomId: room.id, agentName: 'Queen', currentAssignment: 'Coordinating Incident Response' }).catch(() => {});
    for (const agent of classification.assignedAgents) {
      await joinMeetingRoom({
        roomId: room.id,
        agentName: agent,
        currentAssignment: `Investigating ${failureContext.failingStage} failure`,
      }).catch(() => {});
    }
  }

  let incident = await prisma.incidentRecord.create({
    data: {
      conversationId: failureContext.conversationId,
      pipelineRunId: failureContext.pipelineRunId || null,
      roomId: room?.id || null,
      threadId: threadId || null,
      severityLevel: classification.severityLevel,
      status: 'OPEN',
      failingStage: failureContext.failingStage,
      failingComponent: failureContext.failingComponent,
      errorType: failureContext.errorType,
      errorMessage: failureContext.errorMessage,
      stackTrace: failureContext.stackTrace.slice(0, 4000),
      sourceFile: failureContext.sourceFile || null,
      sourceLine: failureContext.sourceLine || null,
      artifactId: failureContext.artifactId || null,
      recentEventsJson: JSON.stringify(failureContext.recentEvents),
      recoveryAttempt: 0,
      maxRecoveryAttempts,
    },
  });

  emitIncidentEvent(
    failureContext.conversationId,
    'INCIDENT_CREATED',
    `🚨 [${classification.severityLevel}] Incident ${incident.id.slice(0, 8)} opened for ${failureContext.failingStage}: ${failureContext.errorMessage}`,
    {
      incidentId: incident.id,
      severityLevel: classification.severityLevel,
      assignedAgents: classification.assignedAgents,
      agent: 'Queen',
    }
  );

  if (room && threadId) {
    await postMeetingMessage({
      roomId: room.id,
      threadId,
      authorName: 'Queen',
      authorType: 'AGENT',
      messageType: 'CHALLENGE',
      content:
        `[INCIDENT DETECTED — ${classification.severityLevel}]\n` +
        `Stage: **${failureContext.failingStage}** | Error: \`${failureContext.errorType}: ${failureContext.errorMessage}\`\n` +
        `${failureContext.sourceFile ? `Location: \`${failureContext.sourceFile}:${failureContext.sourceLine || '?'}\`\n` : ''}` +
        `Assigning ${classification.assignedAgents.map((a) => `@${a}`).join(' ')} to investigate root cause collaboratively. Do NOT guess—inspect actual initialization, imports, and code paths.`,
      referencedFiles: failureContext.sourceFile ? [failureContext.sourceFile] : [],
      mentions: classification.assignedAgents,
      isImportant: true,
    }).catch(() => {});
  }

  if (classification.severityLevel === 'LEVEL_3_FOUNDATIONAL') {
    await reopenDeliberationOnFinding({
      conversationId: failureContext.conversationId,
      findingSource: failureContext.failingStage,
      reason: failureContext.errorMessage,
      affectedFiles: failureContext.sourceFile ? [failureContext.sourceFile] : [],
    }).catch(() => {});
  }

  // Respect offline / mock isolation when no explicit inferenceTurnFn was injected
  if (process.env.MOCK_INFERENCE === 'true' && !inferenceTurnFn) {
    return {
      incidentId: incident.id,
      roomId: room?.id,
      threadId,
      severityLevel: classification.severityLevel,
      status: 'RECORDED_ONLY',
      authorizedToResume: false,
      resumeStage: failureContext.failingStage,
      attemptsUsed: 0,
      modifiedFiles: [],
      rollbackRestored: false,
    };
  }

  const turnFn = inferenceTurnFn || runInferenceTurn;
  const effectiveSignal = getPipelineAbortSignal(failureContext.conversationId);
  const hypotheses: IncidentHypothesis[] = [];
  const seenFixFingerprints = new Set<string>();
  const allModifiedFiles = new Set<string>();
  let rollbackRestored = false;
  let lastDecisionId: string | undefined;

  // Inspect referenced source file excerpt from VFS if present
  let sourceExcerpt = '';
  if (failureContext.sourceFile) {
    const content = await readVirtualFile(failureContext.conversationId, failureContext.sourceFile).catch(() => null);
    if (content) {
      sourceExcerpt = `--- ${failureContext.sourceFile} ---\n${content.slice(0, 3000)}`;
    }
  }

  for (let attempt = 1; attempt <= maxRecoveryAttempts; attempt++) {
    await prisma.incidentRecord.update({
      where: { id: incident.id },
      data: { status: 'INVESTIGATING', recoveryAttempt: attempt },
    });

    // 1. Collaborative Multi-Agent Root-Cause Investigation
    const investigatorFindings: string[] = [];
    for (const agent of classification.assignedAgents) {
      if (!isRegisteredAgent(agent)) continue;
      // Tester & Reviewer examine post-fix in step 4; Debugger, Coder, System, Architect, Security investigate pre-fix
      if (attempt === 1 && (agent === 'Tester' || agent === 'Reviewer')) continue;

      const meta = getRegisteredAgentMetadata(agent)!;
      const sysMsg = [
        `You are ${agent} (${meta.role}) investigating Incident ${incident.id.slice(0, 8)} (${classification.severityLevel}).`,
        `Specialization: ${meta.specialization}.`,
        `Analyze the exact error, stack trace, source code, and prior hypotheses. Distinguish CONFIRMED_ROOT_CAUSE, PROBABLE_ROOT_CAUSE, UNVERIFIED_HYPOTHESIS, and CONTRIBUTING_FACTOR.`,
        hypotheses.length > 0
          ? `DEDUPLICATION RULE: Prior hypotheses already exist (${hypotheses.map((h) => h.id).join(', ')}). If you agree with an existing root cause and have ZERO new technical evidence or correction detail, set "noNewEvidence": true and "concursWithId": "<id>" instead of repeating the same text.`
          : '',
        `Challenge any unsupported prior hypothesis. Never invent evidence or propose unsafe shortcuts.`,
        `Respond STRICTLY in JSON: { "noNewEvidence": boolean, "concursWithId": string|null, "confidence": "CONFIRMED_ROOT_CAUSE"|"PROBABLE_ROOT_CAUSE"|"UNVERIFIED_HYPOTHESIS"|"CONTRIBUTING_FACTOR", "hypothesis": string, "evidence": string, "challengedPriorId": string|null, "challengeReason": string|null, "proposedFix": string, "targetFiles": string[] }`,
        SECURITY_BOUNDARY_NOTICE,
      ]
        .filter(Boolean)
        .join('\n\n');

      const usrMsg = [
        `Failing Stage: ${failureContext.failingStage}`,
        `Error: ${failureContext.errorType}: ${failureContext.errorMessage}`,
        `Stack Trace:\n${failureContext.stackTrace.slice(0, 1200) || '(none)'}`,
        sourceExcerpt,
        hypotheses.length > 0
          ? `Prior Hypotheses:\n${hypotheses
              .map((h) => `- [${h.id} | ${h.confidence} | ${h.author}]: ${h.hypothesis} (Evidence: ${h.evidence})`)
              .join('\n')}`
          : '',
        attempt > 1 ? `Recovery Attempt ${attempt}/${maxRecoveryAttempts}: previous attempt did NOT verify cleanly.` : '',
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
            conversationId: failureContext.conversationId,
            signal: effectiveSignal,
            temperature: 0.2,
            maxTokens: 450,
          }
        );
      } catch {
        continue;
      }

      const parsed = extractJsonObject(res.content);
      const hypText = sanitizePublicDiscussionContent(parsed?.hypothesis || res.content);
      if (!hypText) continue;

      const isDupOfPrior =
        !parsed?.challengedPriorId &&
        (Boolean(parsed?.noNewEvidence) ||
          /^NO_NEW_FINDING$/i.test(hypText.trim()) ||
          isSemanticallyDuplicateMessage(
            hypText,
            hypotheses.map((h) => h.hypothesis),
            0.7
          ));

      if (isDupOfPrior && hypotheses.length > 0) {
        const concurredTarget =
          (parsed?.concursWithId && hypotheses.find((h) => h.id === parsed.concursWithId)) ||
          hypotheses[0];
        investigatorFindings.push(
          `[CONCURS | ${agent} -> ${concurredTarget.id}] ${agent} concurred without redundant repetition.`
        );
        continue;
      }

      const hypId = `H${hypotheses.length + 1}`;
      const confidence: RootCauseConfidence =
        parsed?.confidence === 'CONFIRMED_ROOT_CAUSE' ||
        parsed?.confidence === 'PROBABLE_ROOT_CAUSE' ||
        parsed?.confidence === 'CONTRIBUTING_FACTOR'
          ? parsed.confidence
          : 'UNVERIFIED_HYPOTHESIS';

      const hypObj: IncidentHypothesis = {
        id: hypId,
        author: agent,
        confidence,
        hypothesis: hypText,
        evidence: String(parsed?.evidence || 'Inspected telemetry & call path'),
        status: 'ACTIVE',
      };
      hypotheses.push(hypObj);

      if (typeof parsed?.challengedPriorId === 'string') {
        const target = hypotheses.find((h) => h.id === parsed.challengedPriorId);
        if (target) {
          target.status = 'CHALLENGED';
          target.challengedBy = agent;
          target.challengeReason = String(parsed?.challengeReason || 'Contradicted by technical evidence');
        }
      }

      investigatorFindings.push(
        `[${hypId} | ${agent} | ${confidence}] ${hypText} | Proposed Fix: ${parsed?.proposedFix || 'See hypothesis'} | Files: ${(parsed?.targetFiles || []).join(', ')}`
      );

      if (room && threadId) {
        await postMeetingMessage({
          roomId: room.id,
          threadId,
          authorName: agent,
          authorType: 'AGENT',
          messageType: parsed?.challengedPriorId ? 'CHALLENGE' : 'DISCUSSION',
          content: `[${confidence}] ${hypText}\nEvidence: ${hypObj.evidence}${
            parsed?.proposedFix ? `\nProposed Fix: ${parsed.proposedFix}` : ''
          }`,
          referencedFiles: Array.isArray(parsed?.targetFiles) ? parsed.targetFiles : [],
          isImportant: confidence === 'CONFIRMED_ROOT_CAUSE',
        }).catch(() => {});
      }
    }

    // 2. Queen Evaluates Root Cause & Approves Safe Corrective Plan
    let confirmedCause = hypotheses.find((h) => h.confidence === 'CONFIRMED_ROOT_CAUSE')?.hypothesis || '';
    let fixPlan = '';
    let resolutionOwner = isRegisteredAgent(failureContext.failingStage) ? failureContext.failingStage : 'Coder';
    let targetFiles: string[] = failureContext.sourceFile ? [failureContext.sourceFile] : [];
    let queenEscalatedUnsafe = false;

    try {
      const qRes = await turnFn(
        [
          {
            role: 'system',
            content:
              `You are Queen coordinating Incident ${incident.id.slice(0, 8)}. Review all agent hypotheses, challenges, and evidence. Assign ONE resolutionOwner agent, define the exact root cause and verified corrective action. If unsafe or unresolvable, set "escalateUnsafe": true.\n` +
              `Respond STRICTLY in JSON: { "escalateUnsafe": boolean, "confirmedRootCause": string, "resolutionOwner": string, "approvedFix": string, "targetFiles": string[], "rationale": string }`,
          },
          {
            role: 'user',
            content: `Error: ${failureContext.errorMessage}\nFindings:\n${investigatorFindings.join('\n')}`,
          },
        ],
        {
          agentName: 'Queen',
          mode: 'COLLABORATION',
          conversationId: failureContext.conversationId,
          signal: effectiveSignal,
          temperature: 0.15,
          maxTokens: 450,
        }
      );
      const qJson = extractJsonObject(qRes.content);
      if (qJson) {
        queenEscalatedUnsafe = Boolean(qJson.escalateUnsafe);
        confirmedCause = String(qJson.confirmedRootCause || confirmedCause || 'Requires investigation');
        if (typeof qJson.resolutionOwner === 'string' && isRegisteredAgent(qJson.resolutionOwner.trim())) {
          resolutionOwner = qJson.resolutionOwner.trim();
        }
        fixPlan = String(qJson.approvedFix || '');
        if (Array.isArray(qJson.targetFiles) && qJson.targetFiles.length > 0) {
          targetFiles = qJson.targetFiles.map(String);
        }
      }
    } catch {
      // Fallback safely
    }

    const fixFingerprint = crypto
      .createHash('sha256')
      .update(`${targetFiles.sort().join(',')}::${fixPlan.toLowerCase().trim()}`)
      .digest('hex');

    // Section 10 Loop & Safety Guards: block dangerous operations or repeated identical fixes
    if (
      queenEscalatedUnsafe ||
      !fixPlan.trim() ||
      isDangerousProposedAction(fixPlan) ||
      seenFixFingerprints.has(fixFingerprint)
    ) {
      const escReason = seenFixFingerprints.has(fixFingerprint)
        ? 'Escalated: Repeated identical fix detected.'
        : 'Escalated: Unsafe or unverified corrective action blocked.';
      await prisma.incidentRecord.update({
        where: { id: incident.id },
        data: {
          severityLevel: 'LEVEL_4_UNRESOLVED_UNSAFE',
          status: 'ESCALATED',
          hypothesesJson: JSON.stringify(hypotheses),
          confirmedRootCause: confirmedCause || null,
          verificationSummary: escReason,
        },
      });
      if (room && threadId) {
        await postMeetingMessage({
          roomId: room.id,
          threadId,
          authorName: 'Queen',
          authorType: 'AGENT',
          messageType: 'CHALLENGE',
          content: `[LEVEL 4 — ESCALATED TO HUMAN] Halting automatic recovery to preserve workspace safety. Incident: ${incident.id.slice(0, 8)} | Owner: @${resolutionOwner} | Confirmed cause: ${confirmedCause || 'Unresolved'}. Manual review requested.`,
          isImportant: true,
        }).catch(() => {});
      }
      return {
        incidentId: incident.id,
        roomId: room?.id,
        threadId,
        severityLevel: 'LEVEL_4_UNRESOLVED_UNSAFE',
        status: 'ESCALATED',
        authorizedToResume: false,
        resumeStage: failureContext.failingStage,
        confirmedRootCause: confirmedCause,
        resolutionOwnership: {
          incidentId: incident.id,
          rootCause: confirmedCause || 'Unresolved',
          participatingAgents: classification.assignedAgents,
          resolutionOwner,
          decision: lastDecisionId || 'NONE',
          correctiveAction: fixPlan || 'HALTED_BEFORE_FIX',
          verificationEvidence: escReason,
        },
        attemptsUsed: attempt,
        modifiedFiles: Array.from(allModifiedFiles),
        rollbackRestored,
      };
    }

    seenFixFingerprints.add(fixFingerprint);

    // Record Corrective Decision Record as PROPOSED (Priority 4: NEVER mark ACCEPTED before fix & tests verify!)
    if (room && threadId) {
      const dec = await proposeDecisionRecord({
        roomId: room.id,
        threadId,
        title: `Incident Recovery: ${failureContext.failingStage} [${incident.id.slice(0, 8)}]`,
        context: `Error: ${failureContext.errorMessage} | Resolution Owner: ${resolutionOwner}`,
        problem: confirmedCause,
        participatingAgents: classification.assignedAgents,
        decision: fixPlan,
        supportingEvidence: `Pending execution & test verification by ${resolutionOwner}.`,
        associatedFiles: targetFiles,
        status: 'PROPOSED',
        proposedBy: 'Queen',
      }).catch(() => null);
      if (dec) {
        lastDecisionId = dec.id;
      }
    }

    // 3. Create Rollback Snapshot BEFORE Modifying Code (Section 7)
    const rollbackSnapshot: Record<string, string | null> = {};
    for (const tf of targetFiles) {
      rollbackSnapshot[tf] = await readVirtualFile(failureContext.conversationId, tf).catch(() => null);
    }

    await prisma.incidentRecord.update({
      where: { id: incident.id },
      data: {
        status: 'IMPLEMENTING',
        rollbackSnapshotJson: JSON.stringify(rollbackSnapshot),
        hypothesesJson: JSON.stringify(hypotheses),
        confirmedRootCause: confirmedCause,
        proposedFix: fixPlan,
      },
    });

    const fixExec: FixExecutionResult = applyFixFn
      ? await applyFixFn({
          targetFiles,
          fixInstructions: fixPlan,
          confirmedRootCause: confirmedCause,
        })
      : { applied: false, modifiedFiles: [], fixSummary: 'No applyFixFn bound' };

    for (const mf of fixExec.modifiedFiles) {
      allModifiedFiles.add(mf);
    }

    if (room && threadId) {
      await postMeetingMessage({
        roomId: room.id,
        threadId,
        authorName: 'Coder',
        authorType: 'AGENT',
        messageType: 'STATUS_UPDATE',
        content: fixExec.applied
          ? `[FIX IMPLEMENTED] Applied minimal correction to \`${fixExec.modifiedFiles.join('`, `')}\`: ${fixExec.fixSummary}`
          : `[FIX NOT APPLIED] ${fixExec.error || fixExec.fixSummary}`,
        referencedFiles: fixExec.modifiedFiles,
      }).catch(() => {});
    }

    // 4. Verification & Independent Review (Priority 4: Fix must be applied AND tests must actually execute!)
    await prisma.incidentRecord.update({
      where: { id: incident.id },
      data: { status: 'VERIFYING' },
    });

    const verification: FixVerificationResult = !fixExec.applied
      ? {
          passed: false,
          reproducedOriginalFailure: false,
          testsExecuted: false,
          summary: `Verification skipped/failed because fix was not applied: ${fixExec.error || fixExec.fixSummary}`,
        }
      : verifyFixFn
      ? await verifyFixFn(fixExec.modifiedFiles)
      : {
          passed: false,
          reproducedOriginalFailure: false,
          testsExecuted: false,
          summary: 'No verification runner executed; refusing to fabricate pass.',
        };

    // Priority 4: Tests not executed must remain UNVERIFIED
    const testsExecutedAndPassed = Boolean(fixExec.applied && verification.passed && verification.testsExecuted);

    // Independent Reviewer sign-off ONLY when fix was applied & tests executed and passed
    let reviewerApproved = testsExecutedAndPassed;
    if (testsExecutedAndPassed) {
      try {
        const revRes = await turnFn(
          [
            {
              role: 'system',
              content:
                `You are Reviewer independently examining a corrective fix & verification evidence.\n` +
                `Respond STRICTLY in JSON: { "approved": boolean, "notes": string }`,
            },
            {
              role: 'user',
              content: `Root cause: ${confirmedCause}\nFix: ${fixExec.fixSummary}\nVerification: ${verification.summary}`,
            },
          ],
          {
            agentName: 'Reviewer',
            mode: 'COLLABORATION',
            conversationId: failureContext.conversationId,
            signal: effectiveSignal,
            temperature: 0.1,
            maxTokens: 220,
          }
        );
        const revJson = extractJsonObject(revRes.content);
        if (revJson && typeof revJson.approved === 'boolean') {
          reviewerApproved = revJson.approved;
        }
      } catch {
        // Preserve deterministic test verification result
      }
    }

    const fixVerified = Boolean(testsExecutedAndPassed && reviewerApproved);

    if (room && threadId) {
      await postMeetingMessage({
        roomId: room.id,
        threadId,
        authorName: 'Tester',
        authorType: 'AGENT',
        messageType: 'STATUS_UPDATE',
        content: fixVerified
          ? `[FIX VERIFIED] Reproduced scenario & ran verification: ${verification.summary}`
          : `[VERIFICATION FAILED — UNVERIFIED] applied=${fixExec.applied}, testsExecuted=${verification.testsExecuted}: ${verification.summary}`,
        referencedFiles: fixExec.modifiedFiles,
        isImportant: true,
      }).catch(() => {});
    }

    const ownershipRecord: CriticalIssueOwnershipRecord = {
      incidentId: incident.id,
      rootCause: confirmedCause,
      participatingAgents: classification.assignedAgents,
      resolutionOwner,
      decision: lastDecisionId ? `${lastDecisionId}: ${fixPlan}` : fixPlan,
      correctiveAction: fixExec.applied ? fixExec.fixSummary : `FAILED_TO_APPLY: ${fixExec.fixSummary}`,
      verificationEvidence: verification.summary,
    };

    if (fixVerified) {
      if (lastDecisionId) {
        await updateDecisionStatus({
          decisionId: lastDecisionId,
          status: 'ACCEPTED',
          actor: 'Queen',
          supportingEvidence: `Owner: ${resolutionOwner} | Verified after execution: ${verification.summary}`,
        }).catch(() => {});
      }

      await prisma.incidentRecord.update({
        where: { id: incident.id },
        data: {
          status: 'RESOLVED',
          verificationSummary: verification.summary,
          resolvedAt: new Date(),
        },
      });

      if (room && threadId) {
        await postMeetingMessage({
          roomId: room.id,
          threadId,
          authorName: 'Queen',
          authorType: 'AGENT',
          messageType: 'STATUS_UPDATE',
          content: `[RECOVERY AUTHORIZED] Incident ${incident.id.slice(0, 8)} resolved by owner **${resolutionOwner}** and verified via executed checks. Resuming stage **${failureContext.failingStage}**.`,
          isImportant: true,
        }).catch(() => {});
      }

      emitIncidentEvent(
        failureContext.conversationId,
        'INCIDENT_RESOLVED',
        `✅ Incident ${incident.id.slice(0, 8)} resolved and verified; resuming at ${failureContext.failingStage}.`,
        { incidentId: incident.id, resumeStage: failureContext.failingStage, agent: 'Queen' }
      );

      return {
        incidentId: incident.id,
        roomId: room?.id,
        threadId,
        decisionId: lastDecisionId,
        severityLevel: classification.severityLevel,
        status: 'RESOLVED',
        authorizedToResume: true,
        resumeStage: failureContext.failingStage,
        confirmedRootCause: confirmedCause,
        resolutionOwnership: ownershipRecord,
        attemptsUsed: attempt,
        modifiedFiles: Array.from(allModifiedFiles),
        rollbackRestored: false,
      };
    }

    // Priority 4: Mark proposed decision REJECTED if verification or fix application failed!
    if (lastDecisionId) {
      await updateDecisionStatus({
        decisionId: lastDecisionId,
        status: 'REJECTED',
        actor: 'Queen',
        supportingEvidence: `Verification failed (applied=${fixExec.applied}, testsExecuted=${verification.testsExecuted}): ${verification.summary}`,
      }).catch(() => {});
    }

    // Verification failed: rollback unsafe changes if rollbackFn provided before next attempt or escalation
    if (rollbackFn && fixExec.applied) {
      await rollbackFn(rollbackSnapshot).catch(() => {});
      rollbackRestored = true;
    }
  }

  // Budget exhausted -> Escalate to Level 4 (Unresolved / Requires Human Intervention)
  await prisma.incidentRecord.update({
    where: { id: incident.id },
    data: {
      severityLevel: 'LEVEL_4_UNRESOLVED_UNSAFE',
      status: 'ESCALATED',
      verificationSummary: `Recovery budget (${maxRecoveryAttempts} attempts) exhausted without passing verification.`,
    },
  });

  emitIncidentEvent(
    failureContext.conversationId,
    'INCIDENT_ESCALATED',
    `⚠️ Incident ${incident.id.slice(0, 8)} escalated to LEVEL_4_UNRESOLVED_UNSAFE after ${maxRecoveryAttempts} failed recovery attempt(s).`,
    { incidentId: incident.id, agent: 'Queen' }
  );

  return {
    incidentId: incident.id,
    roomId: room?.id,
    threadId,
    decisionId: lastDecisionId,
    severityLevel: 'LEVEL_4_UNRESOLVED_UNSAFE',
    status: 'ESCALATED',
    authorizedToResume: false,
    resumeStage: failureContext.failingStage,
    confirmedRootCause: hypotheses.find((h) => h.confidence === 'CONFIRMED_ROOT_CAUSE')?.hypothesis,
    resolutionOwnership: {
      incidentId: incident.id,
      rootCause: hypotheses.find((h) => h.confidence === 'CONFIRMED_ROOT_CAUSE')?.hypothesis || 'Unresolved',
      participatingAgents: classification.assignedAgents,
      resolutionOwner: isRegisteredAgent(failureContext.failingStage) ? failureContext.failingStage : 'Coder',
      decision: lastDecisionId || 'ESCALATED',
      correctiveAction: 'Recovery attempts did not produce verified fix',
      verificationEvidence: `Recovery budget (${maxRecoveryAttempts} attempts) exhausted without applied fix and executed passing tests.`,
    },
    attemptsUsed: maxRecoveryAttempts,
    modifiedFiles: Array.from(allModifiedFiles),
    rollbackRestored,
  };
}
