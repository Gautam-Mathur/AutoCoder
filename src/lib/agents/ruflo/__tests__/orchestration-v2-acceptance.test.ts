import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { parseArchitecture } from '../architecture-parser';
import {
  challengeIssueProposal,
  challengeValidatorFindingAsFalsePositive,
  evaluateFindingGrounding,
  finalizeExpertDeliverableOutflow,
  getCanonicalManifest,
  getOrCreateMeetingRoom,
  proposeDecisionRecord,
  proposeRequirementChange,
  reconstructDeliverableAuditTrail,
  recordCorrectionAndRevalidation,
  registerAuthoritativeRequirement,
  renderProjectFilesFromManifest,
  renderProjectTreeFromManifest,
  resolveIssueByQueen,
  resolveRequirementSourceConflict,
  runChallengeResolutionCycle,
  runFourLayerPreFlightValidation,
  runStageSelfCheck,
  selectDependencyAwareAgents,
  selectOrganicSpecialists,
  STAGE_DELIVERABLE_CONTRACTS,
  submitStructuredContribution,
  syncManifestFromArchitecture,
  updateDecisionStatus,
  updateManifestFileState,
  validateManifestStateIntegrity,
  validateReviewerFindingsIntegrity,
} from '../meeting-room';

describe('AutoCoder Orchestration Intelligence, Requirement Integrity & Self-Healing V2 (Tests 1–20)', () => {
  const createdConvIds: string[] = [];

  async function createTestConv(suffix: string, prompt = 'Build a task tracker with Kanban columns and server persistence') {
    const id = `test-v2-${suffix}-${Date.now()}`;
    createdConvIds.push(id);
    await prisma.conversation.create({
      data: {
        id,
        title: `V2 Suite ${suffix}`,
        status: 'Running',
        currentStage: 'Architect',
        originalPrompt: prompt,
      },
    });
    return id;
  }

  after(async () => {
    for (const id of createdConvIds) {
      await prisma.requirementChangeRecord.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.canonicalArtifactEntry.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.validationFindingRecord.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.repairPacketRecord.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.expertDeliverableOutflow.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.resolutionBrief.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.collaborationIssue.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.requirementTraceItem.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.challengeResolution.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.artifactRevision.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
    }
  });

  it('Test 1: Requirement source hierarchy detects conflicts and applies precedence or escalates to Queen', async () => {
    // Clear hierarchy: USER_PROMPT (rank 2) overrides downstream architecture.md (rank 6)
    const hierarchyRes = resolveRequirementSourceConflict({
      topic: 'Authentication',
      claims: [
        { source: 'architecture.md', topic: 'Authentication', value: 'None', evidence: 'architecture.md line 8' },
        { source: 'USER_PROMPT', topic: 'Authentication', value: 'JWT Required', evidence: 'Original prompt' },
      ],
    });
    assert.strictEqual(hierarchyRes.hasConflict, true);
    assert.strictEqual(hierarchyRes.resolutionType, 'AUTHORITATIVE_HIERARCHY_APPLIED');
    assert.strictEqual(hierarchyRes.authoritativeClaim?.value, 'JWT Required');
    assert.strictEqual(hierarchyRes.overriddenClaims.length, 1);

    // Same-tier peer conflict escalates to Queen instead of arbitrary choice
    const peerConflict = resolveRequirementSourceConflict({
      topic: 'Authentication',
      claims: [
        { source: 'requirements.md', topic: 'Authentication', value: 'Session Cookies', evidence: 'requirements.md' },
        { source: 'requirements.md', topic: 'Authentication', value: 'Stateless Bearer JWT', evidence: 'requirements.md addendum' },
      ],
    });
    assert.strictEqual(peerConflict.hasConflict, true);
    assert.strictEqual(peerConflict.resolutionType, 'CONFLICT_REQUIRES_QUEEN');
  });

  it('Tests 2 & 3: Prevents Requirement Inflation & enforces formal Requirement Change Control with versioning', async () => {
    const convId = await createTestConv('req-integrity');
    const req = await registerAuthoritativeRequirement({
      conversationId: convId,
      reqCode: 'R-01',
      source: 'USER_PROMPT',
      exactText: 'Users sign up with email and password.',
      category: 'EXPLICIT',
      priority: 'CRITICAL',
      responsibleAgent: 'System',
      status: 'APPROVED',
      lockOnApprove: true,
    });
    assert.strictEqual(req.isLocked, true);
    assert.strictEqual(req.version, 1);

    // Test 2a: Register optional enhancement, then verify downstream agent cannot silently promote to EXPLICIT
    await registerAuthoritativeRequirement({
      conversationId: convId,
      reqCode: 'R-02',
      source: 'AGENT_RECOMMENDATION',
      exactText: 'Add optional profile bio field',
      category: 'OPTIONAL',
    });
    await assert.rejects(
      async () =>
        registerAuthoritativeRequirement({
          conversationId: convId,
          reqCode: 'R-02',
          source: 'architecture.md',
          exactText: 'Add optional profile bio field',
          category: 'EXPLICIT',
        }),
      /Requirement Integrity Error|Requirement Inflation Blocked/
    );

    // Test 2b: Validator asserting missing `User.name` or shipping addresses when NOT in requirements downgrades to RECOMMENDATION
    const grounded = await evaluateFindingGrounding({
      conversationId: convId,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      proposedClassification: 'EXPLICIT_REQUIREMENT_VIOLATION',
      description: 'User model does not have a name field or shipping address.',
      evidenceLocation: 'backend_spec.md -> User model',
      expectedCondition: 'Include name and shipping address fields',
      actualCondition: 'Only id, email, passwordHash present',
      impact: 'Convention mismatch',
      responsibleAgent: 'System',
      requiredCorrection: 'Add name field',
      acceptanceCriteria: 'User model has name',
    });
    assert.strictEqual(grounded.classification, 'RECOMMENDATION');
    assert.strictEqual(grounded.isMandatory, false);
    assert.strictEqual(grounded.downgradedFromViolation, true);

    // Test 3: Locked requirement cannot silently mutate without RequirementChangeRecord
    await assert.rejects(
      async () =>
        registerAuthoritativeRequirement({
          conversationId: convId,
          reqCode: 'R-01',
          source: 'USER_PROMPT',
          exactText: 'Users log in with magic links only.',
          category: 'EXPLICIT',
        }),
      /Requirement Change Control Violation/
    );

    const changed = await proposeRequirementChange({
      conversationId: convId,
      reqCode: 'R-01',
      proposedRequirement: 'Users authenticate with email, password, and optional TOTP.',
      reason: 'Approved explicit security enhancement',
      originatingActor: 'Security',
      impactedArtifacts: ['requirements.md', 'backend_spec.md'],
      impactedStages: ['System', 'Coder'],
      queenDecision: 'APPROVED',
      decidedBy: 'Queen',
      decisionRationale: 'Approved with explicit versioning',
    });
    assert.strictEqual(changed.updatedRequirement.version, 2);
    assert.strictEqual(changed.supersededVersion, 1);
    const history = JSON.parse(changed.updatedRequirement.versionHistoryJson);
    assert.strictEqual(history[0].status, 'SUPERSEDED');
  });

  it('Tests 4, 5, 6 & 16: Consolidates duplicate challenges, suppresses empty agreement repeats, routes only relevant specialists, and enforces solutions', async () => {
    const convId = await createTestConv('routing-dedup');
    const room = await getOrCreateMeetingRoom({ conversationId: convId, stageName: 'System' });

    // Tests 5 & 16: Missing prisma/schema.prisma routes ONLY materially affected specialists (Designer NOT included!)
    const schemaRouted = selectDependencyAwareAgents('System', [
      'prisma/schema.prisma is missing from the System deliverable.',
    ]);
    assert.ok(schemaRouted.includes('System'));
    assert.ok(schemaRouted.includes('Coder'));
    assert.ok(schemaRouted.includes('Tester'));
    assert.ok(schemaRouted.includes('Reviewer'));
    assert.ok(!schemaRouted.includes('Designer'));

    const organicSchema = selectOrganicSpecialists({
      problem: 'prisma/schema.prisma database entity relation mapping',
      primaryOwner: 'System',
    });
    assert.ok(!organicSchema.includes('Designer'));

    // Test 6: Reject specialist challenge with no actionable corrective alternative
    const first = await submitStructuredContribution({
      conversationId: convId,
      roomId: room.id,
      authorName: 'Reviewer',
      title: 'Missing schema artifact',
      problem: 'prisma/schema.prisma is missing from the System deliverable.',
      evidence: 'System produced prose backend_spec.md without concrete prisma/schema.prisma models.',
      impact: 'Blocks Blueprinter and Coder.',
      proposedSolution: 'Generate complete prisma/schema.prisma with Task and Column models and foreign keys.',
      acceptanceCriteria: 'prisma/schema.prisma exists and validates cleanly.',
      responsibleOwner: 'System',
    });
    assert.strictEqual(first.consolidated, false);

    // Same issue with distinct impact (Coder) attaches to same ISSUE-001
    const second = await submitStructuredContribution({
      conversationId: convId,
      roomId: room.id,
      authorName: 'Coder',
      problem: 'prisma/schema.prisma is missing from the System deliverable.',
      evidence: 'Prisma client generation fails without prisma/schema.prisma datasource and models.',
      impact: 'Cannot compile database queries.',
      proposedSolution: 'Expose prisma/schema.prisma with SQLite/PostgreSQL datasource and Task relations.',
      acceptanceCriteria: 'prisma validate exits 0.',
    });
    assert.strictEqual(second.consolidated, true);
    assert.strictEqual(second.duplicateSuppressed, false);
    assert.strictEqual(second.issue.issueCode, first.issue.issueCode);

    // Test 4: Pure repetition without new evidence/solution is suppressed and recorded as acknowledgement
    const repeated = await submitStructuredContribution({
      conversationId: convId,
      roomId: room.id,
      authorName: 'Tester',
      problem: 'prisma/schema.prisma is missing from the System deliverable.',
      evidence: 'Prisma client generation fails without prisma/schema.prisma datasource and models.',
      impact: 'Blocks verification.',
      proposedSolution: 'Expose prisma/schema.prisma with SQLite/PostgreSQL datasource and Task relations.',
      acceptanceCriteria: 'prisma validate exits 0.',
    });
    assert.strictEqual(repeated.consolidated, true);
    assert.strictEqual(repeated.duplicateSuppressed, true);
    assert.strictEqual(repeated.issue.suppressedRepeats, 1);

    await assert.rejects(
      async () =>
        challengeIssueProposal({
          conversationId: convId,
          issueCode: first.issue.issueCode,
          challengerAgent: 'Security',
          reason: 'Schema lacks explicit cascade rule',
          evidence: 'Missing onDelete clause',
          // Missing alternativeProposal!
        }),
      /must propose a concrete corrective alternative/
    );
  });

  it('Tests 7, 8 & 9: Diagnoses root cause with Repair Packets, blocks unchanged retries, and waives Validator False Positives', async () => {
    const convId = await createTestConv('repair-fp');
    const draftArch = `### Tech Stack
- **Frontend**: Next.js
- **Backend**: Next.js Route Handlers
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: None`;

    // Test 7 & 8: Failure diagnosis & unchanged retry blocking
    const cycle1 = await runChallengeResolutionCycle({
      conversationId: convId,
      stageName: 'Architect',
      validationErrors: ['Architecture Contract Error: Missing "### Project Folder Structure" section.'],
      candidateContent: draftArch,
      maxRetries: 3,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(cycle1.allowRetry, true);

    const repairPackets = await prisma.repairPacketRecord.findMany({
      where: { conversationId: convId },
    });
    assert.ok(repairPackets.length >= 1);
    assert.strictEqual(repairPackets[0].failureCategory, 'SCHEMA_VALIDATION_FAILURE');

    // Exact unchanged artifact cannot retry again!
    const cycle2Unchanged = await runChallengeResolutionCycle({
      conversationId: convId,
      stageName: 'Architect',
      validationErrors: ['Architecture Contract Error: Missing "### Project Folder Structure" section.'],
      candidateContent: draftArch,
      maxRetries: 3,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(cycle2Unchanged.allowRetry, false);
    assert.strictEqual(cycle2Unchanged.duplicateBlocked, true);
    assert.strictEqual(cycle2Unchanged.lifecycleState, 'HALTED_DUPLICATE');

    // Test 9: Validator false positive waived cleanly when rule is unsupported by requirements & stage contract
    const fakeFinding = await prisma.validationFindingRecord.create({
      data: {
        conversationId: convId,
        stageName: 'System',
        artifactName: 'backend_spec.md',
        artifactVersion: 1,
        findingCode: 'FND-FAKE-99',
        classification: 'STAGE_CONTRACT_VIOLATION',
        requirementOrRule: 'UNSUPPORTED_RULE',
        exactSource: 'Unknown',
        evidenceLocation: 'backend_spec.md',
        expectedCondition: 'Must have Kubernetes Helm chart',
        actualCondition: 'Missing Kubernetes Helm chart',
        impact: 'None',
        responsibleAgent: 'System',
        requiredCorrection: 'Add Helm chart',
        acceptanceCriteria: 'Helm exists',
        isMandatory: true,
      },
    });
    const fpRes = await challengeValidatorFindingAsFalsePositive({
      conversationId: convId,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      artifactVersion: 1,
      findingCode: fakeFinding.findingCode,
      agentEvidence: 'Neither User prompt nor System stage contract requires Helm charts.',
      actingAgent: 'System',
    });
    assert.strictEqual(fpRes.isFalsePositive, true);
    assert.strictEqual(fpRes.action, 'VALIDATOR_RULE_WAIVED_AND_ARTIFACT_PRESERVED');
    assert.strictEqual(fpRes.finding.waivedAsFalsePositive, true);
    assert.strictEqual(fpRes.finding.isMandatory, false);
  });

  it('Tests 10, 11 & 12: Canonical Manifest Single Source of Truth, Planned vs Created states, and Spec vs Actual File stage contracts', async () => {
    const convId = await createTestConv('manifest-sync');
    const validArch = `### Tech Stack
- **Frontend**: Next.js App Router
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js Route Handlers
- **Backend Entry Point**: src/app/api/tasks/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: None

### Project Folder Structure
project-root/
├── prisma/
│   └── schema.prisma
└── src/
    └── app/
        ├── api/
        │   └── tasks/
        │       └── route.ts
        └── page.tsx

### Project Files
- prisma/schema.prisma
- src/app/api/tasks/route.ts
- src/app/page.tsx

### Modules
**Frontend Module**
- Responsibility: Task UI
- Owned Files: src/app/page.tsx
- Depends On: Backend Module
- Supports Features: Kanban UI

**Backend Module**
- Responsibility: Persistence & API
- Owned Files: prisma/schema.prisma, src/app/api/tasks/route.ts
- Depends On: None
- Supports Features: Persistence

### Conventions
- **Naming**: camelCase`;

    await syncManifestFromArchitecture({
      conversationId: convId,
      architectureContent: validArch,
    });
    const manifestPlanned = await getCanonicalManifest(convId);
    assert.strictEqual(manifestPlanned.length, 3);
    // Test 11: Files planned in architecture are STRICTLY PLANNED, NEVER CREATED!
    assert.ok(manifestPlanned.every((m) => m.creationStatus === 'PLANNED'));

    // Test 10: Single source of truth generates agreeing tree and inventory
    const generatedFilesList = renderProjectFilesFromManifest(manifestPlanned);
    const generatedTree = renderProjectTreeFromManifest(manifestPlanned);
    for (const fp of generatedFilesList) {
      const base = fp.split('/').pop()!;
      assert.ok(generatedTree.includes(base), `Generated tree missing ${base}`);
    }

    // Materialize one file in manifest -> transitions only that file to CREATED
    await updateManifestFileState({
      conversationId: convId,
      filePath: 'prisma/schema.prisma',
      creationStatus: 'CREATED',
      responsibleAgent: 'System',
    });
    const updatedManifest = await getCanonicalManifest(convId);
    const stateIntegrity = validateManifestStateIntegrity(updatedManifest);
    assert.strictEqual(stateIntegrity.valid, true);
    assert.deepStrictEqual(stateIntegrity.materializedFiles, ['prisma/schema.prisma']);
    assert.strictEqual(stateIntegrity.plannedFiles.length, 2);

    // Test 12: Stage contracts distinguish specification vs actual file
    assert.strictEqual(STAGE_DELIVERABLE_CONTRACTS.System.expectedArtifacts[0].kind, 'SPECIFICATION');
    assert.strictEqual(STAGE_DELIVERABLE_CONTRACTS.Coder.expectedArtifacts[0].kind, 'ACTUAL_FILE');
    const parsedCheck = parseArchitecture(validArch);
    assert.strictEqual(parsedCheck.parserErrors.length, 0);
    const selfCheck = runStageSelfCheck({ stageName: 'Architect', content: validArch });
    assert.strictEqual(selfCheck.complete, true);
  });

  it('Tests 13, 14, 15, 17, 18, 19 & 20: Pre-flight validation, Finding caching, Decision consistency, Reviewer integrity, Expert outflow & E2E recovery', async () => {
    const convId = await createTestConv('e2e-recovery');
    const room = await getOrCreateMeetingRoom({ conversationId: convId, stageName: 'Architect' });

    // Incomplete architecture missing ### Conventions and ### Project Files
    const brokenArch = `### Tech Stack
- **Frontend**: Next.js
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: None
- **Backend Entry Point**: None
- **Database**: None
- **ORM**: None
- **Authentication**: None

### Project Folder Structure
project-root/
└── src/
    └── app/
        └── page.tsx

### Modules
**Frontend Module**
- Responsibility: Render UI
- Owned Files: src/app/page.tsx
- Depends On: None`;

    // Test 13: Pre-Flight catches deterministic structural failures BEFORE review
    const preflight1 = await runFourLayerPreFlightValidation({
      conversationId: convId,
      pipelineRunId: 'run-v2-e2e',
      stageName: 'Architect',
      artifactName: 'architecture.md',
      artifactVersion: 1,
      candidateContent: brokenArch,
      contentHash: 'hash-v1',
    });
    assert.strictEqual(preflight1.passed, false);
    assert.ok(preflight1.newFindingsRecorded >= 1);

    // Test 14: Re-running on SAME version reuses cached findings without rediscovery
    const preflight1Repeat = await runFourLayerPreFlightValidation({
      conversationId: convId,
      pipelineRunId: 'run-v2-e2e',
      stageName: 'Architect',
      artifactName: 'architecture.md',
      artifactVersion: 1,
      candidateContent: brokenArch,
      contentHash: 'hash-v1',
    });
    assert.strictEqual(preflight1Repeat.newFindingsRecorded, 0);
    assert.ok(preflight1Repeat.cachedFindingsReused >= 1);

    // Test 17: Reviewer Integrity rejects invented requirement & self-assigned ownership
    const revIntegrityFail = validateReviewerFindingsIntegrity({
      findings: [
        { description: 'Add dark mode toggle', evidence: 'Checked UI', assignedOwner: 'Reviewer' },
      ],
    });
    assert.strictEqual(revIntegrityFail.valid, false);
    assert.ok(revIntegrityFail.rejectedViolations.length >= 1);

    // Test 15: Decision consistency / anti-oscillation on ACCEPTED decision
    const dec = await proposeDecisionRecord({
      roomId: room.id,
      title: 'Canonical Frontend Architecture',
      context: 'App layout',
      problem: 'Missing conventions & Project Files section',
      decision: 'Use Next.js App Router with explicit Project Files section and single module ownership.',
      proposedBy: 'Queen',
      status: 'ACCEPTED',
    });
    await assert.rejects(
      async () =>
        updateDecisionStatus({
          decisionId: dec.id,
          status: 'ACCEPTED',
          actor: 'Queen',
          finalDecisionText: 'Switch completely to Remix and Vue monolith instead.',
        }),
      /Decision Consistency Error/
    );

    // Test 20: E2E Recovery — Challenge Resolution -> Targeted Correction -> Validated Version 2 -> RESUMPTION -> Outflow
    const challengeRes = await runChallengeResolutionCycle({
      conversationId: convId,
      pipelineRunId: 'run-v2-e2e',
      stageName: 'Architect',
      validationErrors: preflight1.allErrors,
      candidateContent: brokenArch,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(challengeRes.allowRetry, true);

    const fixedArch = `${brokenArch.replace('### Modules', '### Project Files\n- src/app/page.tsx\n\n### Modules')}\n\n### Conventions\n- **Naming**: camelCase`;
    const preflight2 = await runFourLayerPreFlightValidation({
      conversationId: convId,
      pipelineRunId: 'run-v2-e2e',
      stageName: 'Architect',
      artifactName: 'architecture.md',
      artifactVersion: 2,
      candidateContent: fixedArch,
      contentHash: 'hash-v2',
    });
    assert.strictEqual(preflight2.passed, true);

    const reval = await recordCorrectionAndRevalidation({
      resolutionId: challengeRes.resolutionId,
      conversationId: convId,
      stageName: 'Architect',
      revisedContent: fixedArch,
      previousContent: brokenArch,
      passed: true,
    });
    assert.strictEqual(reval.lifecycleState, 'RESUMPTION');
    assert.strictEqual(reval.artifactChanged, true);

    // Test 18 & 19: Expert-owned outflow + full Auditability
    await assert.rejects(
      async () =>
        finalizeExpertDeliverableOutflow({
          conversationId: convId,
          stageName: 'Architect',
          responsibleAgent: 'Architect',
          actingActor: 'Reviewer',
          deliverableName: 'architecture.md',
          technicalApproach: 'Next.js App Router',
          workCompleted: 'Architecture finalized',
          verificationEvidence: 'Pre-flight passed',
          readiness: 'READY',
          readinessRationale: 'Ready',
        }),
      /Ownership Exception/
    );

    const outflow = await finalizeExpertDeliverableOutflow({
      conversationId: convId,
      stageName: 'Architect',
      responsibleAgent: 'Architect',
      actingActor: 'Architect',
      deliverableName: 'architecture.md',
      technicalApproach: 'Next.js App Router',
      workCompleted: 'Architecture fixed and validated',
      filesProduced: ['architecture.md'],
      verificationEvidence: 'Pre-flight v2 + Revalidation RESUMPTION passed',
      reviewerStatus: 'PASS',
      readiness: 'READY',
      readinessRationale: 'All structural and contract criteria satisfied.',
      nextAgent: 'System',
    });
    assert.strictEqual(outflow.responsibleAgent, 'Architect');
    assert.strictEqual(outflow.expertReadiness, 'READY');

    const auditTrail = await reconstructDeliverableAuditTrail(convId, 'Architect');
    assert.strictEqual(auditTrail.expertDeliverableOutflows.length, 1);
  });
});
