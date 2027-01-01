/**
 * @fileoverview Contract schema and deterministic markdown parser for the Debugger stage
 * (`debug_report.md`).
 *
 * Ensures every debugging cycle documents the targeted issues, applied VFS patches,
 * and post-patch verification evidence without omitting or duplicating required sections.
 */
import { countHeading, extractRequiredSection } from '../markdown-sections';

/**
 * Parsed structured representation of a validated `debug_report.md` artifact.
 */
export interface DebuggerOutput {
  issuesAddressed: string;
  patchesApplied: string;
  verification: string;
}

/**
 * Schema metadata and invariants governing `DebuggerOutput` (`debug_report.md`).
 */
export const DEBUGGER_SCHEMA = {
  contractName: 'DebuggerOutput',
  version: '1.2.0',
  requiredFields: ['issuesAddressed', 'patchesApplied', 'verification'],
  mandatoryInvariants: [
    'Debugger fixes must directly target failing test diagnostics',
    'Debugger must verify fixes via test execution',
    'Debugger patches must only target authorized non-control plane project files',
  ],
} as const;

/**
 * Parses and validates a candidate `debug_report.md` document against `DEBUGGER_SCHEMA`.
 */
export function parseDebuggerOutput(content: string): { output: DebuggerOutput | null; errors: string[] } {
  const errors: string[] = [];

  if (!content || !content.trim()) {
    return { output: null, errors: ['Debugger report is empty.'] };
  }

  // Enforce presence and uniqueness of all mandatory Debugger headings before extracting bodies.
  const requiredSections = ['Issues Addressed', 'Patches Applied', 'Verification'];
  for (const s of requiredSections) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Debugger Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Debugger Contract Error: Duplicate section "### ${s}".`);
    }
  }

  if (errors.length > 0) {
    return { output: null, errors };
  }

  const issuesAddressed = extractRequiredSection(content, 'Issues Addressed')?.trim() || '';
  const patchesApplied = extractRequiredSection(content, 'Patches Applied')?.trim() || '';
  const verification = extractRequiredSection(content, 'Verification')?.trim() || '';

  // Reject empty section bodies so diagnoses, patches, and verification steps are always explicit.
  if (!issuesAddressed) {
    errors.push('Debugger Contract Error: Section "### Issues Addressed" cannot be empty.');
  }

  if (!patchesApplied) {
    errors.push('Debugger Contract Error: Section "### Patches Applied" cannot be empty.');
  }

  if (!verification) {
    errors.push('Debugger Contract Error: Section "### Verification" cannot be empty.');
  }

  if (errors.length > 0) {
    return { output: null, errors };
  }

  return {
    output: {
      issuesAddressed,
      patchesApplied,
      verification,
    },
    errors: [],
  };
}
