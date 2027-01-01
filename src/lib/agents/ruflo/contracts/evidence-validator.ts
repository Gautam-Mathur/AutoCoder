/**
 * @fileoverview Evidence-grounded stage deliverable validation and pre-flight audit helpers.
 *
 * Implements V2 deliverable contracts (`STAGE_DELIVERABLE_CONTRACTS`), requirement-backed
 * finding grounding (`evaluateFindingGrounding`), deliverable self-checks, 4-layer cached
 * pre-flight validation, validator false-positive waivers, and Reviewer integrity checks.
 */
import { prisma } from '../../../db';
import { StageName, STAGE_CONTRACTS } from './registry';
import { validateStageCandidate } from '../stage-acceptance';
import { parseArchitecture } from '../architecture-parser';

/**
 * V2 classification taxonomy separating blocking contract/requirement violations
 * from non-blocking recommendations.
 */
type V2FindingClassification =
  | 'EXPLICIT_REQUIREMENT_VIOLATION'
  | 'STAGE_CONTRACT_VIOLATION'
  | 'TECHNICAL_INFEASIBILITY'
  | 'DEPENDENCY_GAP'
  | 'ARTIFACT_INCONSISTENCY'
  | 'SECURITY_RISK'
  | 'RECOMMENDATION'
  | 'UNSUPPORTED_ASSUMPTION';

/**
 * Expected deliverable entry distinguishing markdown specifications from materialized files.
 */
interface StageArtifactExpectation {
  name: string;
  kind: 'SPECIFICATION' | 'ACTUAL_FILE';
  required: boolean;
}

/**
 * Authoritative boundary and completion contract for a single Ruflo pipeline stage.
 */
interface StageDeliverableContract {
  stageName: StageName;
  mustProduce: string[];
  mustInspect: string[];
  mayRecommend: string[];
  mustNotOwn: string[];
  expectedArtifacts: StageArtifactExpectation[];
  downstreamRequirements: string[];
  completionCriteria: string[];
}

/**
 * Section 6 & 6.1: Explicit stage-by-stage deliverable contracts distinguishing
 * design specifications (SPECIFICATION) from executable/machine-readable artifacts (ACTUAL_FILE).
 */
export const STAGE_DELIVERABLE_CONTRACTS: Record<StageName, StageDeliverableContract> = {
  Queen: {
    stageName: 'Queen',
    mustProduce: ['Project Name', 'Project Goal', 'Operational/MVP Scope', 'Technical Constraints', 'Risks'],
    mustInspect: ['Original user prompt', 'Requirement Traceability Matrix'],
    mayRecommend: ['Open questions for ambiguity resolution'],
    mustNotOwn: ['Architecture modules', 'Prisma schema', 'Source code'],
    expectedArtifacts: [{ name: 'plan.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Planner needs explicit features and constraints'],
    completionCriteria: ['All required Queen headings populated without inventing unrequested scope'],
  },
  Planner: {
    stageName: 'Planner',
    mustProduce: ['Features', 'Functional Requirements', 'Acceptance Criteria'],
    mustInspect: ['Original user prompt', 'plan.md'],
    mayRecommend: ['Optional enhancements labeled explicitly as OPTIONAL'],
    mustNotOwn: ['File structure', 'Source code'],
    expectedArtifacts: [{ name: 'requirements.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Architect needs exact feature list and auth/DB constraints'],
    completionCriteria: ['All explicit requirements covered with testable acceptance criteria'],
  },
  Architect: {
    stageName: 'Architect',
    mustProduce: ['Tech Stack', 'Project Folder Structure', 'Project Files', 'Modules (Owned Files + Depends On)', 'Conventions'],
    mustInspect: ['plan.md', 'requirements.md'],
    mayRecommend: ['Modular boundaries and caching strategies'],
    mustNotOwn: ['SQL/Prisma model implementations', 'UI CSS tokens', 'Implementation source code'],
    expectedArtifacts: [{ name: 'architecture.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['System, Designer, Blueprinter need coherent folder tree, module ownership, and tech stack'],
    completionCriteria: ['Single ownership per file, acyclic module DAG, tech stack matches plan/requirements'],
  },
  System: {
    stageName: 'System',
    mustProduce: ['Database Design', 'Seed Data', 'API Endpoints', 'Backend Services', 'Middleware'],
    mustInspect: ['architecture.md', 'requirements.md', 'plan.md'],
    mayRecommend: ['Indexing strategies', 'Rate limiting improvements'],
    mustNotOwn: ['Frontend JSX components', 'Tailwind CSS styling'],
    expectedArtifacts: [
      { name: 'backend_spec.md', kind: 'SPECIFICATION', required: true },
      { name: 'prisma/schema.prisma', kind: 'ACTUAL_FILE', required: false },
    ],
    downstreamRequirements: ['Blueprinter and Coder need entity definitions, endpoint paths matching architecture.md, and auth flags'],
    completionCriteria: ['Every backend endpoint exists in architecture.md or declares No Backend Required'],
  },
  Designer: {
    stageName: 'Designer',
    mustProduce: ['Design System / Layout / Pages / Component Hierarchy'],
    mustInspect: ['architecture.md', 'requirements.md'],
    mayRecommend: ['Micro-interactions', 'Theme refinements'],
    mustNotOwn: ['Database schemas', 'Backend API handlers'],
    expectedArtifacts: [{ name: 'ui_spec.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Blueprinter and Coder need component hierarchy mapped to pages/routes'],
    completionCriteria: ['UI specification aligns with frontend framework and requirements'],
  },
  Blueprinter: {
    stageName: 'Blueprinter',
    mustProduce: ['Per-file blueprint specifications (Interfaces, Exports, Dependencies)'],
    mustInspect: ['architecture.md', 'backend_spec.md', 'ui_spec.md'],
    mayRecommend: ['Helper utilities strictly within approved architecture files'],
    mustNotOwn: ['Writing runtime application source code'],
    expectedArtifacts: [{ name: 'blueprint.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Coder needs exact file-by-file contracts and valid DAG ordering'],
    completionCriteria: ['All authorized files covered without invented paths or dependency cycles'],
  },
  Coder: {
    stageName: 'Coder',
    mustProduce: ['Actual executable source files in VFS', 'workspace.manifest.json'],
    mustInspect: ['blueprint.md', 'architecture.md', 'backend_spec.md', 'ui_spec.md'],
    mayRecommend: ['Minor refactors strictly inside authorized file scope'],
    mustNotOwn: ['Modifying control-plane contracts directly'],
    expectedArtifacts: [{ name: 'workspace.manifest.json', kind: 'ACTUAL_FILE', required: true }],
    downstreamRequirements: ['Tester needs complete compilable project files'],
    completionCriteria: ['Every authorized file written to VFS and manifest generated'],
  },
  Tester: {
    stageName: 'Tester',
    mustProduce: ['Executed verification report', 'test_report.md'],
    mustInspect: ['workspace.manifest.json', 'All VFS source files'],
    mayRecommend: ['Additional regression test cases'],
    mustNotOwn: ['Modifying production source code outside test files'],
    expectedArtifacts: [{ name: 'test_report.md', kind: 'ACTUAL_FILE', required: true }],
    downstreamRequirements: ['Debugger / Reviewer / Release Gate need actual executed test telemetry'],
    completionCriteria: ['Deterministic build/typecheck/test runner executed with real exit codes'],
  },
  Debugger: {
    stageName: 'Debugger',
    mustProduce: ['Root cause diagnosis', 'Verified patches in VFS', 'debug_report.md'],
    mustInspect: ['test_report.md', 'workspace.manifest.json', 'Failing source files'],
    mayRecommend: ['Defensive guards'],
    mustNotOwn: ['Altering authoritative user requirements'],
    expectedArtifacts: [{ name: 'debug_report.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Tester needs verified fixes for re-execution'],
    completionCriteria: ['Fixes applied to VFS files with workspace hash verification'],
  },
  Reviewer: {
    stageName: 'Reviewer',
    mustProduce: ['Evidence-grounded audit report (PASS/FAIL/BLOCKED)', 'review_report.md'],
    mustInspect: ['Requirements Registry', 'Queen Decisions', 'Stage Deliverables', 'test_report.md'],
    mayRecommend: ['Non-mandatory quality improvements clearly classified as RECOMMENDATION'],
    mustNotOwn: ['Designing replacement solutions', 'Rewriting expert deliverables'],
    expectedArtifacts: [{ name: 'review_report.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Queen / Final Gate need requirement compliance status'],
    completionCriteria: ['Every mandatory finding cites Requirement ID or Stage Contract rule'],
  },
  Security: {
    stageName: 'Security',
    mustProduce: ['Grounded security assessment', 'security_report.md'],
    mustInspect: ['workspace.manifest.json', 'architecture.md', 'Requirements Registry'],
    mayRecommend: ['Hardening measures labeled as RECOMMENDATION when not required by prompt'],
    mustNotOwn: ['Modifying business requirements'],
    expectedArtifacts: [{ name: 'security_report.md', kind: 'SPECIFICATION', required: true }],
    downstreamRequirements: ['Release Gate needs verified security status tied to current workspace hash'],
    completionCriteria: ['Workspace hash matches current VFS state; all risks cite concrete file/line evidence'],
  },
};

/**
 * Structured finding record produced after grounding a candidate issue against
 * the Requirement Traceability Matrix and Stage Deliverable Contracts.
 */
interface GroundedValidationFinding {
  findingCode: string;
  classification: V2FindingClassification;
  requirementOrRule: string;
  exactSource: string;
  evidenceLocation: string;
  expectedCondition: string;
  actualCondition: string;
  impact: string;
  responsibleAgent: string;
  requiredCorrection: string;
  acceptanceCriteria: string;
  isMandatory: boolean;
  downgradedFromViolation: boolean;
}

/**
 * Heuristic patterns identifying common "conventional nice-to-have" features that must not
 * be enforced as mandatory violations unless explicitly requested in the user/requirement registry.
 */
const CONVENTIONAL_NON_REQUIREMENT_PATTERNS = [
  /\bmissing\s+(?:a\s+)?`?name`?\s+field\b|\buser\s+model\s+does\s+not\s+have\s+(?:a\s+)?`?name`?/i,
  /\bshipping\s+address(?:es)?\b/i,
  /\badmin\s+dashboard\b/i,
  /\border\s+history\b/i,
  /\bpayment\s+fields?\b/i,
  /\boptional\s+search\b/i,
  /\bdatabase\s+migrations?\b/i,
];

/**
 * Section 2, 2.2 & 2.3: Evaluates a candidate finding against authoritative requirements
 * and stage contracts. Prevents Requirement Inflation by downgrading ungrounded conventions
 * to RECOMMENDATION (non-blocking) instead of failing the stage.
 */
export async function evaluateFindingGrounding(params: {
  conversationId: string;
  stageName: string;
  artifactName: string;
  findingCode?: string;
  proposedClassification: V2FindingClassification;
  description: string;
  evidenceLocation: string;
  expectedCondition: string;
  actualCondition: string;
  impact: string;
  responsibleAgent: string;
  requiredCorrection: string;
  acceptanceCriteria: string;
  citedRequirementId?: string;
  citedStageRule?: string;
}): Promise<GroundedValidationFinding> {
  const {
    conversationId,
    stageName,
    description,
    citedRequirementId,
    citedStageRule,
    proposedClassification,
  } = params;

  const contract = STAGE_DELIVERABLE_CONTRACTS[stageName as StageName];
  const reqs = await prisma.requirementTraceItem.findMany({
    where: { conversationId },
  });

  // 1. Check whether an authoritative (EXPLICIT or DERIVED) requirement backs this finding
  const matchedReq = citedRequirementId
    ? reqs.find(
        (r) =>
          r.reqCode.toLowerCase() === citedRequirementId.toLowerCase() &&
          ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(r.category.toUpperCase())
      )
    : reqs.find(
        (r) =>
          ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(r.category.toUpperCase()) &&
          description.toLowerCase().includes(r.originalRequirement.toLowerCase().slice(0, 20))
      );

  // 2. Check whether an explicit stage contract rule backs this finding
  const hasContractRule = Boolean(
    citedStageRule &&
      (contract || STAGE_CONTRACTS[stageName as StageName])
  );

  // 3. Detect unrequested conventional bloat (name field, shipping address, admin dashboard, etc.)
  const looksConventionalBloat = CONVENTIONAL_NON_REQUIREMENT_PATTERNS.some((re) =>
    re.test(description) || re.test(params.expectedCondition)
  );
  const explicitKeywordMentionedInReqs = reqs.some((r) => {
    const kwMatch = description.match(/\b(name|shipping address|admin dashboard|order history|payment|search|migration)\b/i);
    if (!kwMatch) return false;
    return (
      ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(r.category.toUpperCase()) &&
      r.originalRequirement.toLowerCase().includes(kwMatch[1].toLowerCase())
    );
  });

  // Downgrade ungrounded or conventional-bloat findings to non-blocking RECOMMENDATION.
  const isSupportedMandatory =
    (Boolean(matchedReq) || hasContractRule || proposedClassification === 'SECURITY_RISK' || proposedClassification === 'TECHNICAL_INFEASIBILITY') &&
    (!looksConventionalBloat || explicitKeywordMentionedInReqs);

  const finalClassification: V2FindingClassification = isSupportedMandatory
    ? proposedClassification
    : 'RECOMMENDATION';

  return {
    findingCode: params.findingCode || `FND-${Date.now().toString(36).toUpperCase()}`,
    classification: finalClassification,
    requirementOrRule: matchedReq?.reqCode || citedStageRule || 'UNSUPPORTED_CONVENTION',
    exactSource: matchedReq ? `RequirementRegistry:${matchedReq.reqCode} (${matchedReq.originalSource})` : citedStageRule ? `StageContract:${stageName}` : 'Non-mandatory convention',
    evidenceLocation: params.evidenceLocation,
    expectedCondition: params.expectedCondition,
    actualCondition: params.actualCondition,
    impact: params.impact,
    responsibleAgent: params.responsibleAgent,
    requiredCorrection: params.requiredCorrection,
    acceptanceCriteria: params.acceptanceCriteria,
    isMandatory: finalClassification !== 'RECOMMENDATION',
    downgradedFromViolation: !isSupportedMandatory && proposedClassification !== 'RECOMMENDATION',
  };
}

/**
 * Section 6.2: Responsible agent runs deliverable completeness self-check BEFORE submitting.
 */
export function runStageSelfCheck(params: {
  stageName: StageName;
  content: string;
  availableArtifacts?: Record<string, string>;
}): { complete: boolean; missingItems: string[] } {
  const { stageName, content, availableArtifacts = {} } = params;
  const contract = STAGE_DELIVERABLE_CONTRACTS[stageName];
  const missingItems: string[] = [];

  if (!content || !content.trim()) {
    missingItems.push(`${stageName} deliverable content is empty.`);
    return { complete: false, missingItems };
  }

  if (stageName === 'Architect') {
    const parsed = parseArchitecture(content);
    if (parsed.parserErrors.length > 0) {
      missingItems.push(...parsed.parserErrors);
    }
  } else if (stageName === 'System' && !/###\s*No Backend Required/i.test(content)) {
    for (const heading of ['Database Design', 'Seed Data', 'API Endpoints']) {
      if (!new RegExp(`###\\s*${heading}`, 'i').test(content)) {
        missingItems.push(`Missing mandatory section "### ${heading}".`);
      }
    }
  }

  for (const exp of contract.expectedArtifacts) {
    if (exp.required && exp.kind === 'ACTUAL_FILE' && exp.name !== 'workspace.manifest.json' && exp.name !== 'test_report.md') {
      if (!availableArtifacts[exp.name] && !content.includes(exp.name)) {
        missingItems.push(`Missing required actual file artifact "${exp.name}".`);
      }
    }
  }

  return { complete: missingItems.length === 0, missingItems };
}

/**
 * Aggregated pass/fail and per-layer diagnostic breakdown from 4-layer pre-flight validation.
 */
interface FourLayerPreFlightResult {
  passed: boolean;
  layerResults: {
    layer1Structural: { passed: boolean; errors: string[] };
    layer2Requirement: { passed: boolean; errors: string[] };
    layer3Technical: { passed: boolean; errors: string[] };
    layer4Handoff: { passed: boolean; errors: string[] };
  };
  cachedFindingsReused: number;
  newFindingsRecorded: number;
  allErrors: string[];
}

/**
 * Section 7, 7.1 & 7.2: Runs 4-Layer Pre-Flight Validation before collective review,
 * AND caches findings per (stageName, artifactName, artifactVersion) so unchanged
 * findings are not repeatedly rediscovered on the same artifact version.
 */
export async function runFourLayerPreFlightValidation(params: {
  conversationId: string;
  pipelineRunId: string;
  stageName: StageName;
  artifactName: string;
  artifactVersion: number;
  candidateContent: string;
  contentHash: string;
  upstreamContext?: Record<string, string>;
  evidence?: any;
}): Promise<FourLayerPreFlightResult> {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    artifactName,
    artifactVersion,
    candidateContent,
    contentHash,
    upstreamContext = {},
    evidence,
  } = params;

  // Section 7.2: Check finding cache for same (artifactName, artifactVersion)
  const existingVersionFindings = await prisma.validationFindingRecord.findMany({
    where: { conversationId, stageName, artifactName, artifactVersion },
  });

  if (existingVersionFindings.length > 0) {
    const activeErrors = existingVersionFindings
      .filter((f) => f.isMandatory && !f.waivedAsFalsePositive && !f.resolved)
      .map((f) => `[${f.findingCode}] ${f.actualCondition}`);

    return {
      passed: activeErrors.length === 0,
      layerResults: {
        layer1Structural: { passed: activeErrors.length === 0, errors: activeErrors },
        layer2Requirement: { passed: true, errors: [] },
        layer3Technical: { passed: true, errors: [] },
        layer4Handoff: { passed: true, errors: [] },
      },
      cachedFindingsReused: existingVersionFindings.length,
      newFindingsRecorded: 0,
      allErrors: activeErrors,
    };
  }

  // Layer 1 + Stage Validation
  const stageCheck = await validateStageCandidate({
    conversationId,
    pipelineRunId,
    candidate: {
      stage: stageName,
      executionId: `preflight-${stageName}`,
      attempt: 1,
      content: candidateContent,
      contentHash,
      generatedAt: new Date(),
    },
    upstreamContext,
    evidence,
  });

  const layer1Errors: string[] = [];
  const layer2Errors: string[] = [];
  const layer3Errors: string[] = [];
  const layer4Errors: string[] = [];

  // Bucket flat validator errors into Layer 1 (structural), Layer 2 (requirement), or Layer 3 (technical).
  for (const err of stageCheck.errors) {
    if (/contradiction|requirement|auth/i.test(err)) {
      layer2Errors.push(err);
    } else if (/depends on|cycle|database|api|import|syntax|workspace hash/i.test(err)) {
      layer3Errors.push(err);
    } else {
      layer1Errors.push(err);
    }
  }

  // Layer 4: Handoff check
  if (!candidateContent.trim()) {
    layer4Errors.push(`Handoff Error: "${artifactName}" (v${artifactVersion}) produced by ${stageName} is empty.`);
  }

  const allErrors = [...layer1Errors, ...layer2Errors, ...layer3Errors, ...layer4Errors];
  let newRecorded = 0;

  for (let i = 0; i < allErrors.length; i++) {
    const err = allErrors[i];
    const code = `${stageName.slice(0, 3).toUpperCase()}-V${artifactVersion}-${String(i + 1).padStart(2, '0')}`;
    await prisma.validationFindingRecord
      .create({
        data: {
          conversationId,
          pipelineRunId,
          stageName,
          artifactName,
          artifactVersion,
          findingCode: code,
          classification: layer2Errors.includes(err)
            ? 'EXPLICIT_REQUIREMENT_VIOLATION'
            : layer3Errors.includes(err)
            ? 'DEPENDENCY_GAP'
            : 'STAGE_CONTRACT_VIOLATION',
          requirementOrRule: `StageContract:${stageName}`,
          exactSource: STAGE_CONTRACTS[stageName]?.outputArtifact?.contract || stageName,
          evidenceLocation: `${artifactName} v${artifactVersion}`,
          expectedCondition: `Valid ${artifactName} satisfying ${stageName} contract`,
          actualCondition: err,
          impact: `Blocks ${stageName} pre-flight handoff`,
          responsibleAgent: stageName,
          requiredCorrection: `Resolve: ${err}`,
          acceptanceCriteria: `Deterministic revalidation of ${artifactName} passes cleanly`,
          isMandatory: true,
        },
      })
      .catch(() => {});
    newRecorded++;
  }

  return {
    passed: allErrors.length === 0,
    layerResults: {
      layer1Structural: { passed: layer1Errors.length === 0, errors: layer1Errors },
      layer2Requirement: { passed: layer2Errors.length === 0, errors: layer2Errors },
      layer3Technical: { passed: layer3Errors.length === 0, errors: layer3Errors },
      layer4Handoff: { passed: layer4Errors.length === 0, errors: layer4Errors },
    },
    cachedFindingsReused: 0,
    newFindingsRecorded: newRecorded,
    allErrors,
  };
}

/**
 * Section 4.5 (Validator False-Positive Protection):
 * When the responsible agent contests a validator finding with evidence, rechecks Requirement Registry + Stage Contract + Artifact.
 * If neither authoritative requirement nor stage contract supports the rule, waives it as VALIDATOR_FALSE_POSITIVE
 * without forcing modification to the correct artifact.
 */
export async function challengeValidatorFindingAsFalsePositive(params: {
  conversationId: string;
  stageName: StageName;
  artifactName: string;
  artifactVersion: number;
  findingCode: string;
  agentEvidence: string;
  actingAgent: string;
}) {
  const { conversationId, stageName, artifactName, artifactVersion, findingCode, agentEvidence, actingAgent } = params;

  const finding = await prisma.validationFindingRecord.findFirst({
    where: { conversationId, stageName, artifactName, artifactVersion, findingCode },
  });
  if (!finding) {
    throw new Error(`Finding ${findingCode} not found for ${artifactName} v${artifactVersion}.`);
  }

  const reqs = await prisma.requirementTraceItem.findMany({ where: { conversationId } });
  const explicitMatch = reqs.some(
    (r) =>
      ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(r.category.toUpperCase()) &&
      (finding.requirementOrRule === r.reqCode ||
        finding.actualCondition.toLowerCase().includes(r.originalRequirement.toLowerCase().slice(0, 18)))
  );

  const stageContract = STAGE_CONTRACTS[stageName];
  const isOfficialHeadingRule =
    stageContract?.outputArtifact?.requiredHeadings?.some((h) =>
      finding.actualCondition.toLowerCase().includes(h.toLowerCase())
    ) || false;

  const isFalsePositive = !explicitMatch && !isOfficialHeadingRule;

  if (isFalsePositive) {
    const updated = await prisma.validationFindingRecord.update({
      where: { id: finding.id },
      data: {
        waivedAsFalsePositive: true,
        isMandatory: false,
        classification: 'RECOMMENDATION',
        resolved: true,
        waiverReason: `VALIDATOR_FALSE_POSITIVE verified (${actingAgent} evidence: ${agentEvidence}). No authoritative requirement or stage contract supports mandatory enforcement.`,
      },
    });
    return {
      isFalsePositive: true,
      finding: updated,
      action: 'VALIDATOR_RULE_WAIVED_AND_ARTIFACT_PRESERVED',
    };
  }

  return {
    isFalsePositive: false,
    finding,
    action: 'RULE_CONFIRMED_MANDATORY',
  };
}

/**
 * Section 10: Enforces Reviewer Integrity rules.
 * Reviewer cannot invent requirements, assign itself correction ownership, or redesign solutions.
 */
export function validateReviewerFindingsIntegrity(params: {
  findings: Array<{
    reqCode?: string;
    stageRule?: string;
    description: string;
    evidence: string;
    assignedOwner?: string;
  }>;
}) {
  const validFindings: typeof params.findings = [];
  const rejectedViolations: string[] = [];

  for (const f of params.findings) {
    if (!f.reqCode && !f.stageRule) {
      rejectedViolations.push(
        `Reviewer Integrity Violation: Finding "${f.description}" lacks authoritative Requirement ID or Stage Contract Rule.`
      );
      continue;
    }
    if (!f.evidence || !f.evidence.trim()) {
      rejectedViolations.push(
        `Reviewer Integrity Violation: Finding "${f.description}" lacks reproducible evidence.`
      );
      continue;
    }
    if (f.assignedOwner === 'Reviewer') {
      rejectedViolations.push(
        `Reviewer Integrity Violation: Reviewer cannot assign itself ownership of correction "${f.description}".`
      );
      continue;
    }
    if (/\b(?:rewrite\s+the\s+deliverable|i\s+have\s+updated|replace\s+architecture\s+with)\b/i.test(f.description)) {
      rejectedViolations.push(
        `Reviewer Integrity Violation: Reviewer cannot redesign or rewrite another specialist's deliverable.`
      );
      continue;
    }
    validFindings.push(f);
  }

  return {
    valid: rejectedViolations.length === 0,
    validFindings,
    rejectedViolations,
  };
}
