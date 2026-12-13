import { prisma } from '../../../db';

export type AuthoritativeRequirementCategory =
  | 'EXPLICIT'
  | 'DERIVED'
  | 'ASSUMPTION'
  | 'RECOMMENDATION'
  | 'OPTIONAL'
  | 'DEFERRED';

export type RequirementSourceTier =
  | 'LATEST_USER_INSTRUCTION'
  | 'USER_PROMPT'
  | 'QUEEN_DECISION'
  | 'REQUIREMENTS_ARTIFACT'
  | 'PLAN_ARTIFACT'
  | 'ARCHITECTURE_CONTRACT'
  | 'AGENT_RECOMMENDATION';

/**
 * Section 1.2: Authoritative source hierarchy (1 = highest authority, 7 = lowest).
 */
export const REQUIREMENT_SOURCE_PRECEDENCE: Record<RequirementSourceTier, number> = {
  LATEST_USER_INSTRUCTION: 1,
  USER_PROMPT: 2,
  QUEEN_DECISION: 3,
  REQUIREMENTS_ARTIFACT: 4,
  PLAN_ARTIFACT: 5,
  ARCHITECTURE_CONTRACT: 6,
  AGENT_RECOMMENDATION: 7,
};

const SOURCE_ALIAS_MAP: Record<string, RequirementSourceTier> = {
  LATEST_USER_INSTRUCTION: 'LATEST_USER_INSTRUCTION',
  USER_CHANGE_REQUEST: 'LATEST_USER_INSTRUCTION',
  USER_PROMPT: 'USER_PROMPT',
  ORIGINAL_USER_PROMPT: 'USER_PROMPT',
  QUEEN_DECISION: 'QUEEN_DECISION',
  'requirements.md': 'REQUIREMENTS_ARTIFACT',
  REQUIREMENTS_ARTIFACT: 'REQUIREMENTS_ARTIFACT',
  'plan.md': 'PLAN_ARTIFACT',
  PLAN_ARTIFACT: 'PLAN_ARTIFACT',
  'architecture.md': 'ARCHITECTURE_CONTRACT',
  'backend_spec.md': 'ARCHITECTURE_CONTRACT',
  'blueprint.md': 'ARCHITECTURE_CONTRACT',
  ARCHITECTURE_CONTRACT: 'ARCHITECTURE_CONTRACT',
  AGENT_RECOMMENDATION: 'AGENT_RECOMMENDATION',
  AGENT_ASSUMPTION: 'AGENT_RECOMMENDATION',
};

const CATEGORY_ALIAS_MAP: Record<string, AuthoritativeRequirementCategory> = {
  EXPLICIT: 'EXPLICIT',
  EXPLICIT_USER: 'EXPLICIT',
  DERIVED: 'DERIVED',
  NECESSARY_TECHNICAL: 'DERIVED',
  ASSUMPTION: 'ASSUMPTION',
  RECOMMENDATION: 'RECOMMENDATION',
  OPTIONAL: 'OPTIONAL',
  OPTIONAL_ENHANCEMENT: 'OPTIONAL',
  DEFERRED: 'DEFERRED',
};

export function normalizeSourceTier(source: string): RequirementSourceTier {
  const key = (source || '').trim();
  return SOURCE_ALIAS_MAP[key] || SOURCE_ALIAS_MAP[key.toUpperCase()] || 'AGENT_RECOMMENDATION';
}

export function normalizeRequirementCategory(category: string): AuthoritativeRequirementCategory {
  const key = (category || '').trim().toUpperCase();
  return CATEGORY_ALIAS_MAP[key] || 'ASSUMPTION';
}

export function getSourcePrecedenceRank(source: string): number {
  return REQUIREMENT_SOURCE_PRECEDENCE[normalizeSourceTier(source)];
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface RegisterRequirementParams {
  conversationId: string;
  pipelineRunId?: string;
  reqCode?: string;
  source: RequirementSourceTier | string;
  exactText: string;
  normalizedInterpretation?: string;
  category: AuthoritativeRequirementCategory | string;
  priority?: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  acceptanceCriteria?: string;
  responsibleAgent?: string;
  relatedArtifacts?: string[];
  verificationMethod?: string;
  status?: 'NOT_ANALYSED' | 'UNDER_DISCUSSION' | 'APPROVED' | 'IMPLEMENTED' | 'VERIFIED' | 'FAILED' | 'DEFERRED';
  lockOnApprove?: boolean;
}

/**
 * Section 1 & 1.1: Registers or updates an authoritative requirement while preventing:
 * - Silent conversion of ASSUMPTION / RECOMMENDATION / OPTIONAL into EXPLICIT.
 * - Silent downstream override of a higher-precedence or locked approved requirement.
 */
export async function registerAuthoritativeRequirement(params: RegisterRequirementParams) {
  const {
    conversationId,
    pipelineRunId,
    source,
    exactText,
    normalizedInterpretation,
    category,
    priority = 'HIGH',
    acceptanceCriteria = '',
    responsibleAgent = 'Queen',
    relatedArtifacts = [],
    verificationMethod = 'Contract + Executed Verification',
    status = 'NOT_ANALYSED',
    lockOnApprove = false,
  } = params;

  const sourceTier = normalizeSourceTier(source);
  const normCategory = normalizeRequirementCategory(category);

  // Guard 1.1: Non-authoritative sources (downstream specs / agent recommendations) cannot create EXPLICIT requirements
  if (
    normCategory === 'EXPLICIT' &&
    getSourcePrecedenceRank(sourceTier) > REQUIREMENT_SOURCE_PRECEDENCE.QUEEN_DECISION
  ) {
    throw new Error(
      `Requirement Integrity Error: Source "${sourceTier}" cannot declare an EXPLICIT requirement (only explicit user prompt, user instruction, or Queen-approved requirement decision can).`
    );
  }

  let reqCode = params.reqCode;
  if (!reqCode) {
    const count = await prisma.requirementTraceItem.count({ where: { conversationId } });
    reqCode = `R-${String(count + 1).padStart(2, '0')}`;
  }

  const existing = await prisma.requirementTraceItem.findUnique({
    where: { conversationId_reqCode: { conversationId, reqCode } },
  });

  if (existing) {
    const existingCategory = normalizeRequirementCategory(existing.category);
    const existingRank = getSourcePrecedenceRank(existing.originalSource);
    const incomingRank = getSourcePrecedenceRank(sourceTier);

    // Guard 1.1: Prevent silently promoting ASSUMPTION / RECOMMENDATION / OPTIONAL -> EXPLICIT
    if (
      ['ASSUMPTION', 'RECOMMENDATION', 'OPTIONAL'].includes(existingCategory) &&
      normCategory === 'EXPLICIT' &&
      incomingRank > REQUIREMENT_SOURCE_PRECEDENCE.QUEEN_DECISION
    ) {
      throw new Error(
        `Requirement Inflation Blocked: Cannot silently promote ${existingCategory} requirement ${reqCode} to EXPLICIT without Queen/user approval.`
      );
    }

    // Guard 1.3: Locked approved requirements cannot silently change
    if (existing.isLocked || existing.status === 'APPROVED') {
      throw new Error(
        `Requirement Change Control Violation: Requirement ${reqCode} (v${existing.version}) is APPROVED/LOCKED and cannot be silently modified. Submit a RequirementChangeRecord via proposeRequirementChange().`
      );
    }

    // Guard 1.2: Downstream source cannot silently override higher-precedence source
    if (incomingRank > existingRank) {
      throw new Error(
        `Source Hierarchy Violation: Downstream source "${sourceTier}" (rank ${incomingRank}) cannot override "${existing.originalSource}" (rank ${existingRank}) for ${reqCode}.`
      );
    }

    const history = safeParseJson<any[]>(existing.versionHistoryJson, []);
    history.push({
      version: existing.version,
      supersededAt: new Date().toISOString(),
      text: existing.originalRequirement,
      source: existing.originalSource,
      category: existing.category,
    });

    return prisma.requirementTraceItem.update({
      where: { id: existing.id },
      data: {
        originalSource: sourceTier,
        originalRequirement: exactText,
        interpretation: normalizedInterpretation || exactText,
        normalizedInterpretation: normalizedInterpretation || exactText,
        category: normCategory,
        priority,
        acceptanceCriteria: acceptanceCriteria || existing.acceptanceCriteria,
        responsibleAgent,
        relatedArtifactsJson: JSON.stringify(relatedArtifacts),
        verificationMethod,
        status,
        isLocked: lockOnApprove || status === 'APPROVED',
        version: existing.version + 1,
        versionHistoryJson: JSON.stringify(history),
      },
    });
  }

  return prisma.requirementTraceItem.create({
    data: {
      conversationId,
      pipelineRunId: pipelineRunId || null,
      reqCode,
      originalSource: sourceTier,
      originalRequirement: exactText,
      interpretation: normalizedInterpretation || exactText,
      normalizedInterpretation: normalizedInterpretation || exactText,
      priority,
      category: normCategory,
      acceptanceCriteria: acceptanceCriteria || `Verify "${exactText}" is implemented and tested.`,
      responsibleAgent,
      relatedArtifactsJson: JSON.stringify(relatedArtifacts),
      verificationMethod,
      status,
      isLocked: lockOnApprove || status === 'APPROVED',
      version: 1,
      versionHistoryJson: JSON.stringify([]),
    },
  });
}

/**
 * Section 1.3: Formal Requirement Change Control.
 * Approved requirements can ONLY change via RequirementChangeRecord approved by Queen (or explicit user).
 * Old version is marked superseded in versionHistoryJson so old & new versions never coexist as current.
 */
export async function proposeRequirementChange(params: {
  conversationId: string;
  reqCode: string;
  proposedRequirement: string;
  proposedInterpretation?: string;
  proposedCategory?: AuthoritativeRequirementCategory;
  reason: string;
  originatingActor: string;
  impactedArtifacts: string[];
  impactedStages: string[];
  queenDecision: 'APPROVED' | 'REJECTED' | 'DEFERRED';
  decidedBy: string;
  decisionRationale: string;
}) {
  const {
    conversationId,
    reqCode,
    proposedRequirement,
    proposedInterpretation,
    proposedCategory,
    reason,
    originatingActor,
    impactedArtifacts,
    impactedStages,
    queenDecision,
    decidedBy,
    decisionRationale,
  } = params;

  if (decidedBy !== 'Queen' && decidedBy !== 'Human') {
    throw new Error(
      `Authority Exception: Only Queen or Human may approve/decide requirement change for ${reqCode} (attempted by "${decidedBy}").`
    );
  }

  const existing = await prisma.requirementTraceItem.findUnique({
    where: { conversationId_reqCode: { conversationId, reqCode } },
  });
  if (!existing) {
    throw new Error(`Requirement ${reqCode} not found in Requirement Registry.`);
  }

  const nextVersion = queenDecision === 'APPROVED' ? existing.version + 1 : existing.version;

  const changeRecord = await prisma.requirementChangeRecord.create({
    data: {
      conversationId,
      reqCode,
      previousVersion: existing.version,
      newVersion: nextVersion,
      existingRequirement: existing.originalRequirement,
      proposedChange: proposedRequirement,
      reason,
      originatingActor,
      impactedArtifactsJson: JSON.stringify(impactedArtifacts),
      impactedStagesJson: JSON.stringify(impactedStages),
      queenDecision,
      decisionRationale,
    },
  });

  if (queenDecision !== 'APPROVED') {
    return { updatedRequirement: existing, changeRecord, supersededVersion: null };
  }

  const history = safeParseJson<any[]>(existing.versionHistoryJson, []);
  history.push({
    version: existing.version,
    status: 'SUPERSEDED',
    requirement: existing.originalRequirement,
    category: existing.category,
    supersededByVersion: nextVersion,
    changeRecordId: changeRecord.id,
    supersededAt: new Date().toISOString(),
  });

  const existingArtifacts = safeParseJson<string[]>(existing.relatedArtifactsJson, []);
  const mergedArtifacts = Array.from(new Set([...existingArtifacts, ...impactedArtifacts]));

  const updatedRequirement = await prisma.requirementTraceItem.update({
    where: { id: existing.id },
    data: {
      originalRequirement: proposedRequirement,
      interpretation: proposedInterpretation || proposedRequirement,
      normalizedInterpretation: proposedInterpretation || proposedRequirement,
      ...(proposedCategory ? { category: proposedCategory } : {}),
      relatedArtifactsJson: JSON.stringify(mergedArtifacts),
      version: nextVersion,
      isLocked: true,
      status: 'APPROVED',
      versionHistoryJson: JSON.stringify(history),
      complianceNotes: `Changed to v${nextVersion} per Queen/Human Change Record (${changeRecord.id}): ${decisionRationale}`,
    },
  });

  return {
    updatedRequirement,
    changeRecord,
    supersededVersion: existing.version,
  };
}

export interface SourceDocumentClaim {
  source: RequirementSourceTier | string;
  topic: string;
  value: string;
  evidence: string;
}

export interface SourceConflictResolutionResult {
  hasConflict: boolean;
  topic: string;
  conflictingClaims: SourceDocumentClaim[];
  resolutionType: 'NO_CONFLICT' | 'AUTHORITATIVE_HIERARCHY_APPLIED' | 'CONFLICT_REQUIRES_QUEEN';
  authoritativeClaim?: SourceDocumentClaim;
  overriddenClaims: SourceDocumentClaim[];
  explanation: string;
}

/**
 * Section 1.2: Detects conflicts across documents using the strict 7-tier Source Hierarchy.
 * Never picks arbitrarily or chooses whichever document is easiest to implement:
 * - Lower-tier downstream claims are cleanly overridden by strictly higher-tier authoritative sources.
 * - Same-tier conflicts or conflicts across high-authority documents without clear winner escalate to Queen.
 */
export function resolveRequirementSourceConflict(params: {
  topic: string;
  claims: SourceDocumentClaim[];
}): SourceConflictResolutionResult {
  const { topic, claims } = params;
  if (claims.length <= 1) {
    return {
      hasConflict: false,
      topic,
      conflictingClaims: [],
      resolutionType: 'NO_CONFLICT',
      authoritativeClaim: claims[0],
      overriddenClaims: [],
      explanation: 'Single or no claims provided.',
    };
  }

  const normalizedValues = new Set(claims.map((c) => c.value.trim().toLowerCase()));
  if (normalizedValues.size <= 1) {
    return {
      hasConflict: false,
      topic,
      conflictingClaims: [],
      resolutionType: 'NO_CONFLICT',
      authoritativeClaim: claims[0],
      overriddenClaims: [],
      explanation: `All sources agree on "${topic}": ${claims[0].value}.`,
    };
  }

  // Sort by strictest precedence rank ascending (1 = highest authority)
  const ranked = [...claims].sort(
    (a, b) => getSourcePrecedenceRank(a.source) - getSourcePrecedenceRank(b.source)
  );
  const topRank = getSourcePrecedenceRank(ranked[0].source);
  const topTierPeers = ranked.filter((c) => getSourcePrecedenceRank(c.source) === topRank);
  const distinctTopValues = new Set(topTierPeers.map((c) => c.value.trim().toLowerCase()));

  // Peer conflict at the highest present precedence rank -> MUST request Queen resolution
  if (distinctTopValues.size > 1) {
    return {
      hasConflict: true,
      topic,
      conflictingClaims: claims,
      resolutionType: 'CONFLICT_REQUIRES_QUEEN',
      overriddenClaims: [],
      explanation: `Authoritative conflict at tier rank ${topRank} for "${topic}": ${topTierPeers
        .map((c) => `${c.source}=${c.value}`)
        .join(' vs ')}. Escalating to Queen for binding resolution instead of arbitrary selection.`,
    };
  }

  const winner = ranked[0];
  const overridden = ranked.filter(
    (c) => c.value.trim().toLowerCase() !== winner.value.trim().toLowerCase()
  );

  return {
    hasConflict: true,
    topic,
    conflictingClaims: claims,
    resolutionType: 'AUTHORITATIVE_HIERARCHY_APPLIED',
    authoritativeClaim: winner,
    overriddenClaims: overridden,
    explanation: `Applied source hierarchy (${normalizeSourceTier(winner.source)} rank ${topRank} supersedes ${overridden
      .map((o) => `${normalizeSourceTier(o.source)} rank ${getSourcePrecedenceRank(o.source)}`)
      .join(', ')}): "${topic}" resolved to "${winner.value}".`,
  };
}
