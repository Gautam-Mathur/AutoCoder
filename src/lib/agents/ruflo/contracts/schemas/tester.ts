/**
 * @fileoverview Contract schema and deterministic markdown parser for the Tester stage
 * (`test_report.md`).
 *
 * Validates that the test report includes all mandatory sections, a recognized result
 * status token (`PASS`, `FAIL`, or `INCOMPLETE`), a 64-character SHA-256 workspace hash,
 * and an optional verification run identifier.
 */
import { countHeading, extractRequiredSection } from '../markdown-sections';
import { CONTRACT_VERSIONS } from '../versions';

/**
 * Parsed structured representation of a validated `test_report.md` artifact.
 */
export interface TesterOutput {
  result: 'PASS' | 'FAIL' | 'INCOMPLETE';
  summary: string;
  tests: string;
  failures: string;
  workspaceHash: string;
  verificationRunId: string | null;
}

/**
 * Schema metadata and invariants governing `TesterOutput` (`test_report.md`).
 */
export const TESTER_SCHEMA = {
  contractName: CONTRACT_VERSIONS.Tester.name,
  version: CONTRACT_VERSIONS.Tester.version,
  format: CONTRACT_VERSIONS.Tester.format,
  requiredSections: CONTRACT_VERSIONS.Tester.requiredHeadings,
  requiredFields: ['result', 'summary', 'tests', 'failures', 'workspaceHash'],
  mandatoryInvariants: [
    'Tester must render accurate summary from test verification run',
    'Tester result must be PASS for final release gate, routes FAIL to Debugger in verification loop, and returns INCOMPLETE when mandatory execution checks cannot be run',
    'Tester report must include valid Workspace Hash matching current project state',
  ],
} as const;

/**
 * Parses and validates a candidate `test_report.md` document against `TESTER_SCHEMA`.
 * Returns either the parsed `TesterOutput` with an empty error list, or `null` with diagnostics.
 */
export function parseTesterOutput(content: string): { output: TesterOutput | null; errors: string[] } {
  const errors: string[] = [];

  if (!content || !content.trim()) {
    return { output: null, errors: ['Test report is empty.'] };
  }

  // Enforce exact presence and uniqueness of all mandatory Tester report sections.
  const requiredSections = ['Result', 'Summary', 'Tests', 'Failures', 'Workspace Hash'];
  for (const s of requiredSections) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Tester Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Tester Contract Error: Duplicate section "### ${s}".`);
    }
  }

  if (errors.length > 0) {
    return { output: null, errors };
  }

  // Validate exact execution verdict token used to route release gate vs. Debugger loop.
  const resultText = (extractRequiredSection(content, 'Result') || '').trim().toUpperCase();
  if (resultText !== 'PASS' && resultText !== 'FAIL' && resultText !== 'INCOMPLETE') {
    errors.push(`Tester Contract Error: Invalid Result token "${resultText}". Must be PASS, FAIL, or INCOMPLETE.`);
  }

  // Require a full 64-hex SHA-256 workspace digest so stale test reports cannot pass gate checks.
  const hashText = (extractRequiredSection(content, 'Workspace Hash') || '').trim();
  const hashMatch = hashText.match(/([a-f0-9]{64})/i);
  if (!hashMatch) {
    errors.push(`Tester Contract Error: Invalid or missing Workspace Hash in section "### Workspace Hash".`);
  }

  // Verification Run ID is optional and binds the report to a concrete execution record when present.
  const runIdSec = countHeading(content, '### Verification Run ID') > 0
    ? (extractRequiredSection(content, 'Verification Run ID') || '').trim()
    : null;


  if (errors.length > 0) {
    return { output: null, errors };
  }

  return {
    output: {
      result: resultText as 'PASS' | 'FAIL',
      summary: extractRequiredSection(content, 'Summary') || '',
      tests: extractRequiredSection(content, 'Tests') || '',
      failures: extractRequiredSection(content, 'Failures') || '',
      workspaceHash: hashMatch![1],
      verificationRunId: runIdSec,
    },
    errors: [],
  };
}
