import { prisma } from '../../../db';
import { isRegisteredAgent } from './directory';
import type {
  CollaborationInferenceFn,
  ExpertReadinessStatus,
  ReviewerAssessmentStatus,
} from './types';
import { extractJsonObject, safeJsonParse } from './solution-mandates';
import { verifyQueenRequirementCompliance } from './requirement-traceability';

export const EXPERT_SELF_DECLARATION =
  'I own this deliverable and this is my final technical output. I have evaluated the approved decisions, incorporated relevant contributions, addressed applicable review findings and assessed the acceptance criteria. My readiness declaration is based on the evidence documented in this outflow.';

export interface ReviewerAssessmentResult {
  status: ReviewerAssessmentStatus;
  findings: Array<{ reqCode?: string; description: string; evidence: string }>;
  questionToQueen?: string;
  redesignedSolutionAttemptBlocked: boolean;
}

/**
 * Section 10: Independent Reviewer compliance audit against user prompt, requirements & Queen decisions.
 * Reviewer identifies omissions & questions Queen cleanly without redesigning or taking deliverable ownership.
 */
export async function runIndependentReviewerAssessment(params: {
  conversationId: string;
  deliverableOwner: string;
  deliverableName: string;
  deliverableContent: string;
  userPrompt: string;
  resolutionBriefId?: string;
  outflowId?: string;
  inferenceTurnFn?: CollaborationInferenceFn;
}): Promise<ReviewerAssessmentResult> {
  const {
    conversationId,
    deliverableOwner,
    deliverableName,
    deliverableContent,
    userPrompt,
    outflowId,
    inferenceTurnFn,
  } = params;

  const compliance = await verifyQueenRequirementCompliance({
    conversationId,
    deliverableContent,
    artifactName: deliverableName,
  });

  const findings: Array<{ reqCode?: string; description: string; evidence: string }> = [];
  let status: ReviewerAssessmentStatus = compliance.compliant ? 'PASS' : 'FAIL';
  let questionToQueen: string | undefined;
  let redesignedSolutionAttemptBlocked = false;

  if (!compliance.compliant) {
    for (const reqCode of compliance.missingReqCodes) {
      findings.push({
        reqCode,
        description: `Requirement ${reqCode} is not demonstrably fulfilled in "${deliverableName}" owned by ${deliverableOwner}.`,
        evidence: `Requirement compliance check against "${deliverableName}" reported omission/contradiction on ${reqCode}.`,
      });
    }
    questionToQueen = `Requirements ${compliance.missingReqCodes.join(', ')} are explicitly required by the user request (${userPrompt.slice(0, 140)}). Queen, does "${deliverableName}" satisfy the original requirement? Please confirm decision and require evidence.`;
  }

  if (inferenceTurnFn) {
    try {
      const revRes = await inferenceTurnFn(
        [
          {
            role: 'system',
            content:
              `You are Reviewer, an independent compliance auditor.\n` +
              `Audit ONLY compliance against user requirements and Queen's decisions.\n` +
              `STRICT BOUNDARY: NEVER redesign architecture, NEVER write replacement files, NEVER take deliverable ownership.\n` +
              `Respond STRICTLY in JSON: { "status": "PASS"|"FAIL"|"BLOCKED", "findings": [{ "reqCode": string, "description": string, "evidence": string }], "questionToQueen": string }`,
          },
          {
            role: 'user',
            content: `Prompt: ${userPrompt}\nOwner: ${deliverableOwner}\nDeliverable (${deliverableName}):\n${deliverableContent.slice(0, 3000)}\nDeterministic Compliance Check: ${compliance.complianceSummary}`,
          },
        ],
        {
          agentName: 'Reviewer',
          mode: 'COLLABORATION',
          conversationId,
          temperature: 0.1,
          maxTokens: 450,
        }
      );
      const rJson = extractJsonObject(revRes.content);
      if (rJson) {
        if (rJson.status === 'PASS' || rJson.status === 'FAIL' || rJson.status === 'BLOCKED') {
          // Queen / Reviewer cannot mask deterministic mandatory requirement FAIL as PASS (Section 10.4)
          status = !compliance.compliant && rJson.status === 'PASS' ? 'FAIL' : rJson.status;
        }
        if (Array.isArray(rJson.findings)) {
          for (const f of rJson.findings) {
            const desc = String(f?.description || '');
            // Guard Section 1.3: Reject/strip attempts by Reviewer to rewrite files or impose an alternate architecture
            if (/\b(?:rewrite\s+the\s+deliverable|i\s+have\s+updated|replace\s+architecture\s+with\s+my\s+own)\b/i.test(desc)) {
              redesignedSolutionAttemptBlocked = true;
              continue;
            }
            if (desc) {
              findings.push({
                reqCode: f?.reqCode ? String(f.reqCode) : undefined,
                description: desc,
                evidence: String(f?.evidence || 'Inspected deliverable'),
              });
            }
          }
        }
        if (typeof rJson.questionToQueen === 'string' && rJson.questionToQueen.trim()) {
          questionToQueen = rJson.questionToQueen.trim();
        }
      }
    } catch {
      // Deterministic compliance result stays authoritative
    }
  }

  if (outflowId) {
    await prisma.expertDeliverableOutflow
      .update({
        where: { id: outflowId },
        data: {
          reviewerStatus: status,
          reviewerFindingsJson: JSON.stringify(findings),
        },
      })
      .catch(() => {});
  }

  return {
    status,
    findings,
    questionToQueen,
    redesignedSolutionAttemptBlocked,
  };
}

/**
 * Section 10.4: Handles disagreements where the responsible expert contests a Reviewer finding with evidence.
 * Re-examines Reviewer assessment and records Queen's requirement-level ruling cleanly without overriding expert judgment.
 */
export async function respondToReviewerFinding(params: {
  outflowId: string;
  actingAgent: string;
  technicalReasoning: string;
  supportingEvidence: string;
  queenComplianceRuling?: string;
  reassessedReviewerStatus?: ReviewerAssessmentStatus;
}) {
  const {
    outflowId,
    actingAgent,
    technicalReasoning,
    supportingEvidence,
    queenComplianceRuling,
    reassessedReviewerStatus,
  } = params;

  const existing = await prisma.expertDeliverableOutflow.findUnique({ where: { id: outflowId } });
  if (!existing) throw new Error(`ExpertDeliverableOutflow "${outflowId}" not found.`);
  if (actingAgent !== existing.responsibleAgent) {
    throw new Error(
      `Ownership Exception: Only responsible expert "${existing.responsibleAgent}" may submit technical rebuttal (got "${actingAgent}").`
    );
  }

  const disagreements = safeJsonParse<any[]>(existing.reviewerDisagreementJson, []);
  disagreements.push({
    agent: actingAgent,
    technicalReasoning,
    supportingEvidence,
    queenComplianceRuling: queenComplianceRuling || 'Awaiting/recorded Queen interpretation',
    timestamp: new Date().toISOString(),
  });

  return prisma.expertDeliverableOutflow.update({
    where: { id: outflowId },
    data: {
      reviewerDisagreementJson: JSON.stringify(disagreements),
      ...(queenComplianceRuling ? { queenComplianceRuling } : {}),
      ...(reassessedReviewerStatus ? { reviewerStatus: reassessedReviewerStatus } : {}),
    },
  });
}

/**
 * Sections 6, 7.3, 9, 14 (Tests 10–13, 15, 18, 20):
 * Responsible Subject-Matter Expert writes, validates, finalizes, and hands off its OWN final outflow.
 * Strictly blocks Queen or Reviewer from writing/publishing/handing off on behalf of another agent.
 */
export async function finalizeExpertDeliverableOutflow(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  responsibleAgent: string;
  actingActor: string;
  deliverableName: string;
  deliverableVersion?: number;
  artifactId?: string;
  resolutionBriefId?: string;
  requirementsAddressed?: string[];
  decisionsIncorporated?: string[];
  technicalApproach: string;
  workCompleted: string;
  filesProduced?: string[];
  dependencies?: string[];
  acceptanceResults?: Array<{ criterion: string; passed: boolean; evidence: string }>;
  verificationEvidence: string;
  reviewerStatus?: ReviewerAssessmentStatus | 'PENDING';
  reviewerFindings?: Array<{ reqCode?: string; description: string; evidence: string }>;
  remainingLimitations?: string;
  unresolvedRisks?: string;
  readiness: ExpertReadinessStatus;
  readinessRationale: string;
  nextAgent?: string;
  handoffInstructions?: string;
  testsExecuted?: boolean;
}) {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    responsibleAgent,
    actingActor,
    deliverableName,
    deliverableVersion,
    artifactId,
    resolutionBriefId,
    requirementsAddressed = [],
    decisionsIncorporated = [],
    technicalApproach,
    workCompleted,
    filesProduced = [],
    dependencies = [],
    acceptanceResults = [],
    verificationEvidence,
    reviewerStatus = 'PENDING',
    reviewerFindings = [],
    remainingLimitations = 'None',
    unresolvedRisks = 'None',
    readiness,
    readinessRationale,
    nextAgent = 'NextStage',
    handoffInstructions = '',
    testsExecuted,
  } = params;

  // Test 10, 11, 18, 20: Queen and Reviewer can NEVER author or hand off a deliverable owned by another expert!
  if (actingActor !== responsibleAgent) {
    throw new Error(
      `Ownership Exception: Deliverable "${deliverableName}" is owned strictly by responsible expert "${responsibleAgent}". "${actingActor}" is forbidden from writing or handing off this outflow.`
    );
  }

  if (!isRegisteredAgent(responsibleAgent)) {
    throw new Error(`Identity Exception: "${responsibleAgent}" is not a registered AutoCoder agent.`);
  }

  // Section 9.3 & Test 15: Tester CANNOT declare READY/PASS without executed test runner!
  if (responsibleAgent === 'Tester' && testsExecuted === false && (readiness === 'READY' || /pass/i.test(verificationEvidence))) {
    throw new Error(
      'Tester Integrity Exception: Tester cannot claim READY/PASS when no verification runner was executed (must be BLOCKED).'
    );
  }

  // Section 6.3: Cannot declare READY if Reviewer reported unresolved FAIL and no limitation was documented
  if (readiness === 'READY' && reviewerStatus === 'FAIL') {
    throw new Error(
      `Readiness Integrity Exception: "${responsibleAgent}" cannot declare READY while Reviewer assessment is FAIL (resolve finding or document as NOT_READY / BLOCKED).`
    );
  }

  const latest = await prisma.expertDeliverableOutflow.findFirst({
    where: { conversationId, stageName },
    orderBy: { deliverableVersion: 'desc' },
  });
  const nextVersion = deliverableVersion ?? (latest ? latest.deliverableVersion + 1 : 1);

  return prisma.expertDeliverableOutflow.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      stageName,
      responsibleAgent,
      deliverableName,
      deliverableVersion: nextVersion,
      artifactId: artifactId || null,
      resolutionBriefId: resolutionBriefId || null,
      reviewerStatus,
      reviewerFindingsJson: JSON.stringify(reviewerFindings),
      expertReadiness: readiness,
      readinessRationale,
      requirementsAddressedJson: JSON.stringify(requirementsAddressed),
      decisionsIncorporatedJson: JSON.stringify(decisionsIncorporated),
      technicalApproach,
      workCompleted,
      filesProducedJson: JSON.stringify(filesProduced),
      dependenciesJson: JSON.stringify(dependencies),
      acceptanceResultsJson: JSON.stringify(acceptanceResults),
      verificationEvidence,
      remainingLimitations,
      unresolvedRisks,
      expertDeclaration: EXPERT_SELF_DECLARATION,
      nextAgent,
      handoffInstructions:
        handoffInstructions || `Handed off cleanly from ${responsibleAgent} to ${nextAgent}.`,
      handedOffAt: readiness === 'READY' || readiness === 'READY_WITH_DOCUMENTED_LIMITATIONS' ? new Date() : null,
    },
  });
}

/**
 * Test 19 (Auditability): Reconstructs full lineage from original prompt to expert final outflow & handoff.
 */
export async function reconstructDeliverableAuditTrail(conversationId: string, stageName?: string) {
  const [conversation, requirements, issues, decisions, briefs, outflows, artifacts] = await Promise.all([
    prisma.conversation.findUnique({ where: { id: conversationId } }),
    prisma.requirementTraceItem.findMany({ where: { conversationId }, orderBy: { reqCode: 'asc' } }),
    prisma.collaborationIssue.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } }),
    prisma.meetingDecisionRecord.findMany({
      where: { room: { conversationId } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.resolutionBrief.findMany({
      where: { conversationId, ...(stageName ? { stageName } : {}) },
      orderBy: { version: 'asc' },
    }),
    prisma.expertDeliverableOutflow.findMany({
      where: { conversationId, ...(stageName ? { stageName } : {}) },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.artifactVersion.findMany({
      where: { conversationId, ...(stageName ? { stageName } : {}) },
      orderBy: { version: 'asc' },
    }),
  ]);

  return {
    originalPrompt: conversation?.originalPrompt || '',
    requirements,
    issues,
    decisions,
    resolutionBriefs: briefs,
    expertDeliverableOutflows: outflows,
    artifactVersions: artifacts,
  };
}
