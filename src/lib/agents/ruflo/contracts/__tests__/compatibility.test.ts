/**
 * @fileoverview Unit tests for contract version compatibility checks, artifact
 * consumability preconditions, canonical contract name enforcement, language
 * policy selection, repair-plan file extraction, tiered input policies, and
 * context provenance integrity gating.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  assertArtifactCompatibility,
  assertInputCompatibility,
  checkArtifactCompatibility,
  checkInputPolicyCompatibility,
  verifyArtifactConsumable,
} from '../compatibility';
import { getStageContract, getStageInputPolicy } from '../registry';
import { evaluateContextIntegrity } from '../../context/context-integrity-gate';
import { getExpectedContractName, getExpectedContractVersion, commitAcceptedArtifact } from '../../artifact-store';
import { getTargetLanguagePolicy } from '../../coder-context';
import { extractRepairPlanFromDebuggerOutput, normalizeFailures } from '../../repair-coordinator';

/** Verifies contract compatibility, consumability, input policy tiers, and provenance boundaries. */
describe('Contract Compatibility', () => {
  /** Verifies semver compatibility passes when produced version meets or exceeds minVersion. */
  it('passes when produced version is greater than or equal to minVersion', () => {
    const res = checkArtifactCompatibility({
      produced: { name: 'plan.md', contract: 'PlannerOutput', version: '1.0.0' },
      required: [{ name: 'plan.md', contract: 'PlannerOutput', minVersion: '1.0.0' }],
    });
    assert.strictEqual(res.compatible, true);
  });

  /** Verifies semver check fails with a version mismatch error when produced version is too low. */
  it('fails when produced version is less than minVersion', () => {
    const res = checkArtifactCompatibility({
      produced: { name: 'plan.md', contract: 'PlannerOutput', version: '0.9.0' },
      required: [{ name: 'plan.md', contract: 'PlannerOutput', minVersion: '1.0.0' }],
    });
    assert.strictEqual(res.compatible, false);
    assert.match(res.error || '', /Version mismatch/);
  });

  /** Verifies assertArtifactCompatibility throws a CONTRACT COMPATIBILITY ERROR on mismatch. */
  it('throws on assertArtifactCompatibility when incompatible', () => {
    assert.throws(
      () =>
        assertArtifactCompatibility({
          produced: { name: 'plan.md', contract: 'PlannerOutput', version: '0.9.0' },
          required: [{ name: 'plan.md', contract: 'PlannerOutput', minVersion: '1.0.0' }],
          stageName: 'Architect',
        }),
      /CONTRACT COMPATIBILITY ERROR/
    );
  });

  /** Verifies artifact consumability requires ACCEPTED status along with matching hashes and versions. */
  it('verifies artifact consumable conditions strictly', () => {
    const valid = verifyArtifactConsumable({
      name: 'plan.md',
      contract: 'PlannerOutput',
      version: '1.0.0',
      status: 'ACCEPTED',
      contentHash: 'hash1',
      persistedHash: 'hash1',
      dependencyFingerprint: 'fp1',
      currentDependencyFingerprint: 'fp1',
      artifactVersion: 1,
      expectedArtifactVersion: 1,
    });
    assert.strictEqual(valid.consumable, true);

    const invalidStatus = verifyArtifactConsumable({
      name: 'plan.md',
      contract: 'PlannerOutput',
      version: '1.0.0',
      status: 'CANDIDATE',
      contentHash: 'hash1',
      persistedHash: 'hash1',
      dependencyFingerprint: 'fp1',
      currentDependencyFingerprint: 'fp1',
      artifactVersion: 1,
      expectedArtifactVersion: 1,
    });
    assert.strictEqual(invalidStatus.consumable, false);
  });

  /** Verifies getExpectedContractName maps all 11 stages canonically and throws on unknown stages. */
  it('proves getExpectedContractName returns canonical names and rejects unknown stages (Patch B)', () => {
    assert.strictEqual(getExpectedContractName('Queen'), 'QueenOutput');
    assert.strictEqual(getExpectedContractName('Planner'), 'PlannerOutput');
    assert.strictEqual(getExpectedContractName('Architect'), 'ArchitectureOutput');
    assert.strictEqual(getExpectedContractName('System'), 'SystemOutput');
    assert.strictEqual(getExpectedContractName('Designer'), 'DesignerOutput');
    assert.strictEqual(getExpectedContractName('Blueprinter'), 'BlueprintOutput');
    assert.strictEqual(getExpectedContractName('Coder'), 'CoderOutput');
    assert.strictEqual(getExpectedContractName('Tester'), 'TesterOutput');
    assert.strictEqual(getExpectedContractName('Debugger'), 'DebuggerOutput');
    assert.strictEqual(getExpectedContractName('Security'), 'SecurityOutput');
    assert.strictEqual(getExpectedContractName('Reviewer'), 'ReviewerOutput');

    assert.throws(
      () => getExpectedContractName('NonExistentStage'),
      /Unknown stage "NonExistentStage" in contract registry/
    );
  });

  /** Verifies commitAcceptedArtifact rejects mismatched legacy contract names before persistence. */
  it('rejects conflicting contract names at persistence boundary with structured error (Patch B / RESUME-01)', async () => {
    await assert.rejects(
      async () => {
        await commitAcceptedArtifact({
          conversationId: 'dummy-conv',
          pipelineRunId: 'dummy-run',
          stage: 'Architect',
          filePath: 'architecture.md',
          content: '### Tech Stack\nReact\n',
          contractName: 'ArchitectureArtifact', // Legacy wrong name
        });
      },
      /Canonical Contract Conflict: Caller supplied contract name "ArchitectureArtifact" for stage "Architect", but canonical contract registry mandates "ArchitectureOutput"/
    );
  });

  /** Verifies getTargetLanguagePolicy selects the right language and rules from file extension. */
  it('determines language policy accurately by file extension (Patch SAFE-F2A)', () => {
    const jsPolicy = getTargetLanguagePolicy('src/app.js');
    assert.strictEqual(jsPolicy.language, 'javascript');
    assert.ok(jsPolicy.rules.some((r) => r.includes('ECMAScript')));
    assert.ok(jsPolicy.rules.some((r) => r.includes('as Type')));

    const tsPolicy = getTargetLanguagePolicy('src/app.ts');
    assert.strictEqual(tsPolicy.language, 'typescript');

    const htmlPolicy = getTargetLanguagePolicy('index.html');
    assert.strictEqual(htmlPolicy.language, 'html');

    const jsonPolicy = getTargetLanguagePolicy('package.json');
    assert.strictEqual(jsonPolicy.language, 'json');
  });

  /** Verifies extractRepairPlanFromDebuggerOutput targets Patches Applied files and ignores diagnostic-only mentions. */
  it('extracts repair plan prioritizing Patches Applied including root manifests (Patch SAFE-F1R)', () => {
    const debuggerOutput = `### Issues Addressed
Diagnostic error in src/lib/unused.ts when referencing global config.

### Patches Applied
- File: package.json
  Fixed scripts and dependencies.
- File: index.html
  Added missing input tag.

### Verification
Syntax check passed.`;

    const plan = extractRepairPlanFromDebuggerOutput(
      debuggerOutput,
      'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
      []
    );

    assert.ok(plan.affectedFiles.includes('package.json'));
    assert.ok(plan.affectedFiles.includes('index.html'));
    // Should NOT extract src/lib/unused.ts which was only in diagnostic explanation
    assert.strictEqual(plan.affectedFiles.includes('src/lib/unused.ts'), false);
  });

  /** Verifies tiered StageInputPolicy warns on missing optional specs while blocking missing required inputs. */
  it('supports tiered StageInputPolicy allowing optional specs with WARN while blocking missing REQUIRED inputs', () => {
    const coderPolicy = getStageInputPolicy('Coder');
    assert.ok(coderPolicy.required.some((r) => r.artifactType === 'blueprint.md'));
    assert.ok(coderPolicy.optional.some((r) => r.artifactType === 'backend_spec.md'));
    assert.ok(coderPolicy.optional.some((r) => r.artifactType === 'ui_spec.md'));

    const coderContract = getStageContract('Coder');
    const bpVersion = getStageContract('Blueprinter').version;
    const archVersion = getStageContract('Architect').version;
    const partialRes = checkInputPolicyCompatibility({
      stageName: 'Coder',
      requiredInputs: coderContract.inputArtifacts,
      resolvedInputs: {
        'blueprint.md': { contractName: 'BlueprintOutput', contractVersion: bpVersion },
        'architecture.md': { contractName: 'ArchitectureOutput', contractVersion: archVersion },
      },
    });
    assert.strictEqual(partialRes.compatible, true);
    assert.strictEqual(partialRes.warnings.length, 2);
    assert.ok(partialRes.warnings.every((w) => w.includes('[AGENT_ASSUMPTION | OVERRIDABLE]')));

    assert.doesNotThrow(() =>
      assertInputCompatibility({
        stageName: 'Coder',
        requiredInputs: coderContract.inputArtifacts,
        resolvedInputs: {
          'blueprint.md': { contractName: 'BlueprintOutput', contractVersion: bpVersion },
          'architecture.md': { contractName: 'ArchitectureOutput', contractVersion: archVersion },
        },
      })
    );

    assert.throws(
      () =>
        assertInputCompatibility({
          stageName: 'Coder',
          requiredInputs: coderContract.inputArtifacts,
          resolvedInputs: {
            'architecture.md': { contractName: 'ArchitectureOutput', contractVersion: archVersion },
          },
        }),
      /Required input artifact blueprint\.md \(BlueprintOutput\) is missing/
    );
  });

  /** Verifies evaluateContextIntegrity blocks prompts where AGENT_ASSUMPTION leaks into MANDATORY REQUIREMENTS. */
  it('blocks provenance violations when AGENT_ASSUMPTION leaks into MANDATORY REQUIREMENTS', () => {
    const leaked = evaluateContextIntegrity({
      conversationId: 'c1',
      pipelineRunId: 'r1',
      agentName: 'Coder',
      mode: 'EXECUTION',
      stageName: 'Coder',
      assignment: 'Implement src/index.ts',
      systemContext: 'Base system instructions\nOutput strictly matches required stage contract schema.',
      userContext: '=== MANDATORY REQUIREMENTS ===\n- [AGENT_ASSUMPTION | OVERRIDABLE] Use Postgres',
      sourceRefs: [
        { kind: 'ARTIFACT', id: 'blueprint.md', contentHash: 'abc12345' },
      ],
      mandatoryReqCodes: [],
      requiredArtifactNames: ['blueprint.md'],
      expectedArtifactHashes: { 'blueprint.md': 'abc12345' },
      cacheHit: false,
      estimatedInputTokens: 400,
      maxInputTokens: 4000,
    });

    assert.strictEqual(leaked.status, 'BLOCKED');
    assert.ok(leaked.blockers.some((b) => /Provenance violation/i.test(b)));
  });
});
