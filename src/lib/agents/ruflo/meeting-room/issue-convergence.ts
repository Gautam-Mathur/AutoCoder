import { prisma } from '../../../db';
import { isRegisteredAgent } from './directory';
import {
  computeTextSimilarity,
  postMeetingMessage,
  proposeDecisionRecord,
} from './room-service';
import type { ConfidenceLevel, EvidenceStatus } from './types';
import {
  safeJsonParse,
  selectOrganicSpecialists,
  validateSolutionFirstContribution,
} from './solution-mandates';

/**
 * Sections 2 & 3: Submits a structured technical contribution and consolidates under existing ISSUE-xxx
 * if semantically matching (preventing duplicate issues in Test 4).
 */
export async function submitStructuredContribution(params: {
  conversationId: string;
  pipelineRunId?: string;
  roomId?: string;
  authorName: string;
  title?: string;
  problem: string;
  evidence: string;
  impact: string;
  proposedSolution: string;
  implementationDetails?: string;
  alternatives?: string[];
  tradeOffs?: string;
  dependencies?: string[];
  acceptanceCriteria: string;
  queenInputRequired?: string;
  assumptions?: string[];
  isProvisional?: boolean;
  strictDetailCheck?: boolean;
  confidence?: ConfidenceLevel;
  evidenceStatus?: EvidenceStatus;
  existingIssueCode?: string;
  responsibleOwner?: string;
  relatedReqIds?: string[];
}) {
  const {
    conversationId,
    pipelineRunId,
    roomId,
    authorName,
    title,
    problem,
    evidence,
    impact,
    proposedSolution,
    implementationDetails,
    alternatives = [],
    tradeOffs,
    dependencies = [],
    acceptanceCriteria,
    queenInputRequired,
    assumptions = [],
    isProvisional = false,
    strictDetailCheck = false,
    confidence = 'MEDIUM',
    evidenceStatus = 'INFERRED',
    existingIssueCode,
    responsibleOwner,
    relatedReqIds = [],
  } = params;

  const qualityCheck = validateSolutionFirstContribution({
    authorName,
    problem,
    evidence,
    impact,
    proposedSolution,
    implementationDetails,
    alternatives,
    tradeOffs,
    dependencies,
    acceptanceCriteria,
    queenInputRequired,
    assumptions,
    isProvisional,
    strictDetailCheck,
  });
  if (!qualityCheck.valid) {
    throw new Error(`Solution-First Contribution Rejected: ${qualityCheck.violations.join('; ')}`);
  }

  const existingIssues = await prisma.collaborationIssue.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'asc' },
  });

  // Match explicitly by issueCode OR semantically by normalized problem description (Priority 1 / Test 4)
  const matched =
    (existingIssueCode ? existingIssues.find((i) => i.issueCode === existingIssueCode) : undefined) ||
    existingIssues.find(
      (i) =>
        i.status !== 'REJECTED' &&
        (computeTextSimilarity(problem, i.problem) >= 0.55 ||
          (title && computeTextSimilarity(title, i.title) >= 0.72))
    );

  const contributionEntry = {
    author: authorName,
    type: matched ? 'CONTRIBUTION' : 'PROPOSAL',
    problem,
    evidence,
    proposedSolution,
    alternatives,
    confidence,
    evidenceStatus,
    createdAt: new Date().toISOString(),
  };

  if (matched) {
    const participants = Array.from(
      new Set([...safeJsonParse<string[]>(matched.participatingAgentsJson, []), authorName])
    );
    const contribs = safeJsonParse<any[]>(matched.contributionsJson, []);

    // Section 3.3: Check if contribution adds new value vs pure repetition / simple agreement
    const addsNewEvidence =
      evidence.trim().length > 0 &&
      !contribs.some((c) => computeTextSimilarity(evidence, c.evidence || '') >= 0.72);
    const addsNewSolution =
      proposedSolution.trim().length > 0 &&
      !contribs.some((c) => computeTextSimilarity(proposedSolution, c.proposedSolution || '') >= 0.72);
    const addsNewAlternative = alternatives.some(
      (alt) => !safeJsonParse<string[]>(matched.alternativesJson, []).includes(alt)
    );
    const addsNewDep = dependencies.some(
      (dep) => !safeJsonParse<string[]>(matched.dependenciesJson, []).includes(dep)
    );
    const isMeaningfulAddition =
      addsNewEvidence || addsNewSolution || addsNewAlternative || addsNewDep;

    if (!isMeaningfulAddition) {
      const acks = safeJsonParse<Array<{ author: string; acknowledgedAt: string }>>(
        (matched as any).acknowledgementsJson,
        []
      );
      if (!acks.some((a) => a.author === authorName)) {
        acks.push({ author: authorName, acknowledgedAt: new Date().toISOString() });
      }
      const updated = await prisma.collaborationIssue.update({
        where: { id: matched.id },
        data: {
          participatingAgentsJson: JSON.stringify(participants),
          acknowledgementsJson: JSON.stringify(acks),
          suppressedRepeats: ((matched as any).suppressedRepeats || 0) + 1,
        },
      });
      return {
        issue: updated,
        consolidated: true,
        duplicateSuppressed: true,
        specialistsSuggested: participants,
      };
    }

    contribs.push(contributionEntry);
    const mergedAlts = Array.from(
      new Set([...safeJsonParse<string[]>(matched.alternativesJson, []), ...alternatives])
    );
    const mergedDeps = Array.from(
      new Set([...safeJsonParse<string[]>(matched.dependenciesJson, []), ...dependencies])
    );
    const mergedReqs = Array.from(
      new Set([...safeJsonParse<string[]>(matched.relatedReqIdsJson, []), ...relatedReqIds])
    );

    const updated = await prisma.collaborationIssue.update({
      where: { id: matched.id },
      data: {
        status: matched.status === 'OPEN' ? 'DISCUSSING' : matched.status,
        participatingAgentsJson: JSON.stringify(participants),
        contributionsJson: JSON.stringify(contribs),
        alternativesJson: JSON.stringify(mergedAlts),
        dependenciesJson: JSON.stringify(mergedDeps),
        relatedReqIdsJson: JSON.stringify(mergedReqs),
      },
    });

    if (roomId && isRegisteredAgent(authorName)) {
      await postMeetingMessage({
        roomId,
        authorName,
        authorType: 'AGENT',
        messageType: 'DISCUSSION',
        content: `[${matched.issueCode}] Added evidence (${evidenceStatus}): ${evidence} | Proposed: ${proposedSolution}`,
      }).catch(() => {});
    }

    return {
      issue: updated,
      consolidated: true,
      duplicateSuppressed: false,
      specialistsSuggested: participants,
    };
  }

  const nextCode = `ISSUE-${String(existingIssues.length + 1).padStart(3, '0')}`;
  const specialists = selectOrganicSpecialists({
    problem: `${title || ''} ${problem}`,
    primaryOwner: responsibleOwner || authorName,
  });

  const created = await prisma.collaborationIssue.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      roomId: roomId || null,
      issueCode: nextCode,
      title: (title || problem).slice(0, 120),
      problem,
      evidence,
      impact,
      proposedSolution,
      alternativesJson: JSON.stringify(alternatives),
      dependenciesJson: JSON.stringify(dependencies),
      acceptanceCriteria,
      confidence,
      evidenceStatus,
      status: 'OPEN',
      originatingAgent: authorName,
      responsibleOwner: responsibleOwner || null,
      participatingAgentsJson: JSON.stringify([authorName]),
      contributionsJson: JSON.stringify([contributionEntry]),
      relatedReqIdsJson: JSON.stringify(relatedReqIds),
    },
  });

  if (roomId && isRegisteredAgent(authorName)) {
    await postMeetingMessage({
      roomId,
      authorName,
      authorType: 'AGENT',
      messageType: 'CHALLENGE',
      content:
        `**ISSUE ID:** ${nextCode}\n` +
        `**PROBLEM:** ${problem}\n` +
        `**EVIDENCE:** ${evidence} (${evidenceStatus} | Confidence: ${confidence})\n` +
        `**IMPACT:** ${impact}\n` +
        `**PROPOSED SOLUTION:** ${proposedSolution}\n` +
        `**ACCEPTANCE CRITERIA:** ${acceptanceCriteria}`,
      isImportant: true,
    }).catch(() => {});
  }

  return { issue: created, consolidated: false, specialistsSuggested: specialists };
}

/**
 * Sections 3 & 6: Challenges an issue proposal ONLY with technical reasoning, evidence, and
 * a corrective recommendation/alternative (non-Reviewer), preventing duplicate challenges and
 * blocking reopens on resolved issues without valid new evidence.
 */
export async function challengeIssueProposal(params: {
  conversationId: string;
  issueCode: string;
  challengerAgent: string;
  reason: string;
  evidence: string;
  alternativeProposal?: string;
  evidenceStatus?: EvidenceStatus;
  hasNewEvidence?: boolean;
}) {
  const {
    conversationId,
    issueCode,
    challengerAgent,
    reason,
    evidence,
    alternativeProposal,
    evidenceStatus = 'INFERRED',
    hasNewEvidence = false,
  } = params;

  if (!reason.trim() || !evidence.trim()) {
    throw new Error('Challenge must include non-empty technical reasoning and supporting evidence.');
  }

  // Section 3: Specialist challenges (except Reviewer auditing compliance) must recommend an alternative or correction
  if (challengerAgent !== 'Reviewer' && (!alternativeProposal || !alternativeProposal.trim())) {
    throw new Error(
      `Challenge Rejected: Specialist "${challengerAgent}" must propose a concrete corrective alternative when challenging ${issueCode}.`
    );
  }

  if (alternativeProposal) {
    const check = validateSolutionFirstContribution({
      authorName: challengerAgent,
      problem: reason,
      evidence,
      proposedSolution: alternativeProposal,
      acceptanceCriteria: 'Verified challenge alternative',
    });
    if (!check.valid) {
      throw new Error(`Challenge Solution Rejected: ${check.violations.join('; ')}`);
    }
  }

  const issue = await prisma.collaborationIssue.findUnique({
    where: { conversationId_issueCode: { conversationId, issueCode } },
  });
  if (!issue) throw new Error(`CollaborationIssue ${issueCode} not found.`);

  const contribs = safeJsonParse<any[]>(issue.contributionsJson, []);

  // Section 6: Cannot reopen ACCEPTED/REJECTED/DEFERRED issue without new evidence
  if (['ACCEPTED', 'REJECTED', 'DEFERRED'].includes(issue.status) && !hasNewEvidence) {
    throw new Error(
      `Convergence Guard: Issue ${issueCode} is already ${issue.status}; cannot reopen without verified new evidence.`
    );
  }

  // Section 3: Prevent repeating an identical challenge without new evidence or a materially different recommendation
  const priorChallenges = contribs.filter((c) => c.type === 'CHALLENGE');
  const isDuplicateChallenge = priorChallenges.some(
    (c) =>
      computeTextSimilarity(reason, c.problem || '') >= 0.72 &&
      (!alternativeProposal || computeTextSimilarity(alternativeProposal, c.proposedSolution || '') >= 0.72) &&
      !hasNewEvidence
  );
  if (isDuplicateChallenge) {
    throw new Error(
      `Duplicate Challenge Blocked: "${reason.slice(0, 80)}" repeats an existing challenge on ${issueCode} without new evidence or a different alternative.`
    );
  }

  const participants = Array.from(
    new Set([...safeJsonParse<string[]>(issue.participatingAgentsJson, []), challengerAgent])
  );
  const alts = safeJsonParse<string[]>(issue.alternativesJson, []);
  if (alternativeProposal) alts.push(alternativeProposal);

  contribs.push({
    author: challengerAgent,
    type: 'CHALLENGE',
    problem: reason,
    evidence,
    proposedSolution: alternativeProposal || 'Compliance clarification required from Queen',
    evidenceStatus,
    createdAt: new Date().toISOString(),
  });

  return prisma.collaborationIssue.update({
    where: { id: issue.id },
    data: {
      status: 'CHALLENGED',
      participatingAgentsJson: JSON.stringify(participants),
      contributionsJson: JSON.stringify(contribs),
      alternativesJson: JSON.stringify(Array.from(new Set(alts))),
    },
  });
}

/**
 * Section 6: Transitions a challenged issue to REVISED with an updated concrete solution.
 */
export async function reviseIssueProposal(params: {
  conversationId: string;
  issueCode: string;
  authorName: string;
  revisedSolution: string;
  implementationDetails: string;
  evidence?: string;
  acceptanceCriteria?: string;
}) {
  const {
    conversationId,
    issueCode,
    authorName,
    revisedSolution,
    implementationDetails,
    evidence = 'Updated technical design addressing prior challenge',
    acceptanceCriteria,
  } = params;

  const issue = await prisma.collaborationIssue.findUnique({
    where: { conversationId_issueCode: { conversationId, issueCode } },
  });
  if (!issue) throw new Error(`CollaborationIssue ${issueCode} not found.`);

  const solCheck = validateSolutionFirstContribution({
    authorName,
    problem: issue.problem,
    evidence,
    proposedSolution: revisedSolution,
    implementationDetails,
    acceptanceCriteria: acceptanceCriteria || issue.acceptanceCriteria,
    strictDetailCheck: true,
  });
  if (!solCheck.valid) {
    throw new Error(`Revised Solution Rejected: ${solCheck.violations.join('; ')}`);
  }

  const contribs = safeJsonParse<any[]>(issue.contributionsJson, []);
  const participants = Array.from(
    new Set([...safeJsonParse<string[]>(issue.participatingAgentsJson, []), authorName])
  );
  contribs.push({
    author: authorName,
    type: 'REVISION',
    problem: issue.problem,
    evidence,
    proposedSolution: `${revisedSolution} | Implementation: ${implementationDetails}`,
    evidenceStatus: 'VERIFIED',
    createdAt: new Date().toISOString(),
  });

  return prisma.collaborationIssue.update({
    where: { id: issue.id },
    data: {
      status: 'REVISED',
      proposedSolution: revisedSolution,
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      participatingAgentsJson: JSON.stringify(participants),
      contributionsJson: JSON.stringify(contribs),
    },
  });
}

/**
 * Section 3.1: Queen resolves a CollaborationIssue cleanly (rejecting empty acceptance or non-Queen closure).
 */
export async function resolveIssueByQueen(params: {
  conversationId: string;
  issueCode: string;
  actingAgent: string;
  targetStatus: 'ACCEPTED' | 'REJECTED' | 'DEFERRED' | 'BLOCKED' | 'REVISED';
  decisionSummary: string;
  decisionRationale: string;
  responsibleOwner: string;
  acceptanceCriteria?: string;
  formalRevision?: boolean;
  newEvidence?: string;
}) {
  const {
    conversationId,
    issueCode,
    actingAgent,
    targetStatus,
    decisionSummary,
    decisionRationale,
    responsibleOwner,
    acceptanceCriteria,
    formalRevision = false,
    newEvidence,
  } = params;

  if (actingAgent !== 'Queen') {
    throw new Error(
      `Authority Exception: Only Queen may transition issue "${issueCode}" to ${targetStatus} (attempted by "${actingAgent}").`
    );
  }

  const issue = await prisma.collaborationIssue.findUnique({
    where: { conversationId_issueCode: { conversationId, issueCode } },
  });
  if (!issue) throw new Error(`CollaborationIssue ${issueCode} not found.`);

  // Section 8.2: Prevent Decision Oscillation once an issue decision is ACCEPTED
  if (
    issue.status === 'ACCEPTED' &&
    issue.decisionSummary &&
    computeTextSimilarity(issue.decisionSummary, decisionSummary) < 0.72 &&
    !(formalRevision && newEvidence && newEvidence.trim().length > 0)
  ) {
    throw new Error(
      `Decision Oscillation Guard: Issue ${issueCode} already has an ACCEPTED decision ("${issue.decisionSummary}"). To alter an accepted decision, pass formalRevision: true with verified newEvidence.`
    );
  }

  const effectiveCriteria = (acceptanceCriteria || issue.acceptanceCriteria || '').trim();
  if (targetStatus === 'ACCEPTED') {
    if (!decisionSummary.trim() || !decisionRationale.trim() || !effectiveCriteria || !responsibleOwner.trim()) {
      throw new Error(
        `Decision Integrity Error: Accepting ${issueCode} requires concrete decision, rationale, acceptance criteria, and responsible owner.`
      );
    }
  }

  const updated = await prisma.collaborationIssue.update({
    where: { id: issue.id },
    data: {
      status: targetStatus,
      decisionSummary: decisionSummary.trim(),
      decisionRationale: decisionRationale.trim(),
      responsibleOwner: responsibleOwner.trim(),
      acceptanceCriteria: effectiveCriteria,
      queenResolvedBy: 'Queen',
    },
  });

  if (issue.roomId) {
    await proposeDecisionRecord({
      roomId: issue.roomId,
      title: `${issue.issueCode}: ${issue.title}`,
      context: issue.problem,
      problem: issue.problem,
      alternatives: safeJsonParse<string[]>(issue.alternativesJson, []),
      participatingAgents: safeJsonParse<string[]>(issue.participatingAgentsJson, ['Queen']),
      decision: `${targetStatus}: ${decisionSummary}`,
      supportingEvidence: `${decisionRationale} | Acceptance Criteria: ${effectiveCriteria}`,
      status: targetStatus === 'ACCEPTED' ? 'ACCEPTED' : targetStatus === 'REJECTED' ? 'REJECTED' : 'DEFERRED',
      proposedBy: 'Queen',
    }).catch(() => {});
  }

  const reqIds = safeJsonParse<string[]>(issue.relatedReqIdsJson, []);
  for (const reqCode of reqIds) {
    await prisma.requirementTraceItem
      .updateMany({
        where: { conversationId, reqCode },
        data: {
          status: targetStatus === 'ACCEPTED' ? 'APPROVED' : targetStatus === 'DEFERRED' ? 'DEFERRED' : 'UNDER_DISCUSSION',
          responsibleAgent: responsibleOwner.trim(),
        },
      })
      .catch(() => {});
  }

  return updated;
}

/**
 * Section 5: Synthesizes a persistent structured 11-section (A–K) Resolution Brief.
 */
export async function synthesizeResolutionBrief(params: {
  conversationId: string;
  pipelineRunId?: string;
  roomId?: string;
  stageName: string;
  projectName?: string;
  originalObjective: string;
  nextAgent?: string;
  artifactVersion?: number;
}) {
  const {
    conversationId,
    pipelineRunId,
    roomId,
    stageName,
    projectName = 'AutoCoder Project',
    originalObjective,
    nextAgent = 'Downstream Stage',
    artifactVersion = 1,
  } = params;

  const [issues, reqs, decisions, latestBrief] = await Promise.all([
    prisma.collaborationIssue.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } }),
    prisma.requirementTraceItem.findMany({ where: { conversationId }, orderBy: { reqCode: 'asc' } }),
    roomId
      ? prisma.meetingDecisionRecord.findMany({ where: { roomId }, orderBy: { updatedAt: 'desc' } })
      : Promise.resolve([]),
    prisma.resolutionBrief.findFirst({
      where: { conversationId, stageName },
      orderBy: { version: 'desc' },
    }),
  ]);

  const version = (latestBrief?.version || 0) + 1;
  const unresolvedItems = issues
    .filter((i) => !['ACCEPTED', 'REJECTED'].includes(i.status))
    .map((i) => ({ issueCode: i.issueCode, status: i.status, problem: i.problem }));
  const failedReqs = reqs.filter((r) => r.status === 'FAILED').map((r) => r.reqCode);
  const recordStatus =
    failedReqs.length > 0 || issues.some((i) => i.status === 'BLOCKED')
      ? 'BLOCKED'
      : unresolvedItems.length > 0
      ? 'PARTIAL_COMPLIANCE'
      : 'APPROVED';

  const brief = await prisma.resolutionBrief.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      roomId: roomId || null,
      stageName,
      version,
      projectName,
      discussionId: roomId || conversationId,
      originalObjective,
      contextJson: JSON.stringify({
        projectName,
        discussionId: roomId || conversationId,
        originalObjective,
        relevantRequirements: reqs.map((r) => r.reqCode),
        artifactVersion,
      }),
      issuesJson: JSON.stringify(
        issues.map((i) => ({
          issueCode: i.issueCode,
          problem: i.problem,
          originatingAgent: i.originatingAgent,
          evidence: i.evidence,
          impact: i.impact,
          status: i.status,
          relatedRequirements: safeJsonParse<string[]>(i.relatedReqIdsJson, []),
        }))
      ),
      contributionsJson: JSON.stringify(
        issues.flatMap((i) =>
          safeJsonParse<any[]>(i.contributionsJson, []).map((c) => ({
            issueCode: i.issueCode,
            agent: c.author,
            finding: c.problem,
            proposedSolution: c.proposedSolution,
            evidence: c.evidence,
            evidenceStatus: c.evidenceStatus,
            alternatives: c.alternatives || [],
          }))
        )
      ),
      queenDecisionsJson: JSON.stringify(
        issues
          .filter((i) => i.decisionSummary)
          .map((i) => ({
            issueCode: i.issueCode,
            decision: i.decisionSummary,
            rationale: i.decisionRationale,
            rejectedAlternatives: safeJsonParse<string[]>(i.alternativesJson, []),
            status: i.status,
            owner: i.responsibleOwner,
          }))
      ),
      technicalDirectionJson: JSON.stringify({
        affectedStage: stageName,
        decisionsApplied: decisions.filter((d) => d.status === 'ACCEPTED').map((d) => d.title),
        dependencies: Array.from(new Set(issues.flatMap((i) => safeJsonParse<string[]>(i.dependenciesJson, [])))),
        ownership: stageName,
      }),
      acceptanceCriteriaJson: JSON.stringify(
        Array.from(new Set(issues.map((i) => i.acceptanceCriteria).filter(Boolean)))
      ),
      traceabilityJson: JSON.stringify(
        reqs.map((r) => ({
          reqCode: r.reqCode,
          requirement: r.originalRequirement,
          status: r.status,
          responsibleAgent: r.responsibleAgent,
          verificationMethod: r.verificationMethod,
        }))
      ),
      unresolvedItemsJson: JSON.stringify(unresolvedItems),
      responsibleInstructionsJson: JSON.stringify({
        responsibleAgent: stageName,
        deliverable: `${stageName} stage artifact`,
        approvedDecisions: issues.filter((i) => i.status === 'ACCEPTED').map((i) => i.decisionSummary),
        acceptanceCriteria: issues.map((i) => i.acceptanceCriteria).filter(Boolean),
      }),
      handoffContextJson: JSON.stringify({
        intendedNextAgent: nextAgent,
        requiredInputs: [stageName],
        artifactVersion,
      }),
      recordStatus,
      complianceAssessment:
        recordStatus === 'APPROVED'
          ? 'All tracked issues resolved cleanly with requirement alignment.'
          : `${unresolvedItems.length} open/unresolved item(s), ${failedReqs.length} failed req(s).`,
      artifactVersion,
    },
  });

  return brief;
}

/**
 * Section 8: Formats the structured Resolution Brief + prior Expert Outflow into concise prompt context
 * (avoiding raw meeting transcript dumping).
 */
export function formatResolutionBriefForDownstreamPrompt(
  brief: {
    version: number;
    stageName: string;
    originalObjective: string;
    recordStatus: string;
    queenDecisionsJson: string;
    traceabilityJson: string;
    acceptanceCriteriaJson: string;
    unresolvedItemsJson: string;
  } | null,
  priorOutflow?: {
    responsibleAgent: string;
    deliverableName: string;
    expertReadiness: string;
    handoffInstructions: string;
  } | null
): string {
  if (!brief && !priorOutflow) return '';
  const parts: string[] = [];
  if (brief) {
    const decisions = safeJsonParse<any[]>(brief.queenDecisionsJson, []);
    const trace = safeJsonParse<any[]>(brief.traceabilityJson, []);
    const criteria = safeJsonParse<string[]>(brief.acceptanceCriteriaJson, []);
    const unresolved = safeJsonParse<any[]>(brief.unresolvedItemsJson, []);
    parts.push(`=== RESOLUTION BRIEF v${brief.version} (${brief.stageName} | Status: ${brief.recordStatus}) ===`);
    parts.push(`Objective: ${brief.originalObjective}`);
    if (trace.length > 0) {
      parts.push(`Requirements:\n${trace.map((t) => `- [${t.reqCode} | ${t.status}] ${t.requirement}`).join('\n')}`);
    }
    if (decisions.length > 0) {
      parts.push(
        `Approved Decisions:\n${decisions.map((d) => `- [${d.issueCode}] ${d.decision} (Owner: ${d.owner || 'N/A'})`).join('\n')}`
      );
    }
    if (criteria.length > 0) {
      parts.push(`Acceptance Criteria:\n${criteria.map((c) => `- ${c}`).join('\n')}`);
    }
    if (unresolved.length > 0) {
      parts.push(`Outstanding Blockers/Notes:\n${unresolved.map((u) => `- ${u.issueCode} (${u.status}): ${u.problem}`).join('\n')}`);
    }
  }
  if (priorOutflow) {
    parts.push(
      `=== PREVIOUS AGENT EXPERT OUTFLOW ===\n- Owner: ${priorOutflow.responsibleAgent} | Deliverable: ${priorOutflow.deliverableName} | Readiness: ${priorOutflow.expertReadiness}\n- Handoff Notes: ${priorOutflow.handoffInstructions}`
    );
  }
  return parts.join('\n\n');
}
