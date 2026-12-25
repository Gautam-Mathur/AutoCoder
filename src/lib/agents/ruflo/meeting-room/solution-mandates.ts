import { isRegisteredAgent } from './directory';
import { sanitizePublicDiscussionContent } from './config';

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

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function extractJsonObject(raw: string): Record<string, any> | null {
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
