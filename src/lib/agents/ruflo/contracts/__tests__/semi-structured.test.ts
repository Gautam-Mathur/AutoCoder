/**
 * @fileoverview Unit tests for Stage E decoupled contract fingerprints and
 * semi-structured Markdown acceptance utilities (heading alias normalization,
 * JSON block extraction, and semantic acceptance status classification).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AGENT_DEFS } from '../../agents';
import { computeStageContractFingerprint } from '../fingerprints';
import { CONTRACT_VERSIONS } from '../versions';
import {
  evaluateSemanticAcceptance,
  extractMachineJsonBlocks,
  normalizeMarkdownSectionAliases,
} from '../semi-structured';

/** Verifies fingerprint stability under prompt edits and semi-structured acceptance parsing. */
describe('Stage E: Decoupled Fingerprints & Semi-Structured Acceptance', () => {
  /** Verifies prompt/policy edits leave stage contract fingerprint unchanged while validator bumps change it. */
  it('keeps computeStageContractFingerprint invariant when prompt/policy versions or systemPrompt text change', () => {
    const baseline = computeStageContractFingerprint('Architect');

    const prevPrompt = AGENT_DEFS.Architect.systemPrompt;
    const prevPromptVer = CONTRACT_VERSIONS.Architect.promptVersion;
    const prevPolicyVer = CONTRACT_VERSIONS.Architect.policyVersion;

    try {
      AGENT_DEFS.Architect.systemPrompt = `${prevPrompt}\n# Extra guideline wording`;
      (CONTRACT_VERSIONS.Architect as { promptVersion: string }).promptVersion = '9.9.9';
      (CONTRACT_VERSIONS.Architect as { policyVersion: string }).policyVersion = '9.9.9';

      const afterGuidelineEdit = computeStageContractFingerprint('Architect');
      assert.strictEqual(
        afterGuidelineEdit,
        baseline,
        'Guideline/prompt/policy wording changes must not invalidate accepted stage artifacts'
      );
    } finally {
      AGENT_DEFS.Architect.systemPrompt = prevPrompt;
      (CONTRACT_VERSIONS.Architect as { promptVersion: string }).promptVersion = prevPromptVer;
      (CONTRACT_VERSIONS.Architect as { policyVersion: string }).policyVersion = prevPolicyVer;
    }

    const prevValidatorVer = CONTRACT_VERSIONS.Architect.validatorVersion;
    try {
      (CONTRACT_VERSIONS.Architect as { validatorVersion: string }).validatorVersion = '9.0.0';
      const afterValidatorBump = computeStageContractFingerprint('Architect');
      assert.notStrictEqual(
        afterValidatorBump,
        baseline,
        'Validator version changes must still invalidate stage contract fingerprint'
      );
    } finally {
      (CONTRACT_VERSIONS.Architect as { validatorVersion: string }).validatorVersion = prevValidatorVer;
    }
  });

  /** Verifies Markdown heading aliases are normalized only outside fenced code blocks. */
  it('normalizes heading aliases outside code fences without altering headings inside fenced blocks', () => {
    const raw = [
      '### Technology Stack',
      '- TypeScript',
      '',
      '### Directory Structure',
      '```markdown',
      '# Folder Structure',
      '## Architecture Modules',
      '```',
      '',
      '## System Modules',
      '- Auth',
    ].join('\n');

    const normalized = normalizeMarkdownSectionAliases('Architect', raw);
    assert.ok(normalized.includes('### Tech Stack'));
    assert.ok(normalized.includes('### Project Folder Structure'));
    assert.ok(normalized.includes('### Modules'));
    // Headings inside fenced code blocks must stay untouched
    assert.ok(normalized.includes('# Folder Structure'));
    assert.ok(normalized.includes('## Architecture Modules'));
  });

  /** Verifies valid fenced JSON blocks are extracted while malformed JSON snippets are ignored. */
  it('extracts compact machine JSON blocks while ignoring malformed snippets', () => {
    const md = [
      '```json',
      '{"modules": ["auth", "billing"], "dependencies": []}',
      '```',
      '```json',
      '{not valid json',
      '```',
    ].join('\n');
    const blocks = extractMachineJsonBlocks(md);
    assert.strictEqual(blocks.length, 1);
    assert.deepStrictEqual(blocks[0].modules, ['auth', 'billing']);
  });

  /** Verifies ACCEPTED, ACCEPTED_WITH_WARNINGS, NEEDS_REVISION, and BLOCKED status evaluations. */
  it('evaluates SemanticAcceptanceResult statuses and typed assumptions/unresolvedQuestions cleanly', () => {
    const clean = evaluateSemanticAcceptance({
      stageName: 'Planner',
      content: 'FR-1: User login\n```json\n{"ok":true}\n```',
      accepted: true,
      errors: [],
      warnings: [],
    });
    assert.strictEqual(clean.status, 'ACCEPTED');
    assert.deepStrictEqual(clean.evidenceRefs, ['FR-1', 'json-block-1']);
    assert.strictEqual(clean.assumptions.length, 0);

    const withAssumptions = evaluateSemanticAcceptance({
      stageName: 'Architect',
      content: [
        'FR-2: Dashboard',
        '- [AGENT_ASSUMPTION] Assuming SQLite persistence because backend_spec.md is absent.',
        '- Open Question: Should pagination cursor be opaque?',
      ].join('\n'),
      accepted: true,
      errors: [],
      warnings: ['Optional section omitted'],
    });
    assert.strictEqual(withAssumptions.status, 'ACCEPTED_WITH_WARNINGS');
    assert.strictEqual(withAssumptions.assumptions.length, 1);
    assert.strictEqual(withAssumptions.assumptions[0].provenance, 'AGENT_ASSUMPTION');
    assert.match(withAssumptions.assumptions[0].text, /SQLite persistence/);
    assert.deepStrictEqual(withAssumptions.unresolvedQuestions, [
      'Should pagination cursor be opaque?',
    ]);

    const needsRevision = evaluateSemanticAcceptance({
      stageName: 'System',
      content: 'Draft output',
      accepted: false,
      errors: ['Missing required heading ### API Endpoints'],
      warnings: [],
    });
    assert.strictEqual(needsRevision.status, 'NEEDS_REVISION');

    const blocked = evaluateSemanticAcceptance({
      stageName: 'Coder',
      content: 'Draft output',
      accepted: false,
      errors: ['Unauthorized Control Plane mutation blocked'],
      warnings: [],
    });
    assert.strictEqual(blocked.status, 'BLOCKED');
    assert.strictEqual(blocked.contradictions.length, 1);
    assert.strictEqual(blocked.hardFailures.length, 1);
  });
});
