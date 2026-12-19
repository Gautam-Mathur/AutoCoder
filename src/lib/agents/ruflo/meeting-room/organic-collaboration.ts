import { prisma } from '../../../db';
import { isRegisteredAgent } from './directory';
import {
  computeTextSimilarity,
  postMeetingMessage,
  proposeDecisionRecord,
} from './room-service';
import { sanitizePublicDiscussionContent } from './config';
import type { CollaborationInferenceFn } from './collaboration-engine';

export const EXPERT_SELF_DECLARATION =
  'I own this deliverable and this is my final technical output. I have evaluated the approved decisions, incorporated relevant contributions, addressed applicable review findings and assessed the acceptance criteria. My readiness declaration is based on the evidence documented in this outflow.';

export type RequirementCategory =
  | 'EXPLICIT_USER'
  | 'NECESSARY_TECHNICAL'
  | 'OPTIONAL_ENHANCEMENT'
  | 'ASSUMPTION'
  | 'RECOMMENDATION';

export type RequirementStatus =
  | 'NOT_ANALYSED'
  | 'UNDER_DISCUSSION'
  | 'APPROVED'
  | 'IMPLEMENTED'
  | 'VERIFIED'
  | 'FAILED'
  | 'DEFERRED';

export type IssueStatus =
  | 'OPEN'
  | 'DISCUSSING'
  | 'PROPOSED_SOLUTION'
  | 'CHALLENGED'
  | 'REVISED'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'DEFERRED'
  | 'BLOCKED';

export const ROLE_SOLUTION_MANDATES: Record<string, string> = {
  Planner:
    'Convert ambiguity into explicit functional and non-functional requirements, propose testable acceptance criteria, and identify decisions required.',
  Architect:
    'Provide concrete architecture options, recommend one, explain trade-offs, and define component/module interactions and boundaries.',
  System:
    'Provide concrete database schemas/models, API endpoint contracts, persistence guarantees, and backend/infrastructure solutions.',
  Designer:
    'Provide actionable UI/UX flows, component states, accessibility guarantees, and interaction solutions.',
  Blueprinter:
    'Convert approved decisions into exact file-by-file specifications, ownership contracts, exports, and dependency wiring.',
  Coder:
    'Assess implementation feasibility, identify concrete file/function modifications, and explain how the solution will be implemented.',
  Tester:
    'Propose specific test suites, edge-case coverage, reproduction steps, and objective verification criteria.',
  Debugger:
    'Investigate root causes from telemetry/code paths and recommend minimal, verified corrective changes.',
  Security:
    'Provide concrete security controls (auth mechanisms, TLS/at-rest encryption, key/secret storage, RBAC/isolation), threat mitigations, and verification criteria.',
  Reviewer:
    'Identify compliance gaps and question Queen with evidence. Do NOT design replacement solutions or take over deliverable ownership.',
  Queen:
    'Coordinate contributions, ask targeted actionable questions, evaluate solutions against user requirements, resolve disagreements, and record binding decisions.',
};

export function getStageScopedRoleMandate(agentName: string, currentStage?: string): string {
  const base = ROLE_SOLUTION_MANDATES[agentName] || '';
  if (!currentStage || currentStage === agentName) return base;

  if (currentStage === 'Queen' || currentStage === 'Planner') {
    return `${base} (ACTIVE STAGE SCOPE = ${currentStage}: Focus ONLY on product requirements, scope clarity, and high-level risks — defer file trees, DB schemas, and API route payloads to downstream stages.)`;
  }
  if (currentStage === 'Architect') {
    if (agentName === 'System') {
      return 'Verify that architecture.md declares coherent Backend/Database/ORM choices and owns the necessary backend/schema files — defer concrete SQL/Prisma fields and CRUD payloads to backend_spec.md.';
    }
    if (agentName === 'Security') {
      return 'Verify that architecture.md Tech Stack Authentication and auth/middleware module ownership match upstream auth requirements — defer concrete bcrypt/JWT code controls to System/Blueprinter/Coder.';
    }
    if (agentName === 'Designer') {
      return 'Verify that architecture.md owns the necessary frontend pages/components/stylesheets — defer visual tokens and layouts to ui_spec.md.';
    }
  }
  return base;
}

const VAGUE_BUZZWORD_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /^(?:implement\s+)?security\s+best\s+practices\.?$/i,
    reason: 'Generic buzzword ("security best practices") — specify concrete controls, flow, storage, and verification.',
  },
  {
    re: /^(?:make\s+(?:the\s+)?app(?:lication)?\s+scalable|improve\s+scalability)\.?$/i,
    reason: 'Generic buzzword ("scalable") — specify bottleneck, caching/indexing/batching design, and metrics.',
  },
  {
    re: /^(?:use|add|enable)\s+encryption\.?$/i,
    reason: 'Generic buzzword ("use encryption") — specify TLS in transit, at-rest algorithm/scope, key management, and flows.',
  },
  {
    re: /^improve\s+error\s+handling\.?$/i,
    reason: 'Generic buzzword ("improve error handling") — specify failure modes, recovery/retry behavior, HTTP codes, and tests.',
  },
  {
    re: /^(?:follow|ensure|comply\s+with)\s+(?:gdpr|hipaa|soc2|pci-dss)\.?$/i,
    reason: 'Generic regulatory slogan — clarify applicability assumptions or specify concrete retention/deletion/consent controls.',
  },
  {
    re: /^(?:add|implement)\s+(?:proper\s+)?authentication\.?$/i,
    reason: 'Generic buzzword ("add proper authentication") — specify mechanism (e.g. JWT/HttpOnly cookies/NextAuth), protected routes, data isolation, and verification.',
  },
  {
    re: /^optimize\s+(?:the\s+)?database\.?$/i,
    reason: 'Generic buzzword ("optimize database") — specify indexes, query patterns, transactions, or schema changes.',
  },
];

const UNCONDITIONAL_REGULATORY_RE =
  /\b(?:hipaa|gdpr|pci[- ]dss|ferpa|sox)\b[^.\n]*\b(?:is\s+mandatory|must\s+comply|required\s+by\s+law|strictly\s+required)\b|\b(?:must|required\s+to)\s+(?:be\s+)?(?:hipaa|gdpr|pci[- ]dss)[- ]compliant\b/i;
const CONDITIONAL_OR_ESTABLISHED_CONTEXT_RE =
  /\b(?:conditional|if\s+(?:operating|applicable|regulated|covered|eu|us)|assume|assumption|unless|depending\s+on|jurisdiction|covered\s+entity|clarify|confirm)\b/i;

export interface SolutionFirstCheckResult {
  valid: boolean;
  violations: string[];
  formattedBlock: string;
}

/**
 * Sections 1, 2, 7 & 8: Validates that substantive problem/challenge contributions carry
 * an actionable solution, concrete implementation details (or provisional approach + assumption + question),
 * no generic buzzword-only recommendations, and no unverified regulatory mandates asserted as fact.
 */
export function validateSolutionFirstContribution(params: {
  authorName: string;
  problem: string;
  evidence: string;
  impact?: string;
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
}): SolutionFirstCheckResult {
  const {
    authorName,
    problem,
    evidence,
    proposedSolution,
    implementationDetails = '',
    alternatives = [],
    tradeOffs = '',
    dependencies = [],
    acceptanceCriteria,
    queenInputRequired = 'Approve proposed direction or specify constraints.',
    assumptions = [],
    isProvisional = false,
    strictDetailCheck = false,
  } = params;

  const violations: string[] = [];

  if (!problem.trim() || !evidence.trim()) {
    violations.push('Substantive contribution must specify exact problem and supporting evidence.');
  }

  // Reviewer audits compliance without designing replacement solutions (Section 4)
  if (authorName !== 'Reviewer') {
    const trimmedSol = (proposedSolution || '').trim();
    if (!trimmedSol || trimmedSol.length < 12) {
      violations.push('Problem identification must include a concrete proposed solution.');
    }
    for (const rule of VAGUE_BUZZWORD_PATTERNS) {
      if (rule.re.test(trimmedSol)) {
        violations.push(rule.reason);
      }
    }
    if (strictDetailCheck && !implementationDetails.trim()) {
      violations.push(
        'Solution-First contribution requires concrete IMPLEMENTATION DETAILS (or provisional approach with stated assumptions and 1 specific clarification question).'
      );
    }
    if (isProvisional && assumptions.length === 0) {
      violations.push('Provisional solution must explicitly state its assumptions and ask one specific question.');
    }

    // Section 8: Prevent turning unverified regulatory guesses (HIPAA/GDPR) into mandatory requirements
    const combinedPolicyText = `${problem}\n${proposedSolution}\n${implementationDetails}`;
    if (
      UNCONDITIONAL_REGULATORY_RE.test(combinedPolicyText) &&
      !CONDITIONAL_OR_ESTABLISHED_CONTEXT_RE.test(combinedPolicyText)
    ) {
      violations.push(
        'Unverified regulatory assumption asserted as mandatory requirement (HIPAA/GDPR/regulatory compliance must be framed conditionally unless jurisdiction, data operator, and covered-entity relationship are confirmed).'
      );
    }
  }

  const formattedBlock = [
    `ISSUE: ${problem}`,
    `EVIDENCE: ${evidence}`,
    `PROPOSED SOLUTION: ${proposedSolution}`,
    `IMPLEMENTATION DETAILS: ${implementationDetails || 'See proposed solution & dependencies.'}`,
    `ALTERNATIVES: ${alternatives.length > 0 ? alternatives.join('; ') : 'None evaluated yet'}`,
    `TRADE-OFFS: ${tradeOffs || 'Low implementation complexity vs explicit contract overhead'}`,
    `DEPENDENCIES: ${dependencies.length > 0 ? dependencies.join(', ') : 'None'}`,
    `ACCEPTANCE CRITERIA: ${acceptanceCriteria}`,
    `QUEEN INPUT REQUIRED: ${queenInputRequired}`,
  ].join('\n');

  return {
    valid: violations.length === 0,
    violations,
    formattedBlock,
  };
}

/**
 * Section 5: Builds targeted, response-constrained specialist prompts for Queen
 * instead of vague repeated clarification requests.
 */
export function buildQueenSpecificQuestion(params: {
  targetAgent: string;
  issueTitle: string;
  missingDecision: string;
  alreadyEstablishedFacts?: string[];
}): string {
  const { targetAgent, issueTitle, missingDecision, alreadyEstablishedFacts = [] } = params;
  const roleMandate = ROLE_SOLUTION_MANDATES[targetAgent] || 'Provide concrete technical solution & trade-offs.';
  return [
    `@${targetAgent}, for "${issueTitle}":`,
    `Specific Decision/Design Needed: ${missingDecision}`,
    `Expected Response Format (${targetAgent}): Specify concrete mechanism/schema/flows, affected components/files, trade-offs, acceptance tests, and any assumptions requiring confirmation.`,
    `Role Scope: ${roleMandate}`,
    alreadyEstablishedFacts.length > 0
      ? `Already Decided (Do NOT re-ask): ${alreadyEstablishedFacts.join('; ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export type EvidenceStatus = 'VERIFIED' | 'INFERRED' | 'ASSUMED' | 'UNVERIFIED';
export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type ReviewerAssessmentStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export type ExpertReadinessStatus =
  | 'READY'
  | 'READY_WITH_DOCUMENTED_LIMITATIONS'
  | 'NOT_READY'
  | 'BLOCKED';

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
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

/**
 * Section 2: Selects ONLY relevant specialists for a specific technical issue (no forced 11-agent round-robin).
 */
export function selectOrganicSpecialists(params: {
  problem: string;
  category?: string;
  primaryOwner?: string;
  maxSpecialists?: number;
}): string[] {
  const { problem, category = '', primaryOwner, maxSpecialists = 6 } = params;
  const combined = `${category} ${problem}`.toLowerCase();
  const selected = new Set<string>();

  if (primaryOwner && isRegisteredAgent(primaryOwner)) {
    selected.add(primaryOwner);
  }

  if (/\b(?:db|database|prisma|sql|schema|table|persistence|migration|ordering|column|task)\b/.test(combined)) {
    ['Planner', 'Architect', 'System', 'Coder', 'Tester', 'Blueprinter'].forEach((a) => selected.add(a));
  }
  if (/\b(?:auth|jwt|session|login|password|security|secret|token|permission|rbac|xss|csrf)\b/.test(combined)) {
    ['Architect', 'System', 'Security', 'Coder', 'Tester', 'Reviewer'].forEach((a) => selected.add(a));
  }
  if (/\b(?:ui|ux|drag|drop|component|css|layout|responsive|frontend|button|modal)\b/.test(combined)) {
    ['Designer', 'Architect', 'Coder', 'Tester', 'Reviewer'].forEach((a) => selected.add(a));
  }
  if (/\b(?:ambig|unclear|scope|requirement|conflict|contradict)\b/.test(combined)) {
    ['Planner', 'Architect', 'Queen'].forEach((a) => selected.add(a));
  }
  if (/\b(?:blueprint|spec|contract|owned files|dependency|interface)\b/.test(combined)) {
    ['Blueprinter', 'Architect', 'System', 'Coder', 'Reviewer'].forEach((a) => selected.add(a));
  }

  if (selected.size === 0) {
    ['Architect', 'Coder', 'Tester'].forEach((a) => selected.add(a));
  }

  return Array.from(selected)
    .filter((a) => isRegisteredAgent(a))
    .slice(0, maxSpecialists);
}

/**
 * Section 4 & 4.1: Builds Queen's Requirement Traceability Matrix from the original user prompt.
 * Never invents mandatory requirements from unrelated assumptions (e.g. persistence alone does NOT create auth).
 */
export async function extractRequirementTraceabilityMatrix(params: {
  conversationId: string;
  pipelineRunId?: string;
  userPrompt: string;
  planMd?: string;
  requirementsMd?: string;
}) {
  const { conversationId, pipelineRunId, userPrompt, planMd = '', requirementsMd = '' } = params;

  const candidateClauses: Array<{
    text: string;
    priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    category: RequirementCategory;
    owner: string;
    verificationMethod: string;
  }> = [];

  // Split user prompt cleanly into discrete explicit requirement clauses
  const rawSentences = (userPrompt || '')
    .replace(/\r\n/g, '\n')
    .split(/(?:\n+|;\s*|\.\s+|\band\s+(?=(?:persist|support|include|require|add|implement|with)\b))/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);

  for (const clause of rawSentences) {
    const lower = clause.toLowerCase();
    const isPriorityCrit = /\b(?:must|required|critical|persist|security|auth|database|drag)\b/i.test(lower);
    let owner = 'Architect';
    if (/\b(?:ui|layout|drag|drop|card|column|theme|responsive|view)\b/i.test(lower)) owner = 'Designer';
    if (/\b(?:database|sql|prisma|persist|api|endpoint|server|ordering|order|position)\b/i.test(lower)) owner = 'System';
    if (/\b(?:auth|jwt|login|session|password|security)\b/i.test(lower)) owner = 'Security';
    if (/\b(?:blueprint|contract|spec)\b/i.test(lower)) owner = 'Blueprinter';

    candidateClauses.push({
      text: clause,
      priority: isPriorityCrit ? 'CRITICAL' : 'HIGH',
      category: 'EXPLICIT_USER',
      owner,
      verificationMethod: 'Specification Traceability + Executed Verification',
    });
  }

  // Extract explicit FR-xxx items from requirements.md / plan.md ONLY when explicitly stated (never inventing auth!)
  const combinedSpecs = `${planMd}\n${requirementsMd}`;
  const frLines = combinedSpecs.matchAll(/^\s*(?:\d+\.\s*|\-\s*)(?:FR-\d+\s*:\s*)?([^\n]{12,180})$/gim);
  for (const m of frLines) {
    const line = m[1].trim();
    if (/^(?:priority|depends on|description|responsibility|owned files|acceptance|features)/i.test(line)) {
      continue;
    }
    // Section 4.1 Prevent Requirement Invention: ignore synthetic auth sentences unless user prompt mentioned auth
    const userAskedAuth = /\b(?:auth|authentication|login|sign\s*in|jwt|oauth|session|user\s+account)\b/i.test(
      userPrompt
    );
    if (/\b(?:auth|authentication|login|sign\s*in|jwt|user\s+account)\b/i.test(line) && !userAskedAuth) {
      continue;
    }
    if (
      candidateClauses.some((c) => computeTextSimilarity(c.text, line) >= 0.72) ||
      candidateClauses.length >= 12
    ) {
      continue;
    }
    candidateClauses.push({
      text: line,
      priority: 'HIGH',
      category: 'NECESSARY_TECHNICAL',
      owner: 'Architect',
      verificationMethod: 'Contract Validation',
    });
  }

  const createdOrUpdated = [];
  for (let i = 0; i < candidateClauses.length; i++) {
    const item = candidateClauses[i];
    const reqCode = `R-${String(i + 1).padStart(2, '0')}`;
    const row = await prisma.requirementTraceItem.upsert({
      where: { conversationId_reqCode: { conversationId, reqCode } },
      create: {
        conversationId,
        pipelineRunId: pipelineRunId || null,
        reqCode,
        originalRequirement: item.text,
        interpretation: item.text,
        priority: item.priority,
        category: item.category,
        acceptanceCriteria: `Observable verification that "${item.text}" is fulfilled cleanly`,
        responsibleAgent: item.owner,
        verificationMethod: item.verificationMethod,
        status: 'NOT_ANALYSED',
      },
      update: {
        originalRequirement: item.text,
        category: item.category,
      },
    });
    createdOrUpdated.push(row);
  }

  return createdOrUpdated;
}

/**
 * Section 4.2: Queen evaluates whether an artifact or solution actually fulfils mandatory user requirements.
 */
export async function verifyQueenRequirementCompliance(params: {
  conversationId: string;
  deliverableContent: string;
  artifactName?: string;
}) {
  const { conversationId, deliverableContent, artifactName } = params;
  const reqs = await prisma.requirementTraceItem.findMany({
    where: { conversationId },
    orderBy: { reqCode: 'asc' },
  });

  const lowerContent = (deliverableContent || '').toLowerCase();
  const missingReqCodes: string[] = [];
  const satisfiedReqCodes: string[] = [];

  for (const r of reqs) {
    if (r.category !== 'EXPLICIT_USER' && r.priority !== 'CRITICAL') continue;

    // Key domain signal check: ensure key technical requirement terms aren't omitted or negated
    const tokens = r.originalRequirement
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !['with', 'that', 'this', 'from', 'build', 'after', 'must', 'have'].includes(w));

    const hitCount = tokens.filter((t) => lowerContent.includes(t)).length;
    const minNeeded = Math.max(1, Math.ceil(tokens.length * 0.35));

    // Special strict check: persistence / ordering must not rely solely on client-only state without server contract
    const asksPersistOrder =
      /\b(?:persist|persistence|database|server)\b/i.test(r.originalRequirement) &&
      /\b(?:order|ordering|position|drag)\b/i.test(r.originalRequirement);
    const hasServerPersistenceSignal =
      /\b(?:position|sortorder|order_index|database|prisma|sql|api|route\.ts|backend|transaction|server)\b/i.test(
        lowerContent
      );

    // Special strict check: explicit auth must not declare Authentication: None
    const asksAuth = /\b(?:auth|authentication|jwt|login)\b/i.test(r.originalRequirement);
    const declaresNoneAuth = /authentication\*{0,2}\s*:\s*none\b/i.test(lowerContent);

    if (hitCount < minNeeded || (asksPersistOrder && !hasServerPersistenceSignal) || (asksAuth && declaresNoneAuth)) {
      missingReqCodes.push(r.reqCode);
      await prisma.requirementTraceItem.update({
        where: { id: r.id },
        data: {
          status: 'FAILED',
          complianceNotes: `Mandatory requirement ${r.reqCode} not demonstrably fulfilled in ${artifactName || 'deliverable'}.`,
        },
      });
    } else {
      satisfiedReqCodes.push(r.reqCode);
      if (artifactName) {
        const prevArtifacts = safeJsonParse<string[]>(r.relatedArtifactsJson, []);
        if (!prevArtifacts.includes(artifactName)) prevArtifacts.push(artifactName);
        await prisma.requirementTraceItem.update({
          where: { id: r.id },
          data: {
            relatedArtifactsJson: JSON.stringify(prevArtifacts),
            ...(r.status === 'NOT_ANALYSED' ? { status: 'UNDER_DISCUSSION' } : {}),
          },
        });
      }
    }
  }

  const compliant = missingReqCodes.length === 0;
  return {
    compliant,
    missingReqCodes,
    satisfiedReqCodes,
    complianceSummary: compliant
      ? `All ${satisfiedReqCodes.length} mandatory explicit requirement(s) addressed.`
      : `Compliance FAIL: Missing/contradicted requirement(s): ${missingReqCodes.join(', ')}.`,
  };
}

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
