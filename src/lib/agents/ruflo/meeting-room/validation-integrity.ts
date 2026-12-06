import crypto from 'crypto';
import { prisma } from '../../../db';
import { parseArchitecture } from '../architecture-parser';
import { classifyAuthenticationScope } from '../auth-scoping';
import { ARCHITECT_SCHEMA, AUTHORITATIVE_REQUIREMENT_SOURCES } from '../contracts/schemas/architect';
import { STAGE_CONTRACTS } from '../contracts/registry';

export type ValidationFailureCategory =
  | 'REQUIREMENT_VIOLATION'
  | 'ARTIFACT_STRUCTURE_VIOLATION'
  | 'PARSER_DEFECT'
  | 'CONTRACT_DEFECT'
  | 'REQUIREMENT_AMBIGUITY'
  | 'REGRESSION';

export type CorrectionTarget =
  | 'ARTIFACT'
  | 'AGENT_INSTRUCTIONS'
  | 'ARTIFACT_SCHEMA'
  | 'PARSER'
  | 'VALIDATION_CONTRACT'
  | 'UPSTREAM_REQUIREMENTS'
  | 'HUMAN_CLARIFICATION';

export interface FailureClassification {
  error: string;
  category: ValidationFailureCategory;
  ruleId: string;
  authoritativeSource: string;
  evidence: string;
  recommendedFixTarget: CorrectionTarget;
  blocksBlindRetry: boolean;
}

export interface OwnedFilesInvestigationReport {
  moduleName: string;
  definedIn: string;
  isExplicitInArchitectContract: boolean;
  isMandatoryForAllDeclaredModules: boolean;
  equivalentFormattingPresentInRaw: boolean;
  parserDefectDetected: boolean;
  requiredByUpstreamRequirements: boolean;
  legitimateCandidateFiles: string[];
  recommendedCategory: ValidationFailureCategory;
  recommendedTarget: CorrectionTarget;
  explanation: string;
}

export type DependencyCheckId =
  | 'requirements_alignment'
  | 'document_schema'
  | 'parser_consistency'
  | 'module_ownership'
  | 'downstream_compatibility';

export type DependencyCheckStatus =
  | 'PASSED'
  | 'FAILED'
  | 'BLOCKED_BY_DEPENDENCY'
  | 'PRESERVED';

export interface ValidationDependencyNodeState {
  id: DependencyCheckId;
  dependsOn: DependencyCheckId[];
  status: DependencyCheckStatus;
  rerunTriggered: boolean;
  errors: string[];
  reason?: string;
}

export interface ValidationDependencyEvaluation {
  nodes: Record<DependencyCheckId, ValidationDependencyNodeState>;
  blockedChecks: DependencyCheckId[];
  preservedChecks: DependencyCheckId[];
  rerunChecks: DependencyCheckId[];
}

export interface CosmeticFixCheckResult {
  allowed: boolean;
  violations: string[];
  blockedReason?: string;
}

const VALIDATION_DEPENDENCY_ORDER: Array<{
  id: DependencyCheckId;
  dependsOn: DependencyCheckId[];
  affectedBySections: string[];
}> = [
  { id: 'requirements_alignment', dependsOn: [], affectedBySections: ['Tech Stack', 'Modules'] },
  {
    id: 'document_schema',
    dependsOn: [],
    affectedBySections: ['Tech Stack', 'Project Folder Structure', 'Project Files', 'Modules', 'Conventions'],
  },
  {
    id: 'parser_consistency',
    dependsOn: ['document_schema'],
    affectedBySections: ['Project Folder Structure', 'Project Files', 'Modules'],
  },
  {
    id: 'module_ownership',
    dependsOn: ['document_schema', 'parser_consistency'],
    affectedBySections: ['Project Folder Structure', 'Project Files', 'Modules'],
  },
  {
    id: 'downstream_compatibility',
    dependsOn: ['requirements_alignment', 'module_ownership'],
    affectedBySections: ['Tech Stack', 'Project Folder Structure', 'Project Files', 'Modules', 'Conventions'],
  },
];

function extractModuleRawBlock(content: string, moduleName: string): string {
  const escaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const modHeaderRe = new RegExp(`(?:^|\\n)(?:#{2,4}\\s+|[-*]\\s+|\\d+\\.\\s+)?(?:\\*\\*)?${escaped}(?:\\*\\*)?\\s*:?\\s*\\n([\\s\\S]*?)(?=\\n(?:#{2,4}\\s+|[-*]\\s*\\*\\*|\\d+\\.\\s*\\*\\*|\\*\\*[^*\\n]+\\*\\*|###)|$)`, 'i');
  const match = content.match(modHeaderRe);
  return match ? match[0] : '';
}

function mapErrorToDependencyNode(error: string): DependencyCheckId {
  const lower = error.toLowerCase();
  if (/unknown module field|unexpected content in "### modules"|missing "-\s*(?:responsibility|owned files)"/i.test(lower)) {
    return 'parser_consistency';
  }
  if (/has no "- owned files:" entries|claimed by modules|not claimed by any module|absent from project folder structure|depends on|cycle|dynamic route segment|backend entry point/i.test(lower)) {
    return 'module_ownership';
  }
  if (/missing required "###|duplicate "###|out of order|is empty|project files inventory|missing "### modules"/i.test(lower)) {
    return 'document_schema';
  }
  if (/contradiction|specification contradiction|authentication.*(?:required|none)|topology|no backend required|requirement/i.test(lower)) {
    return 'requirements_alignment';
  }
  if (/parser error/i.test(lower)) {
    return 'parser_consistency';
  }
  return 'downstream_compatibility';
}

/**
 * Investigates "Module X has no '- Owned Files:' entries" across all 8 Section 4 questions
 * using the authoritative schema, raw document formatting, and upstream requirements.
 */
export function investigateOwnedFilesError(params: {
  moduleName: string;
  architectureContent: string;
  upstreamArtifacts?: Record<string, string>;
}): OwnedFilesInvestigationReport {
  const { moduleName, architectureContent, upstreamArtifacts = {} } = params;
  const parsed = parseArchitecture(architectureContent);
  const parsedModule = parsed.sections.modules.find(
    (m) => m.name.toLowerCase() === moduleName.toLowerCase()
  );

  const rawBlock = extractModuleRawBlock(architectureContent, moduleName);
  const hasBoldOrAltOwnedLabel = /(?:^|\n)\s*[-*]\s*(?:\*\*|__)?Owned\s+Files?(?:\*\*|__)?\s*:/im.test(rawBlock);
  const hasFilePathsInRawBlock = /[A-Za-z0-9_.\-/]+\.(?:ts|tsx|js|jsx|css|scss|html|json|prisma)\b/.test(rawBlock);
  const parserFailedDespiteEquivalentInfo =
    hasBoldOrAltOwnedLabel && hasFilePathsInRawBlock && (!parsedModule || parsedModule.ownedFiles.length === 0);

  const reqAndPlan = `${upstreamArtifacts['plan.md'] || ''}\n${upstreamArtifacts['requirements.md'] || ''}`;
  const isAuthModule = /auth/i.test(moduleName);
  const authRequiredInUpstream = isAuthModule
    ? classifyAuthenticationScope(reqAndPlan, 'upstream').scope === 'SERVER_AUTH_INFRASTRUCTURE'
    : true;

  const matchingTreeFiles = parsed.treeFiles.filter((f) => {
    const fl = f.toLowerCase();
    if (isAuthModule) {
      return /auth|session|login|middleware|jwt|user/i.test(fl);
    }
    const token = moduleName.toLowerCase().replace(/\s*module$/i, '').trim();
    return token.length > 2 && fl.includes(token);
  });

  let recommendedCategory: ValidationFailureCategory = 'ARTIFACT_STRUCTURE_VIOLATION';
  let recommendedTarget: CorrectionTarget = 'ARTIFACT';
  let explanation = `Module "${moduleName}" is required to own at least one legitimate file per ARCHITECT_SCHEMA.moduleContract.`;

  if (parserFailedDespiteEquivalentInfo) {
    recommendedCategory = 'PARSER_DEFECT';
    recommendedTarget = 'PARSER';
    explanation = `Raw architecture contains Owned Files formatting for "${moduleName}" with concrete files, but parser failed to extract them.`;
  } else if (isAuthModule && !authRequiredInUpstream) {
    recommendedCategory = 'REQUIREMENT_VIOLATION';
    recommendedTarget = 'ARTIFACT';
    explanation = `Upstream plan/requirements do NOT require server authentication; remove unrequested "${moduleName}" conceptual layer rather than inventing files.`;
  } else if (parsedModule?.hasOwnedFilesField && /^none$/i.test(parsedModule.rawOwnedFilesText || '')) {
    recommendedCategory = 'ARTIFACT_STRUCTURE_VIOLATION';
    recommendedTarget = 'ARTIFACT';
    explanation = `"${moduleName}" declared "- Owned Files: None", creating an empty conceptual layer. Either assign legitimate tree files (${matchingTreeFiles.join(', ') || 'none found'}) or merge responsibility into owning modules without fabricating files.`;
  }

  return {
    moduleName,
    definedIn: `${AUTHORITATIVE_REQUIREMENT_SOURCES.architectureStructure}.moduleContract (and Architect prompt ### Modules)`,
    isExplicitInArchitectContract: true,
    isMandatoryForAllDeclaredModules: ARCHITECT_SCHEMA.moduleContract.requiredFields.includes('Owned Files'),
    equivalentFormattingPresentInRaw: hasBoldOrAltOwnedLabel && hasFilePathsInRawBlock,
    parserDefectDetected: parserFailedDespiteEquivalentInfo,
    requiredByUpstreamRequirements: authRequiredInUpstream,
    legitimateCandidateFiles: matchingTreeFiles,
    recommendedCategory,
    recommendedTarget,
    explanation,
  };
}

/**
 * Evidence-based classification of every validation error into A–F (Section 3).
 */
export function classifyValidationFailures(params: {
  stageName: string;
  errors: string[];
  candidateContent: string;
  upstreamArtifacts?: Record<string, string>;
  previouslyPassedChecks?: DependencyCheckId[];
}): FailureClassification[] {
  const {
    stageName,
    errors,
    candidateContent,
    upstreamArtifacts = {},
    previouslyPassedChecks = [],
  } = params;

  const prevPassedSet = new Set<DependencyCheckId>(previouslyPassedChecks);
  const planText = upstreamArtifacts['plan.md'] || '';
  const reqText = upstreamArtifacts['requirements.md'] || '';

  return errors.map((error) => {
    const depNode = mapErrorToDependencyNode(error);
    const isRegression = prevPassedSet.has(depNode);
    const stageContract = STAGE_CONTRACTS[stageName as keyof typeof STAGE_CONTRACTS];
    const contractRef = stageName === 'Architect'
      ? 'ARCHITECT_SCHEMA'
      : stageContract
      ? `STAGE_CONTRACTS.${stageName}`
      : 'STAGE_VALIDATION';

    // 1. Parser Defect check: undocumented parser rule or rejected valid schema format
    const unknownFieldMatch = error.match(/unknown module field\s*"([^"]+)"/i);
    if (unknownFieldMatch) {
      const normalizedField = unknownFieldMatch[1].replace(/[*_`:]/g, '').trim().toLowerCase();
      const documentedFields = new Set([
        'responsibility',
        'owned file',
        'owned files',
        'depends on',
        'supports feature',
        'supports features',
      ]);
      if (documentedFields.has(normalizedField)) {
        return {
          error,
          category: 'PARSER_DEFECT',
          ruleId: 'PARSER_FORMAT_REJECTION',
          authoritativeSource: contractRef,
          evidence: `Documented ARCHITECT_SCHEMA module field "${unknownFieldMatch[1]}" was rejected by parser formatting rules.`,
          recommendedFixTarget: 'PARSER',
          blocksBlindRetry: true,
        };
      }
    }

    if (/has no "- Owned Files:" entries/i.test(error)) {
      const modMatch = error.match(/Module "([^"]+)"/i);
      if (stageName === 'Architect' && modMatch) {
        const inv = investigateOwnedFilesError({
          moduleName: modMatch[1],
          architectureContent: candidateContent,
          upstreamArtifacts,
        });
        if (inv.parserDefectDetected) {
          return {
            error,
            category: 'PARSER_DEFECT',
            ruleId: 'PARSER_FORMAT_REJECTION',
            authoritativeSource: contractRef,
            evidence: inv.explanation,
            recommendedFixTarget: 'PARSER',
            blocksBlindRetry: true,
          };
        }
      }
    }

    if (/undocumented parser expectation|unsupported format|parser mismatch/i.test(error)) {
      return {
        error,
        category: 'PARSER_DEFECT',
        ruleId: 'UNDOCUMENTED_PARSER_EXPECTATION',
        authoritativeSource: contractRef,
        evidence: `Validator/parser error "${error}" is not grounded in ${contractRef}.`,
        recommendedFixTarget: 'PARSER',
        blocksBlindRetry: true,
      };
    }

    // 2. Contract / Schema mismatch defect (e.g. validator rejected optional field)
    if (
      /missing\s+"-\s*(?:Depends On|Supports Features):"/i.test(error) &&
      stageName === 'Architect'
    ) {
      return {
        error,
        category: 'CONTRACT_DEFECT',
        ruleId: 'OPTIONAL_FIELD_REJECTED',
        authoritativeSource: 'ARCHITECT_SCHEMA.moduleContract.optionalFields',
        evidence: `ARCHITECT_SCHEMA marks Depends On and Supports Features as optional, but validator raised: ${error}`,
        recommendedFixTarget: 'VALIDATION_CONTRACT',
        blocksBlindRetry: true,
      };
    }

    if (/contract defect|validator.*disagree/i.test(error)) {
      return {
        error,
        category: 'CONTRACT_DEFECT',
        ruleId: 'CONTRACT_VALIDATOR_DISAGREEMENT',
        authoritativeSource: contractRef,
        evidence: error,
        recommendedFixTarget: 'VALIDATION_CONTRACT',
        blocksBlindRetry: true,
      };
    }

    // 3. Regression check (previously passing check failed after an edit)
    if (isRegression) {
      return {
        error,
        category: 'REGRESSION',
        ruleId: `REGRESSION_${depNode.toUpperCase()}`,
        authoritativeSource: `Prior passed validation node "${depNode}"`,
        evidence: `Validation node "${depNode}" had previously PASSED on an earlier revision and failed after recent changes: ${error}`,
        recommendedFixTarget: 'ARTIFACT',
        blocksBlindRetry: false,
      };
    }

    // 4. Requirement ambiguity / upstream spec conflict
    if (/authentication contradiction|specification contradiction/i.test(error)) {
      const planScope = classifyAuthenticationScope(planText, 'plan.md').scope;
      const reqScope = classifyAuthenticationScope(reqText, 'requirements.md').scope;
      const upstreamConflicts =
        (planScope === 'NONE' && reqScope === 'SERVER_AUTH_INFRASTRUCTURE') ||
        (reqScope === 'NONE' && planScope === 'SERVER_AUTH_INFRASTRUCTURE') ||
        /ambiguous|unclear|conflicting upstream/i.test(error);

      if (upstreamConflicts) {
        return {
          error,
          category: 'REQUIREMENT_AMBIGUITY',
          ruleId: 'UPSTREAM_REQUIREMENT_CONFLICT',
          authoritativeSource: AUTHORITATIVE_REQUIREMENT_SOURCES.authentication.join(', '),
          evidence: `Upstream specifications conflict (plan.md=${planScope}, requirements.md=${reqScope}): ${error}`,
          recommendedFixTarget: 'HUMAN_CLARIFICATION',
          blocksBlindRetry: true,
        };
      }

      return {
        error,
        category: 'REQUIREMENT_VIOLATION',
        ruleId: 'UPSTREAM_REQUIREMENT_VIOLATION',
        authoritativeSource: AUTHORITATIVE_REQUIREMENT_SOURCES.authentication.join(', '),
        evidence: `Stage artifact contradicts authoritative upstream requirement (plan.md=${planScope}, requirements.md=${reqScope}): ${error}`,
        recommendedFixTarget: 'ARTIFACT',
        blocksBlindRetry: false,
      };
    }

    if (/absent from architecture project files|backend topology contradiction|requirement/i.test(error)) {
      return {
        error,
        category: 'REQUIREMENT_VIOLATION',
        ruleId: 'UPSTREAM_CONTRACT_VIOLATION',
        authoritativeSource: 'plan.md & requirements.md',
        evidence: error,
        recommendedFixTarget: 'ARTIFACT',
        blocksBlindRetry: false,
      };
    }

    // 5. Default: documented artifact schema / structure violation
    return {
      error,
      category: 'ARTIFACT_STRUCTURE_VIOLATION',
      ruleId: `SCHEMA_${depNode.toUpperCase()}`,
      authoritativeSource: contractRef,
      evidence: `Violates documented ${contractRef} structural rule: ${error}`,
      recommendedFixTarget: 'ARTIFACT',
      blocksBlindRetry: false,
    };
  });
}

/**
 * Computes changed markdown sections (`### Heading`) between two artifact revisions.
 */
export function computeChangedSections(previousContent: string, nextContent: string): string[] {
  const extractMap = (doc: string): Map<string, string> => {
    const map = new Map<string, string>();
    const sections = doc.replace(/\r\n/g, '\n').split(/^###\s+/m);
    for (const s of sections) {
      if (!s.trim()) continue;
      const firstNewline = s.indexOf('\n');
      const heading = (firstNewline === -1 ? s : s.slice(0, firstNewline)).trim();
      const body = firstNewline === -1 ? '' : s.slice(firstNewline + 1).trim();
      map.set(heading, body);
    }
    return map;
  };

  const prev = extractMap(previousContent || '');
  const next = extractMap(nextContent || '');
  const allHeadings = new Set([...prev.keys(), ...next.keys()]);
  const changed: string[] = [];
  for (const h of allHeadings) {
    if (prev.get(h) !== next.get(h)) {
      changed.push(h);
    }
  }
  return changed;
}

/**
 * Prevents cascading validation failures by organizing checks into a dependency DAG (Section 6).
 * Preserves unaffected previously-passed checks and blocks dependents of failed upstream tiers.
 */
export function evaluateValidationDependencies(params: {
  errors: string[];
  changedSections?: string[];
  previousStatus?: Partial<Record<DependencyCheckId, DependencyCheckStatus>>;
}): ValidationDependencyEvaluation {
  const { errors, changedSections, previousStatus = {} } = params;
  const errorsByNode = new Map<DependencyCheckId, string[]>();
  for (const node of VALIDATION_DEPENDENCY_ORDER) {
    errorsByNode.set(node.id, []);
  }
  for (const err of errors) {
    const nodeId = mapErrorToDependencyNode(err);
    errorsByNode.get(nodeId)!.push(err);
  }

  const nodes = {} as Record<DependencyCheckId, ValidationDependencyNodeState>;
  const blockedChecks: DependencyCheckId[] = [];
  const preservedChecks: DependencyCheckId[] = [];
  const rerunChecks: DependencyCheckId[] = [];

  for (const def of VALIDATION_DEPENDENCY_ORDER) {
    const nodeErrors = errorsByNode.get(def.id) || [];
    const failedDeps = def.dependsOn.filter(
      (depId) => nodes[depId].status === 'FAILED' || nodes[depId].status === 'BLOCKED_BY_DEPENDENCY'
    );

    if (failedDeps.length > 0 && nodeErrors.length === 0) {
      nodes[def.id] = {
        id: def.id,
        dependsOn: def.dependsOn,
        status: 'BLOCKED_BY_DEPENDENCY',
        rerunTriggered: false,
        errors: [],
        reason: `Skipped/blocked because upstream dependency failed: ${failedDeps.join(', ')}`,
      };
      blockedChecks.push(def.id);
      continue;
    }

    const touchedByDiff =
      !changedSections ||
      changedSections.length === 0 ||
      def.affectedBySections.some((sec) =>
        changedSections.some((c) => c.toLowerCase().includes(sec.toLowerCase()))
      ) ||
      def.dependsOn.some((depId) => nodes[depId].rerunTriggered);

    if (nodeErrors.length > 0) {
      nodes[def.id] = {
        id: def.id,
        dependsOn: def.dependsOn,
        status: 'FAILED',
        rerunTriggered: true,
        errors: nodeErrors,
      };
      rerunChecks.push(def.id);
    } else if (previousStatus[def.id] === 'PASSED' && !touchedByDiff) {
      nodes[def.id] = {
        id: def.id,
        dependsOn: def.dependsOn,
        status: 'PRESERVED',
        rerunTriggered: false,
        errors: [],
        reason: 'Unaffected by revision diff; prior PASS preserved.',
      };
      preservedChecks.push(def.id);
    } else {
      nodes[def.id] = {
        id: def.id,
        dependsOn: def.dependsOn,
        status: 'PASSED',
        rerunTriggered: true,
        errors: [],
      };
      rerunChecks.push(def.id);
    }
  }

  return {
    nodes,
    blockedChecks,
    preservedChecks,
    rerunChecks,
  };
}

/**
 * Enforces Section 8 (No Cosmetic Fixes):
 * Rejects placeholder Owned Files, fabricated files, silently deleted required modules, or no-op retries.
 */
export function validateProposedCorrectionNoCosmeticFix(params: {
  stageName: string;
  previousContent: string;
  revisedContent: string;
  upstreamArtifacts?: Record<string, string>;
}): CosmeticFixCheckResult {
  const { stageName, previousContent, revisedContent, upstreamArtifacts = {} } = params;
  const violations: string[] = [];

  if ((previousContent || '').trim() === (revisedContent || '').trim()) {
    violations.push('No-op retry blocked: revised artifact is byte-identical to previous failed artifact.');
  }

  if (stageName === 'Architect') {
    const prevParsed = parseArchitecture(previousContent || '');
    const nextParsed = parseArchitecture(revisedContent || '');

    // 1. Block empty placeholder Owned Files or fake placeholder filenames
    for (const mod of nextParsed.sections.modules) {
      if (mod.hasOwnedFilesField && /^none|tbd|placeholder|todo|n\/a$/i.test(mod.rawOwnedFilesText || '')) {
        violations.push(
          `Cosmetic fix prohibited: Module "${mod.name}" uses empty placeholder Owned Files ("${mod.rawOwnedFilesText}").`
        );
      }
      for (const file of mod.ownedFiles) {
        if (/(?:placeholder|dummy|fake|todo|temp)\./i.test(file)) {
          violations.push(
            `Cosmetic fix prohibited: Module "${mod.name}" invented placeholder filename "${file}".`
          );
        }
      }
    }

    // 2. Block removing required Authentication Module when upstream still mandates server auth
    const prevHadAuthMod = prevParsed.sections.modules.some((m) => /auth/i.test(m.name));
    const nextHasAuthMod = nextParsed.sections.modules.some((m) => /auth/i.test(m.name));
    const upstreamReq = `${upstreamArtifacts['plan.md'] || ''}\n${upstreamArtifacts['requirements.md'] || ''}`;
    const requiresServerAuth =
      classifyAuthenticationScope(upstreamReq, 'upstream').scope === 'SERVER_AUTH_INFRASTRUCTURE';

    if (prevHadAuthMod && !nextHasAuthMod && requiresServerAuth) {
      violations.push(
        'Cosmetic fix prohibited: Removed "Authentication Module" solely to avoid Owned Files validation while upstream requirements still mandate authentication.'
      );
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    blockedReason: violations[0],
  };
}

/**
 * Persists an auditable ArtifactRevision entry (Section 7) tracking version, diff, pre/post errors,
 * classifications, corrective decision ID, responsible agent, and verification evidence.
 */
export async function recordArtifactRevision(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  artifactName: string;
  content: string;
  previousContent?: string;
  errorsBefore?: string[];
  errorsAfter?: string[];
  classifications?: FailureClassification[];
  dependencyStatus?: ValidationDependencyEvaluation;
  decisionId?: string;
  resolutionId?: string;
  responsibleAgent: string;
  verificationEvidence?: string;
  noOpChange?: boolean;
  cosmeticFixBlocked?: boolean;
}) {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    artifactName,
    content,
    previousContent,
    errorsBefore = [],
    errorsAfter = [],
    classifications = [],
    dependencyStatus,
    decisionId,
    resolutionId,
    responsibleAgent,
    verificationEvidence,
    noOpChange = false,
    cosmeticFixBlocked = false,
  } = params;

  const contentHash = crypto.createHash('sha256').update(content || '').digest('hex');
  const previousContentHash = previousContent !== undefined
    ? crypto.createHash('sha256').update(previousContent).digest('hex')
    : null;

  const latest = await prisma.artifactRevision.findFirst({
    where: { conversationId, artifactName },
    orderBy: { version: 'desc' },
  });

  const nextVersion = latest ? latest.version + 1 : 1;
  const previousVersion = latest ? latest.version : null;
  const prevText = previousContent ?? latest?.content ?? '';
  const changedSections = prevText ? computeChangedSections(prevText, content) : [];
  const diffSummary =
    noOpChange || (latest && latest.contentHash === contentHash)
      ? 'No content changes from prior version'
      : changedSections.length > 0
      ? `Modified sections: ${changedSections.join(', ')}`
      : previousVersion === null
      ? 'Initial candidate revision'
      : 'Content modified';

  return prisma.artifactRevision.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      stageName,
      artifactName,
      version: nextVersion,
      previousVersion,
      contentHash,
      previousContentHash: previousContentHash || latest?.contentHash || null,
      content,
      changedSectionsJson: JSON.stringify(changedSections),
      contentDiffSummary: diffSummary,
      errorsBeforeJson: JSON.stringify(errorsBefore),
      errorsAfterJson: JSON.stringify(errorsAfter),
      classificationsJson: JSON.stringify(classifications),
      dependencyStatusJson: JSON.stringify(dependencyStatus || {}),
      decisionId: decisionId || null,
      resolutionId: resolutionId || null,
      responsibleAgent,
      verificationEvidence: verificationEvidence || null,
      noOpChange: Boolean(noOpChange || (latest && latest.contentHash === contentHash)),
      cosmeticFixBlocked,
    },
  });
}

export async function getArtifactRevisions(conversationId: string, artifactName?: string) {
  return prisma.artifactRevision.findMany({
    where: {
      conversationId,
      ...(artifactName ? { artifactName } : {}),
    },
    orderBy: { version: 'asc' },
  });
}

export interface CriticalIssueOwnershipRecord {
  incidentId: string;
  rootCause: string;
  participatingAgents: string[];
  resolutionOwner: string;
  decision: string;
  correctiveAction: string;
  verificationEvidence: string;
}

export interface UnsupportedClaimResult {
  valid: boolean;
  ungroundedClaims: string[];
  annotatedContent: string;
}

/**
 * Priority 5: Prevents agents from claiming proposed code is implemented, works, or passed tests
 * when files do not exist in VFS or no test runner has executed.
 */
export function checkUnsupportedClaims(params: {
  text: string;
  existingVfsFiles: string[];
  testsExecuted?: boolean;
  phase?: string;
}): UnsupportedClaimResult {
  const { text, existingVfsFiles, testsExecuted = false } = params;
  const vfsLower = new Set(
    existingVfsFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
  );
  const ungroundedClaims: string[] = [];

  // 1. Claims asserting code in a specific file path is implemented / works / verified
  const claimedCodeFileMatches = text.matchAll(
    /(?:(?:implemented|confirmed|verified|working|works|correctly\s+loads?|built|written)\s+(?:in|inside|within|by|that)?\s*[^.\n]*?`?((?:src|app|pages|server|lib)\/[A-Za-z0-9_.\-\/[\]]+\.(?:ts|tsx|js|jsx))`?|`?((?:src|app|pages|server|lib)\/[A-Za-z0-9_.\-\/[\]]+\.(?:ts|tsx|js|jsx))`?\s+(?:is\s+implemented|correctly\s+loads?|works|passed))/gi
  );

  for (const m of claimedCodeFileMatches) {
    const filePath = (m[1] || m[2] || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (filePath && !vfsLower.has(filePath)) {
      ungroundedClaims.push(
        `Ungrounded implementation claim referencing non-existent file "${filePath}" (present only as planned/proposed specification, not in VFS).`
      );
    }
  }

  // 2. Claims asserting runtime JWT / auth implementation works when zero source files exist
  const hasAnyCodeInVfs = existingVfsFiles.some((f) => /\.(?:ts|tsx|js|jsx)$/i.test(f));
  if (
    !hasAnyCodeInVfs &&
    /\b(?:confirmed\s+that|is\s+implemented|verified\s+that)\b[^.\n]*(?:jwt|auth|endpoint|route|handler|secret\s+loading|code\s+works)/i.test(
      text
    )
  ) {
    ungroundedClaims.push(
      'Ungrounded implementation claim: asserted runtime code is implemented/working while zero code files exist in workspace VFS.'
    );
  }

  // 3. Claims asserting tests executed/passed when testsExecuted === false
  if (
    !testsExecuted &&
    /\b(?:all\s+tests\s+passed|tests?\s+(?:executed|passed)\s+successfully|runtime\s+verified\s+working)\b/i.test(text)
  ) {
    ungroundedClaims.push(
      'Ungrounded test claim: asserted executed test pass when no test runner has executed.'
    );
  }

  const annotatedContent =
    ungroundedClaims.length > 0
      ? `[UNVERIFIED / PROPOSED-ONLY SPEC NOTE — ${ungroundedClaims[0]}]\n${text}`
      : text;

  return {
    valid: ungroundedClaims.length === 0,
    ungroundedClaims,
    annotatedContent,
  };
}
