/**
 * @fileoverview Contract schema and deterministic markdown parser for the Reviewer stage
 * (`review_report.md`).
 *
 * Enforces structured scoring (0–100), explicit `PASS`/`FAIL` verdicts for architectural
 * conformance and requirement coverage, grounded findings, and SHA-256 workspace hash binding.
 */
import { countHeading, extractRequiredSection } from '../markdown-sections';

/**
 * Parsed structured representation of a validated `review_report.md` artifact.
 */
export interface ReviewerOutput {
  summary: string;
  qualityScore: number;
  architecturalConformance: boolean;
  requirementCoverage: boolean;
  workspaceHash: string;
  findings: string[];
}

/**
 * Schema metadata and invariants governing `ReviewerOutput` (`review_report.md`).
 */
export const REVIEWER_SCHEMA = {
  contractName: 'ReviewerOutput',
  version: '1.2.0',
  requiredFields: [
    'summary',
    'qualityScore',
    'architecturalConformance',
    'requirementCoverage',
    'workspaceHash',
    'findings',
  ],
  mandatoryInvariants: [
    'Quality score must be an integer between 0 and 100',
    'Architectural conformance must be explicitly PASS or FAIL',
    'Requirement coverage must be explicitly PASS or FAIL',
    'Workspace hash must be a valid SHA-256 fingerprint',
    'Reviewer findings must be grounded in actual project evidence',
  ],
} as const;

/**
 * Parses and validates a candidate `review_report.md` document against `REVIEWER_SCHEMA`.
 */
export function parseReviewerOutput(content: string): { output: ReviewerOutput | null; errors: string[] } {
  const errors: string[] = [];

  if (!content || !content.trim()) {
    return { output: null, errors: ['Reviewer report is empty.'] };
  }

  const requiredSections = [
    'Overall Assessment',
    'Quality Score',
    'Architectural Conformance',
    'Requirement Coverage',
    'Findings',
    'Workspace Hash',
  ];

  // Check section presence and uniqueness first so downstream extraction is unambiguous.
  for (const s of requiredSections) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Reviewer Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Reviewer Contract Error: Duplicate section "### ${s}".`);
    }
  }

  if (errors.length > 0) {
    return { output: null, errors };
  }

  // 1. Overall Assessment
  const summary = extractRequiredSection(content, 'Overall Assessment')?.trim() || '';
  if (!summary) {
    errors.push('Reviewer Contract Error: Section "### Overall Assessment" cannot be empty.');
  }

  // 2. Quality Score (extract first integer and enforce inclusive [0, 100] bounds)
  const scoreText = extractRequiredSection(content, 'Quality Score')?.trim() || '';
  let qualityScore = -1;
  const scoreMatch = scoreText.match(/(-?\d+)/);
  if (!scoreMatch || isNaN(Number(scoreMatch[1]))) {
    errors.push(`Reviewer Contract Error: Section "### Quality Score" must contain an integer between 0 and 100, got: "${scoreText}".`);
  } else {
    qualityScore = parseInt(scoreMatch[1], 10);
    if (isNaN(qualityScore) || qualityScore < 0 || qualityScore > 100) {
      errors.push(`Reviewer Contract Error: Quality score must be between 0 and 100, got: ${qualityScore}.`);
    }
  }

  // 3. Architectural Conformance (strip leading markdown punctuation before checking PASS/FAIL)
  const archText = extractRequiredSection(content, 'Architectural Conformance')?.trim() || '';
  const cleanedArch = archText.replace(/^[\s\-*:—`]+/, '').trim();
  const archFirstWord = (cleanedArch.split(/\s+/)[0] || '').replace(/[*:—-]+$/g, '').toUpperCase();
  if (archFirstWord !== 'PASS' && archFirstWord !== 'FAIL') {
    errors.push(`Reviewer Contract Error: Section "### Architectural Conformance" must explicitly start with PASS or FAIL, got: "${archText}".`);
  }
  const architecturalConformance = archFirstWord === 'PASS';

  // 4. Requirement Coverage (strip leading markdown punctuation before checking PASS/FAIL)
  const reqText = extractRequiredSection(content, 'Requirement Coverage')?.trim() || '';
  const cleanedReq = reqText.replace(/^[\s\-*:—`]+/, '').trim();
  const reqFirstWord = (cleanedReq.split(/\s+/)[0] || '').replace(/[*:—-]+$/g, '').toUpperCase();
  if (reqFirstWord !== 'PASS' && reqFirstWord !== 'FAIL') {
    errors.push(`Reviewer Contract Error: Section "### Requirement Coverage" must explicitly start with PASS or FAIL, got: "${reqText}".`);
  }
  const requirementCoverage = reqFirstWord === 'PASS';

  // 5. Findings
  const findingsText = extractRequiredSection(content, 'Findings')?.trim() || '';
  if (!findingsText) {
    errors.push('Reviewer Contract Error: Section "### Findings" cannot be empty.');
  }

  // 6. Workspace Hash (64-hex SHA-256 fingerprint tying review to exact VFS state)
  const hashText = extractRequiredSection(content, 'Workspace Hash')?.trim() || '';
  const hashMatch = hashText.match(/([a-f0-9]{64})/i);
  if (!hashMatch) {
    errors.push('Reviewer Contract Error: Section "### Workspace Hash" must contain a valid 64-character SHA-256 hex string.');
  }
  const workspaceHash = hashMatch ? hashMatch[1].toLowerCase() : '';

  if (errors.length > 0) {
    return { output: null, errors };
  }

  return {
    output: {
      summary,
      qualityScore,
      architecturalConformance,
      requirementCoverage,
      workspaceHash,
      findings: findingsText ? [findingsText] : [],
    },
    errors: [],
  };
}
