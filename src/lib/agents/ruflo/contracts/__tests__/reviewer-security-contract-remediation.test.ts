/**
 * @fileoverview Contract remediation tests for Reviewer and Security stages
 * (C-04–C-09, C-20, C-23, C-24): schema/version alignment, Markdown section parsing,
 * score bounds, PASS/FAIL/status tokens, remediation warnings, and stale hash rejection.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CONTRACT_VERSIONS } from '../versions';
import { REVIEWER_SCHEMA, parseReviewerOutput } from '../schemas/reviewer';
import { SECURITY_SCHEMA, parseSecurityOutput } from '../schemas/security';
import { validateStageCandidate } from '../../stage-acceptance';

/** Verifies Reviewer and Security schemas, parsers, and stage acceptance rules. */
describe('Reviewer & Security Contract Remediation (C-04–C-09, C-20, C-23, C-24)', () => {
  /**
   * Builds a minimal stage-acceptance context with optional workspace hash evidence.
   *
   * @param stage - Target stage name (`Reviewer` or `Security`).
   * @param content - Candidate Markdown report.
   * @param currentWorkspaceHash - Active 64-hex workspace fingerprint for staleness checks.
   * @returns StageAcceptanceContext fixture.
   */
  const dummyCtx = (stage: string, content: string, currentWorkspaceHash?: string) => ({
    conversationId: 'test-convo',
    pipelineRunId: 'test-run',
    candidate: {
      stage,
      executionId: 'exec-test-1',
      attempt: 1,
      content,
      contentHash: 'content-hash-1',
      generatedAt: new Date(),
    },
    evidence: {
      currentWorkspaceHash,
    },
  });

  /** Baseline 64-hex workspace hash fixture. */
  const testHash = 'c'.repeat(64);

  /** Verifies CONTRACT_VERSIONS matches REVIEWER_SCHEMA and SECURITY_SCHEMA metadata and headings. */
  it('proves CONTRACT_VERSIONS and Schemas alignment (C-04, C-05, C-24, Sec. 32)', () => {
    // Reviewer
    assert.strictEqual(CONTRACT_VERSIONS.Reviewer.format, 'markdown');
    assert.strictEqual(CONTRACT_VERSIONS.Reviewer.version, '1.2.0');
    assert.strictEqual(CONTRACT_VERSIONS.Reviewer.outputArtifactName, 'review_report.md');
    assert.strictEqual(REVIEWER_SCHEMA.version, '1.2.0');
    assert.deepStrictEqual(CONTRACT_VERSIONS.Reviewer.requiredHeadings, [
      '### Overall Assessment',
      '### Quality Score',
      '### Architectural Conformance',
      '### Requirement Coverage',
      '### Findings',
      '### Workspace Hash',
    ]);

    // Security
    assert.strictEqual(CONTRACT_VERSIONS.Security.format, 'markdown');
    assert.strictEqual(CONTRACT_VERSIONS.Security.version, '1.2.0');
    assert.strictEqual(CONTRACT_VERSIONS.Security.outputArtifactName, 'security_report.md');
    assert.strictEqual(SECURITY_SCHEMA.version, '1.2.0');
    assert.deepStrictEqual(CONTRACT_VERSIONS.Security.requiredHeadings, [
      '### Overall Status',
      '### Security Score',
      '### Vulnerabilities Found',
      '### Security Checks Performed',
      '### Recommendations',
      '### Workspace Hash',
    ]);
  });

  /** Verifies Reviewer Markdown schema parsing and structural vs release-threshold checks (R-01–R-08). */
  describe('Reviewer Contract Tests (R-01–R-11)', () => {
    /** Baseline valid Reviewer Markdown report fixture. */
    const validReport = `# Review Report

### Overall Assessment
The project meets all functional criteria and architectural boundaries.

### Quality Score
88

### Architectural Conformance
PASS - Clean component boundaries.

### Requirement Coverage
PASS - All acceptance criteria met.

### Findings
No findings.

### Workspace Hash
${testHash}`;

    /** Verifies a complete Reviewer Markdown report passes stage acceptance and extracts structured fields. */
    it('R-01: Valid Markdown report is accepted', async () => {
      const res = await validateStageCandidate(dummyCtx('Reviewer', validReport, testHash));
      assert.strictEqual(res.accepted, true, `Validation failed: ${res.errors.join(', ')}`);
      const parsed = parseReviewerOutput(validReport);
      assert.ok(parsed.output);
      assert.strictEqual(parsed.output.qualityScore, 88);
      assert.strictEqual(parsed.output.architecturalConformance, true);
      assert.strictEqual(parsed.output.requirementCoverage, true);
      assert.strictEqual(parsed.output.workspaceHash, testHash);
    });

    /** Verifies omitting ### Overall Assessment fails parseReviewerOutput. */
    it('R-02: Missing required section is rejected', async () => {
      const bad = validReport.replace('### Overall Assessment', '### Summary');
      const parsed = parseReviewerOutput(bad);
      assert.strictEqual(parsed.output, null);
      assert.ok(parsed.errors.some((e) => e.includes('Missing required section "### Overall Assessment"')));
    });

    /** Verifies negative, >100, and non-integer quality scores are rejected. */
    it('R-03: Invalid quality scores are rejected', () => {
      const negativeScore = validReport.replace('88', '-5');
      assert.ok(parseReviewerOutput(negativeScore).errors.some((e) => e.includes('Quality score must be between 0 and 100')));

      const overflowScore = validReport.replace('88', '105');
      assert.ok(parseReviewerOutput(overflowScore).errors.some((e) => e.includes('Quality score must be between 0 and 100')));

      const nonIntScore = validReport.replace('88', 'eighty-eight');
      assert.ok(parseReviewerOutput(nonIntScore).errors.some((e) => e.includes('must contain an integer between 0 and 100')));
    });

    /** Verifies Architectural Conformance tokens outside PASS/FAIL are rejected. */
    it('R-04: Invalid architectural conformance token is rejected', () => {
      const maybeArch = validReport.replace('PASS - Clean', 'MAYBE - Partial');
      const parsed = parseReviewerOutput(maybeArch);
      assert.ok(parsed.errors.some((e) => e.includes('must explicitly start with PASS or FAIL')));
    });

    /** Verifies Requirement Coverage tokens outside PASS/FAIL are rejected. */
    it('R-05: Invalid requirement coverage token is rejected', () => {
      const partialReq = validReport.replace('PASS - All acceptance', 'PARTIAL - Some met');
      const parsed = parseReviewerOutput(partialReq);
      assert.ok(parsed.errors.some((e) => e.includes('must explicitly start with PASS or FAIL')));
    });

    /** Verifies quality scores below 80 pass structural acceptance with a release-threshold warning. */
    it('R-06: Quality score below 80 passes structural stage acceptance with remediation warning', async () => {
      const lowScore = validReport.replace('88', '75');
      const res = await validateStageCandidate(dummyCtx('Reviewer', lowScore, testHash));
      assert.strictEqual(res.accepted, true);
      assert.ok(res.warnings.some((w) => w.includes('below release threshold 80')));
    });

    /** Verifies FAIL conformance/coverage passes structural acceptance with remediation warnings. */
    it('R-07: Conformance or coverage FAIL passes structural stage acceptance with remediation warning', async () => {
      const failArch = validReport.replace('PASS - Clean', 'FAIL - Layering violation');
      const resArch = await validateStageCandidate(dummyCtx('Reviewer', failArch, testHash));
      assert.strictEqual(resArch.accepted, true);
      assert.ok(resArch.warnings.some((w) => w.includes('Architectural conformance is FAIL')));

      const failReq = validReport.replace('PASS - All acceptance', 'FAIL - Missing login');
      const resReq = await validateStageCandidate(dummyCtx('Reviewer', failReq, testHash));
      assert.strictEqual(resReq.accepted, true);
      assert.ok(resReq.warnings.some((w) => w.includes('Requirement coverage is FAIL')));
    });

    /** Verifies Reviewer reports with a mismatched workspace hash fail stage acceptance. */
    it('R-08: Stale workspace hash fails stage acceptance', async () => {
      const staleHash = 'd'.repeat(64);
      const res = await validateStageCandidate(dummyCtx('Reviewer', validReport, staleHash));
      assert.strictEqual(res.accepted, false);
      assert.ok(res.errors.some((e) => e.includes('Stale workspace hash')));
    });
  });

  /** Verifies Security Markdown schema parsing, status tokens, and hash validation (S-01–S-08). */
  describe('Security Contract Tests (S-01–S-11)', () => {
    /** Baseline valid Security Markdown report fixture. */
    const validSecReport = `# Security Audit Report

### Overall Status
SECURE

### Security Score
96

### Vulnerabilities Found
No vulnerabilities found. The code passed security review.

### Security Checks Performed
- **Authentication**: PASS - Tokens verified.
- **Input Validation**: PASS - Zod schemas enforced.

### Recommendations
- Enforce strict HTTPS in production.

### Workspace Hash
${testHash}`;

    /** Verifies SECURE Security report passes acceptance and populates parsed fields. */
    it('S-01: SECURE report is valid and accepted', async () => {
      const res = await validateStageCandidate(dummyCtx('Security', validSecReport, testHash));
      assert.strictEqual(res.accepted, true, `Validation failed: ${res.errors.join(', ')}`);
      const parsed = parseSecurityOutput(validSecReport);
      assert.ok(parsed.output);
      assert.strictEqual(parsed.output.status, 'SECURE');
      assert.strictEqual(parsed.output.securityScore, 96);
      assert.ok(parsed.output.checksPerformed.includes('Authentication'));
      assert.strictEqual(parsed.output.workspaceHash, testHash);
    });

    /** Verifies SECURE_WITH_WARNINGS is accepted by Security stage validation. */
    it('S-02: SECURE_WITH_WARNINGS report is valid and accepted', async () => {
      const warningReport = validSecReport.replace('SECURE\n', 'SECURE_WITH_WARNINGS\n');
      const res = await validateStageCandidate(dummyCtx('Security', warningReport, testHash));
      assert.strictEqual(res.accepted, true);
      const parsed = parseSecurityOutput(warningReport);
      assert.strictEqual(parsed.output?.status, 'SECURE_WITH_WARNINGS');
    });

    /** Verifies VULNERABLE and CRITICAL reports are structurally accepted for downstream gating. */
    it('S-03 & S-04: VULNERABLE and CRITICAL are structurally accepted at stage level (C-07, Sec. 15)', async () => {
      // VULNERABLE
      const vulnReport = validSecReport.replace('SECURE\n', 'VULNERABLE\n').replace('96', '55');
      const resVuln = await validateStageCandidate(dummyCtx('Security', vulnReport, testHash));
      assert.strictEqual(resVuln.accepted, true, 'VULNERABLE report must be structurally accepted at stage acceptance');
      assert.strictEqual(parseSecurityOutput(vulnReport).output?.status, 'VULNERABLE');

      // CRITICAL
      const critReport = validSecReport.replace('SECURE\n', 'CRITICAL\n').replace('96', '25');
      const resCrit = await validateStageCandidate(dummyCtx('Security', critReport, testHash));
      assert.strictEqual(resCrit.accepted, true, 'CRITICAL report must be structurally accepted at stage acceptance');
      assert.strictEqual(parseSecurityOutput(critReport).output?.status, 'CRITICAL');
    });

    /** Verifies non-canonical Security status tokens are rejected by parseSecurityOutput. */
    it('S-05: Invalid status token is rejected by parser', () => {
      const badStatus = validSecReport.replace('SECURE\n', 'COMPROMISED\n');
      const parsed = parseSecurityOutput(badStatus);
      assert.strictEqual(parsed.output, null);
      assert.ok(parsed.errors.some((e) => e.includes('Invalid Security Status token')));
    });

    /** Verifies non-integer and out-of-range Security scores are rejected. */
    it('S-06: Security score integer validation', () => {
      const invalidScore = validSecReport.replace('96', 'one-hundred');
      const parsed = parseSecurityOutput(invalidScore);
      assert.ok(parsed.errors.some((e) => e.includes('must contain an integer between 0 and 100')));

      const overflowScore = validSecReport.replace('96', '120');
      const parsedOverflow = parseSecurityOutput(overflowScore);
      assert.ok(parsedOverflow.errors.some((e) => e.includes('must be between 0 and 100')));
    });

    /** Verifies Security reports with a mismatched workspace hash fail stage acceptance. */
    it('S-07: Stale workspace hash fails stage acceptance', async () => {
      const staleHash = 'e'.repeat(64);
      const res = await validateStageCandidate(dummyCtx('Security', validSecReport, staleHash));
      assert.strictEqual(res.accepted, false);
      assert.ok(res.errors.some((e) => e.includes('Stale workspace hash')));
    });

    /** Verifies missing ### Workspace Hash heading is strictly rejected without auto-append. */
    it('S-08: Missing Workspace Hash section is strictly rejected (no executor auto-append)', async () => {
      const missingHash = validSecReport.replace(/### Workspace Hash[\s\S]*$/, '');
      const parsed = parseSecurityOutput(missingHash);
      assert.strictEqual(parsed.output, null);
      assert.ok(parsed.errors.some((e) => e.includes('Missing required section "### Workspace Hash"')));
    });
  });
});
