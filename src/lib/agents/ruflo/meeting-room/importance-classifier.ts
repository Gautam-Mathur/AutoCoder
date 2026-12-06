export type CollaborationLevel =
  | 'LEVEL_1_ROUTINE'
  | 'LEVEL_2_CROSS_FUNCTIONAL'
  | 'LEVEL_3_COLLECTIVE';

export interface ImportanceEvaluationInput {
  stageName: string;
  targetFile?: string;
  artifactContent?: string;
  userPrompt?: string;
  dependentFileCount?: number;
  unresolvedErrorCount?: number;
  explicitEscalation?: boolean;
}

export interface ImportanceEvaluation {
  level: CollaborationLevel;
  score: number; // 0-100
  foundationalArtifact: boolean;
  requiresDraftReviewBeforeFinalization: boolean;
  recommendedAgents: string[];
  reasons: string[];
}

const FOUNDATIONAL_STAGE_ARTIFACTS = new Set([
  'Architect',
  'System',
  'Blueprinter',
]);

const CROSS_FUNCTIONAL_STAGES = new Set([
  'Planner',
  'Designer',
  'Security',
  'Reviewer',
]);

function isHighImpactFilePath(filePath?: string): {
  isSecurityCritical: boolean;
  isDataModel: boolean;
  isApiOrEntry: boolean;
  isRoutineLeaf: boolean;
} {
  if (!filePath) {
    return {
      isSecurityCritical: false,
      isDataModel: false,
      isApiOrEntry: false,
      isRoutineLeaf: false,
    };
  }
  const lower = filePath.toLowerCase();
  const isSecurityCritical = /(?:auth|jwt|session|security|middleware|permission|rbac|crypto)/.test(lower);
  const isDataModel = /(?:schema\.prisma|\.sql$|prisma\/|db\/|drizzle\/)/.test(lower);
  const isApiOrEntry = /(?:\/api\/|route\.(?:ts|js)$|layout\.tsx$|page\.tsx$|server\.)/.test(lower);
  const isRoutineLeaf =
    !isSecurityCritical &&
    !isDataModel &&
    !isApiOrEntry &&
    /(?:\.css$|\.scss$|\.md$|\/ui\/button|\/utils\/format|favicon)/.test(lower);

  return { isSecurityCritical, isDataModel, isApiOrEntry, isRoutineLeaf };
}

/**
 * Dynamically classifies task/artifact collaboration level (ITCD Sections 1 & 2).
 * Evaluates impact, dependencies, architectural significance, security, data model,
 * uncertainty, and cost of late correction.
 */
export function evaluateTaskImportance(input: ImportanceEvaluationInput): ImportanceEvaluation {
  const {
    stageName,
    targetFile,
    artifactContent = '',
    userPrompt = '',
    dependentFileCount = 0,
    unresolvedErrorCount = 0,
    explicitEscalation = false,
  } = input;

  let score = 15;
  const reasons: string[] = [];
  const recommended = new Set<string>();

  const pathSignals = isHighImpactFilePath(targetFile);
  const combinedText = `${targetFile || ''} ${artifactContent.slice(0, 2000)} ${userPrompt}`.toLowerCase();

  // 1. Foundational Artifacts (Architect, System, Blueprinter, Queen)
  const isFoundationalStage = FOUNDATIONAL_STAGE_ARTIFACTS.has(stageName);
  if (isFoundationalStage) {
    score += 65;
    reasons.push(`Foundational artifact stage "${stageName}" sets binding contracts for downstream stages.`);
  } else if (stageName === 'Queen') {
    score += 55;
    reasons.push('Queen plan.md establishes project scope, constraints, and primary objective alignment.');
  } else if (CROSS_FUNCTIONAL_STAGES.has(stageName)) {
    score += 35;
    reasons.push(`Cross-functional discipline stage "${stageName}".`);
  }

  // 2. Security implications
  if (pathSignals.isSecurityCritical || /\b(?:auth|jwt|oauth|session|payment|stripe|encryption|rbac)\b/.test(combinedText)) {
    score += 25;
    reasons.push('Touches authentication, authorization, or security-sensitive boundaries.');
    recommended.add('Security');
    recommended.add('Reviewer');
  }

  // 3. Data model / schema implications
  if (pathSignals.isDataModel || /\b(?:prisma|schema\.prisma|migration|postgresql|sqlite|database)\b/.test(combinedText)) {
    score += 20;
    reasons.push('Affects persistent data model or database schema.');
    recommended.add('System');
    recommended.add('Architect');
  }

  // 4. API / Entry / UI integration surface
  if (pathSignals.isApiOrEntry) {
    score += 25;
    reasons.push(`Entrypoint or API route "${targetFile}" spans frontend/backend contract.`);
    recommended.add('System');
    recommended.add('Designer');
    recommended.add('Coder');
  }

  // 5. Downstream fan-out / dependents
  if (dependentFileCount >= 4) {
    score += 20;
    reasons.push(`High downstream fan-out (${dependentFileCount} dependent modules/files).`);
  } else if (dependentFileCount >= 2) {
    score += 10;
    reasons.push(`Cross-module dependency (${dependentFileCount} dependents).`);
  }

  // 6. Uncertainty / prior errors / explicit escalation
  if (unresolvedErrorCount > 0) {
    score += Math.min(35, unresolvedErrorCount * 20);
    reasons.push(`Dynamic escalation due to ${unresolvedErrorCount} unresolved error(s)/objection(s).`);
    recommended.add('Debugger');
    recommended.add('Tester');
  }
  if (explicitEscalation) {
    score += 40;
    reasons.push('Explicitly escalated by Queen or specialist.');
  }

  // Routine leaf suppression when no risk signals present
  if (pathSignals.isRoutineLeaf && unresolvedErrorCount === 0 && !explicitEscalation && stageName === 'Coder') {
    score = Math.min(score, 25);
    reasons.push(`Isolated routine leaf file "${targetFile}" can proceed independently.`);
  }

  score = Math.min(100, Math.max(0, score));

  // Add role-appropriate specialists for foundational & cross-functional levels
  if (stageName === 'Blueprinter') {
    [
      'Planner',
      'Architect',
      'System',
      'Designer',
      'Coder',
      'Tester',
      'Security',
      'Debugger',
      'Reviewer',
    ].forEach((a) => recommended.add(a));
  } else if (stageName === 'Architect') {
    ['Planner', 'System', 'Designer', 'Security', 'Coder', 'Reviewer'].forEach((a) => recommended.add(a));
  } else if (stageName === 'System') {
    ['Architect', 'Security', 'Coder', 'Tester'].forEach((a) => recommended.add(a));
  } else if (stageName === 'Planner') {
    ['Queen', 'Architect', 'Security', 'Designer'].forEach((a) => recommended.add(a));
  } else if (stageName === 'Designer') {
    ['Planner', 'Architect', 'Coder', 'Tester'].forEach((a) => recommended.add(a));
  } else if (stageName === 'Security' || stageName === 'Reviewer') {
    ['Architect', 'System', 'Coder', 'Debugger'].forEach((a) => recommended.add(a));
  }

  recommended.delete(stageName);

  let level: CollaborationLevel;
  if (score >= 70 || isFoundationalStage || explicitEscalation) {
    level = 'LEVEL_3_COLLECTIVE';
  } else if (score >= 40 || CROSS_FUNCTIONAL_STAGES.has(stageName)) {
    level = 'LEVEL_2_CROSS_FUNCTIONAL';
  } else {
    level = 'LEVEL_1_ROUTINE';
  }

  return {
    level,
    score,
    foundationalArtifact: isFoundationalStage || pathSignals.isDataModel,
    requiresDraftReviewBeforeFinalization: isFoundationalStage && level === 'LEVEL_3_COLLECTIVE',
    recommendedAgents: Array.from(recommended),
    reasons,
  };
}

/**
 * Escalates a routine or cross-functional task dynamically when an unexpected issue,
 * error, or disagreement emerges.
 */
export function escalateCollaborationLevel(
  current: ImportanceEvaluation,
  escalationReason: string,
  additionalAgents: string[] = ['Architect', 'Security', 'Debugger']
): ImportanceEvaluation {
  const nextLevel: CollaborationLevel =
    current.level === 'LEVEL_1_ROUTINE' ? 'LEVEL_2_CROSS_FUNCTIONAL' : 'LEVEL_3_COLLECTIVE';
  const mergedAgents = Array.from(new Set([...current.recommendedAgents, ...additionalAgents]));
  return {
    ...current,
    level: nextLevel,
    score: Math.min(100, current.score + 30),
    requiresDraftReviewBeforeFinalization:
      nextLevel === 'LEVEL_3_COLLECTIVE' ? true : current.requiresDraftReviewBeforeFinalization,
    recommendedAgents: mergedAgents,
    reasons: [...current.reasons, `Escalated: ${escalationReason}`],
  };
}
