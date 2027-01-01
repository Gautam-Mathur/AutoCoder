/**
 * @fileoverview Semi-structured markdown normalization and semantic acceptance evaluation.
 *
 * Maps benign heading aliases to canonical stage headings, extracts embedded JSON
 * blocks, typed `[AGENT_ASSUMPTION]` markers, and unresolved questions, and computes
 * a granular `SemanticAcceptanceResult` (`ACCEPTED`, `ACCEPTED_WITH_WARNINGS`,
 * `NEEDS_REVISION`, or `BLOCKED`).
 */

/**
 * Semantic acceptance verdict classifying a stage candidate beyond binary pass/fail.
 */
export type SemanticAcceptanceStatus =
  | 'ACCEPTED'
  | 'ACCEPTED_WITH_WARNINGS'
  | 'NEEDS_REVISION'
  | 'BLOCKED';

/**
 * Explicit assumption extracted from stage output and tagged with `AGENT_ASSUMPTION` provenance.
 */
export interface TypedAssumption {
  text: string;
  provenance: 'AGENT_ASSUMPTION';
}

/**
 * Detailed semantic evaluation output capturing warnings, assumptions, contradictions,
 * evidence references, and hard failures.
 */
export interface SemanticAcceptanceResult {
  status: SemanticAcceptanceStatus;
  satisfiedCriteria: string[];
  warnings: string[];
  assumptions: TypedAssumption[];
  unresolvedQuestions: string[];
  contradictions: string[];
  evidenceRefs: string[];
  hardFailures: string[];
}

/**
 * Per-stage map of benign heading variants to canonical `###` headings expected by validators.
 */
const HEADING_ALIASES: Record<string, Array<{ pattern: RegExp; canonical: string }>> = {
  Queen: [
    { pattern: /^#{1,4}\s*(?:Project\s+Title|Application\s+Name)\s*$/i, canonical: '### Project Name' },
    { pattern: /^#{1,4}\s*(?:Goal|Objective|Project\s+Objective)\s*$/i, canonical: '### Project Goal' },
    { pattern: /^#{1,4}\s*(?:Scope|Core\s+Scope|In\s+Scope)\s*$/i, canonical: '### Operational Scope' },
    { pattern: /^#{1,4}\s*(?:Constraints|Stack\s+Constraints)\s*$/i, canonical: '### Technical Constraints' },
    { pattern: /^#{1,4}\s*(?:Risks?\s*(?:&|and)?\s*Mitigations?)\s*$/i, canonical: '### Risks' },
  ],
  Planner: [
    { pattern: /^#{1,4}\s*(?:Core\s+Features|Product\s+Features)\s*$/i, canonical: '### Features' },
    { pattern: /^#{1,4}\s*(?:Requirements|System\s+Requirements)\s*$/i, canonical: '### Functional Requirements' },
    { pattern: /^#{1,4}\s*(?:Success\s+Criteria|Verification\s+Criteria)\s*$/i, canonical: '### Acceptance Criteria' },
  ],
  Architect: [
    { pattern: /^#{1,4}\s*(?:Technology\s+Stack)\s*$/i, canonical: '### Tech Stack' },
    { pattern: /^#{1,4}\s*(?:Folder\s+Structure|Directory\s+Structure)\s*$/i, canonical: '### Project Folder Structure' },
    { pattern: /^#{1,4}\s*(?:Files\s+Inventory|File\s+Inventory)\s*$/i, canonical: '### Project Files' },
    { pattern: /^#{1,4}\s*(?:Architecture\s+Modules|System\s+Modules)\s*$/i, canonical: '### Modules' },
  ],
  System: [
    { pattern: /^#{1,4}\s*(?:Database\s+Schema|Data\s+Model|Schema\s+Design)\s*$/i, canonical: '### Database Design' },
    { pattern: /^#{1,4}\s*(?:API\s+Routes|Endpoints)\s*$/i, canonical: '### API Endpoints' },
  ],
  Designer: [
    { pattern: /^#{1,4}\s*(?:Theme\s*(?:&|and)\s*Tokens|UI\s+Tokens)\s*$/i, canonical: '### Design System' },
    { pattern: /^#{1,4}\s*(?:Feedback\s*(?:&|and)?\s*States|UI\s+Feedback)\s*$/i, canonical: '### Global Feedback' },
  ],
};

/**
 * Normalizes known benign heading aliases outside fenced code blocks so semi-structured prose
 * variations map deterministically onto canonical section headings without extra LLM calls.
 */
export function normalizeMarkdownSectionAliases(stageName: string, content: string): string {
  const aliases = HEADING_ALIASES[stageName];
  if (!aliases || aliases.length === 0 || !content) return content;

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  const normalized = lines.map((line) => {
    const trimmed = line.trim();
    // Never rewrite lines inside fenced code blocks (e.g. illustrative snippets or folder trees).
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      return line;
    }
    if (inFence || !trimmed.startsWith('#')) return line;
    for (const alias of aliases) {
      if (alias.pattern.test(trimmed)) {
        return alias.canonical;
      }
    }
    return line;
  });

  return normalized.join('\n');
}

/**
 * Parses and returns all valid JSON object code blocks (` ```json ... ``` `) embedded in markdown.
 * Malformed or non-object JSON snippets are silently skipped.
 */
export function extractMachineJsonBlocks(content: string): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (!content) return blocks;
  const regex = /```json\s*\n([\s\S]*?)```/gi;
  for (const m of content.matchAll(regex)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        blocks.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON illustrative snippets
    }
  }
  return blocks;
}

/**
 * Extracts explicit `[AGENT_ASSUMPTION]` / `Assumption:` lines and `[UNRESOLVED]` / `Question:`
 * lines from markdown content for provenance tracking.
 */
export function extractTypedAssumptionsAndQuestions(content: string): {
  assumptions: TypedAssumption[];
  unresolvedQuestions: string[];
} {
  const assumptions: TypedAssumption[] = [];
  const unresolvedQuestions: string[] = [];
  if (!content) return { assumptions, unresolvedQuestions };

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    const assumptionMatch = line.match(
      /^(?:[-*]\s*)?(?:\[AGENT_ASSUMPTION[^\]]*\]|\[ASSUMPTION\]|Assumption\s*:)\s*(.+)$/i
    );
    if (assumptionMatch && assumptionMatch[1].trim()) {
      assumptions.push({
        text: assumptionMatch[1].trim(),
        provenance: 'AGENT_ASSUMPTION',
      });
    }
    const questionMatch = line.match(
      /^(?:[-*]\s*)?(?:\[UNRESOLVED[^\]]*\]|Open\s+Question\s*:|Question\s*:)\s*(.+)$/i
    );
    if (questionMatch && questionMatch[1].trim()) {
      unresolvedQuestions.push(questionMatch[1].trim());
    }
  }
  return { assumptions, unresolvedQuestions };
}

/**
 * Evaluates semantic acceptance status from deterministic validation outputs (`accepted`,
 * `errors`, `warnings`) plus extracted assumptions, questions, and evidence references.
 */
export function evaluateSemanticAcceptance(params: {
  stageName: string;
  content: string;
  accepted: boolean;
  errors: string[];
  warnings: string[];
}): SemanticAcceptanceResult {
  const { content, accepted, errors, warnings } = params;
  const { assumptions, unresolvedQuestions } = extractTypedAssumptionsAndQuestions(content);

  const contradictions = errors.filter((e) =>
    /Contradiction|CONFLICT|Evidence Error|Unauthorized|Control Plane|Stale workspace hash/i.test(e)
  );
  const hardFailures = errors.filter(
    (e) =>
      contradictions.includes(e) ||
      /Security|Authorization|Control Plane|cycle|empty/i.test(e)
  );

  const frMatches = Array.from(new Set(content.match(/\b(?:FR|Feature)-\d{1,4}\b/g) || []));
  const evidenceRefs = [
    ...frMatches,
    ...extractMachineJsonBlocks(content).map((_, idx) => `json-block-${idx + 1}`),
  ];

  // Classify rejected outputs with authorization/control-plane/security breaches as BLOCKED.
  let status: SemanticAcceptanceStatus;
  if (!accepted) {
    status = hardFailures.some((h) => /Authorization|Control Plane|Security/i.test(h))
      ? 'BLOCKED'
      : 'NEEDS_REVISION';
  } else if (warnings.length > 0 || assumptions.length > 0 || unresolvedQuestions.length > 0) {
    status = 'ACCEPTED_WITH_WARNINGS';
  } else {
    status = 'ACCEPTED';
  }

  return {
    status,
    satisfiedCriteria: accepted ? [`${params.stageName} deterministic acceptance checks passed`] : [],
    warnings: [...warnings],
    assumptions,
    unresolvedQuestions,
    contradictions,
    evidenceRefs,
    hardFailures: [...errors],
  };
}
