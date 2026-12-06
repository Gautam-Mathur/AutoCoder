import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { prisma } from '../../../db';
import { validateArchitectureArtifact } from '../spec-contract';
import {
  challengeIssueProposal,
  EXPERT_SELF_DECLARATION,
  extractRequirementTraceabilityMatrix,
  finalizeExpertDeliverableOutflow,
  formatResolutionBriefForDownstreamPrompt,
  getOrCreateMeetingRoom,
  reconstructDeliverableAuditTrail,
  resolveIssueByQueen,
  respondToReviewerFinding,
  runChallengeResolutionCycle,
  runIndependentReviewerAssessment,
  selectOrganicSpecialists,
  submitStructuredContribution,
  synthesizeResolutionBrief,
  verifyQueenRequirementCompliance,
} from '../meeting-room';

describe('Organic Agent Collaboration, Decision Synthesis & Expert-Owned Delivery (Tests 1–20)', () => {
  const seedWorkspace = async (tag: string, prompt = 'Build a Kanban workspace with drag-and-drop columns and server-side persistent task ordering.') => {
    const cid = `org-${tag}-${crypto.randomUUID().slice(0, 8)}`;
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Organic Collaboration (${tag})`,
        status: 'Active',
        currentStage: 'Blueprinter',
        originalPrompt: prompt,
      },
    });
    const run = await prisma.pipelineRun.create({
      data: { conversationId: cid, state: 'RUNNING', currentStage: 'Blueprinter' },
    });
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Blueprinter',
    });
    return { cid, run, room };
  };

  it('Tests 1, 2, 3, 4: organic participation, structured contributions, duplicate consolidation, constructive disagreement & Queen decision', async () => {
    const { cid, run, room } = await seedWorkspace('t1-t4');

    // Test 1: Only DB-relevant specialists participate, not all 11 blindly
    const dbSpecialists = selectOrganicSpecialists({
      problem: 'Persist Kanban task ordering in SQLite Prisma database across columns',
      category: 'database',
    });
    assert.ok(dbSpecialists.includes('System'));
    assert.ok(dbSpecialists.includes('Architect'));
    assert.ok(!dbSpecialists.includes('Designer'));
    assert.ok(dbSpecialists.length <= 6);

    // Test 2: Structured contribution creates ISSUE-001
    const c1 = await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'System',
      title: 'Task ordering persistence missing',
      problem: 'Task drag-and-drop ordering is not persisted in database schema or API contract.',
      evidence: 'Inspected draft backend_spec.md: Task model omits integer position column.',
      impact: 'Page reload loses Kanban card order inside columns.',
      proposedSolution: 'Add Int position field with indexed composite constraint on Task.',
      alternatives: ['Linked-list nextId pointers', 'Lexorank fractional strings'],
      dependencies: ['prisma/schema.prisma', 'src/app/api/tasks/route.ts'],
      acceptanceCriteria: 'GET /api/tasks returns tasks ordered ascending by column position after reload.',
      confidence: 'HIGH',
      evidenceStatus: 'VERIFIED',
    });
    assert.strictEqual(c1.consolidated, false);
    assert.strictEqual(c1.issue.issueCode, 'ISSUE-001');

    // Test 4: Duplicate problem description consolidates under ISSUE-001 instead of spawning ISSUE-002
    const c2 = await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'Tester',
      problem: 'Task drag-and-drop ordering is not persisted in database schema or API contract after reload.',
      evidence: 'Missing position persistence verification case.',
      impact: 'Reorder regression.',
      proposedSolution: 'Verify transactional position update endpoint.',
      acceptanceCriteria: 'Persisted order verified in integration test.',
      confidence: 'HIGH',
      evidenceStatus: 'INFERRED',
    });
    assert.strictEqual(c2.consolidated, true);
    assert.strictEqual(c2.issue.issueCode, 'ISSUE-001');

    // Test 3: Constructive challenge + Queen decision resolution
    const challenged = await challengeIssueProposal({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      challengerAgent: 'Coder',
      reason: 'Contiguous integer indexing requires transactional bulk reindex on drag reorder.',
      evidence: 'Multiple row updates risk race without Prisma $transaction.',
      alternativeProposal: 'Wrap integer position shift inside prisma.$transaction([ ... ]).',
    });
    assert.strictEqual(challenged.status, 'CHALLENGED');

    // Non-Queen cannot close issue as ACCEPTED
    await assert.rejects(
      () =>
        resolveIssueByQueen({
          conversationId: cid,
          issueCode: 'ISSUE-001',
          actingAgent: 'Coder',
          targetStatus: 'ACCEPTED',
          decisionSummary: 'Use transaction',
          decisionRationale: 'Atomic',
          responsibleOwner: 'System',
        }),
      /Authority Exception/
    );

    const resolved = await resolveIssueByQueen({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      actingAgent: 'Queen',
      targetStatus: 'ACCEPTED',
      decisionSummary: 'Persist integer position on Task and wrap updates in prisma.$transaction.',
      decisionRationale: 'Prevents partial column ordering states and fulfills persistence requirement cleanly.',
      responsibleOwner: 'Blueprinter',
      acceptanceCriteria: 'Task.position defined and transactional reorder endpoint specified.',
    });
    assert.strictEqual(resolved.status, 'ACCEPTED');
    assert.strictEqual(resolved.queenResolvedBy, 'Queen');
  });

  it('Tests 5, 6, 7: Resolution Brief synthesis, structured downstream context handoff & requirement invention prevention', async () => {
    const promptNoAuth = 'Build a Kanban workspace with server-side persistent task ordering across columns.';
    const { cid, run, room } = await seedWorkspace('t5-t7', promptNoAuth);

    const matrix = await extractRequirementTraceabilityMatrix({
      conversationId: cid,
      pipelineRunId: run.id,
      userPrompt: promptNoAuth,
      requirementsMd: '1. User can log in with JWT session\n2. Tasks persist ordering across columns',
    });

    // Test 7 & Section 4.1: Server-side persistence does NOT invent mandatory authentication!
    assert.ok(matrix.length >= 1);
    assert.ok(
      !matrix.some((m) => /\bjwt|authentication|log in\b/i.test(m.originalRequirement)),
      'Must NOT invent authentication requirement solely because persistence was requested'
    );

    // Omitting persistence fails Queen compliance
    const badCompliance = await verifyQueenRequirementCompliance({
      conversationId: cid,
      deliverableContent: '### File: src/app/page.tsx\nRenders static client-only cards with no server state.',
      artifactName: 'blueprint.md',
    });
    assert.strictEqual(badCompliance.compliant, false);
    assert.ok(badCompliance.missingReqCodes.length >= 1);

    await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'System',
      problem: 'Persist column task ordering via Task.position.',
      evidence: 'User prompt requirement',
      impact: 'Required feature',
      proposedSolution: 'Add Task.position Int',
      acceptanceCriteria: 'Task ordering persisted in SQLite',
      relatedReqIds: [matrix[0].reqCode],
    });
    await resolveIssueByQueen({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      actingAgent: 'Queen',
      targetStatus: 'ACCEPTED',
      decisionSummary: 'Adopt Task.position server-side ordering contract',
      decisionRationale: 'Matches R-01',
      responsibleOwner: 'Blueprinter',
    });

    // Test 5: Resolution Brief persistence with A-K fields
    const brief = await synthesizeResolutionBrief({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      stageName: 'Blueprinter',
      projectName: 'Kanban Workspace',
      originalObjective: promptNoAuth,
      nextAgent: 'Coder',
    });
    assert.strictEqual(brief.version, 1);
    assert.ok(JSON.parse(brief.queenDecisionsJson).length >= 1);
    assert.ok(JSON.parse(brief.traceabilityJson).length >= 1);

    // Test 6: Context handoff formatting
    const contextPkg = formatResolutionBriefForDownstreamPrompt(brief, {
      responsibleAgent: 'Blueprinter',
      deliverableName: 'blueprint.md',
      expertReadiness: 'READY',
      handoffInstructions: 'Implement Task.position reorder route',
    });
    assert.ok(contextPkg.includes('RESOLUTION BRIEF v1'));
    assert.ok(contextPkg.includes('Adopt Task.position server-side ordering contract'));
    assert.ok(contextPkg.includes('PREVIOUS AGENT EXPERT OUTFLOW'));
  });

  it('Tests 8, 9, 10, 11, 12, 13, 14, 18, 20: Reviewer audit + Queen challenge, expert-only outflow ownership across stages, readiness & disagreement handling', async () => {
    const { cid, run } = await seedWorkspace('t8-t14-ownership');
    await extractRequirementTraceabilityMatrix({
      conversationId: cid,
      pipelineRunId: run.id,
      userPrompt: 'Build Kanban board with persistent task ordering',
    });

    // Test 8 & 9: Reviewer challenges Queen without redesigning deliverable
    const revAudit = await runIndependentReviewerAssessment({
      conversationId: cid,
      deliverableOwner: 'Blueprinter',
      deliverableName: 'blueprint.md',
      deliverableContent: '### File: src/app/page.tsx\nRenders static board visually.',
      userPrompt: 'Build Kanban board with persistent task ordering',
      inferenceTurnFn: async () =>
        ({
          content: JSON.stringify({
            status: 'PASS', // Even if model attempts PASS, deterministic compliance FAIL blocks it!
            findings: [
              {
                reqCode: 'R-01',
                description: 'rewrite the deliverable using Redis pub/sub', // Test 9: redesign attempt stripped!
                evidence: 'Attempted redesign',
              },
            ],
            questionToQueen: 'R-01 requires persistent task ordering. Queen, does this blueprint satisfy R-01?',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        }) as any,
    });
    assert.strictEqual(revAudit.status, 'FAIL');
    assert.strictEqual(revAudit.redesignedSolutionAttemptBlocked, true);
    assert.ok(revAudit.questionToQueen?.includes('R-01'));

    // Test 10, 11, 18: Neither Queen nor Reviewer can write/finalize Blueprinter's outflow!
    await assert.rejects(
      () =>
        finalizeExpertDeliverableOutflow({
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'Blueprinter',
          responsibleAgent: 'Blueprinter',
          actingActor: 'Queen',
          deliverableName: 'blueprint.md',
          technicalApproach: 'Spec',
          workCompleted: 'Wrote spec',
          verificationEvidence: 'Check',
          readiness: 'READY',
          readinessRationale: 'Done',
        }),
      /Ownership Exception/
    );
    await assert.rejects(
      () =>
        finalizeExpertDeliverableOutflow({
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'Blueprinter',
          responsibleAgent: 'Blueprinter',
          actingActor: 'Reviewer',
          deliverableName: 'blueprint.md',
          technicalApproach: 'Spec',
          workCompleted: 'Wrote spec',
          verificationEvidence: 'Check',
          readiness: 'READY',
          readinessRationale: 'Done',
        }),
      /Ownership Exception/
    );

    // Test 12: Responsible agent cannot claim READY when Reviewer status is FAIL
    await assert.rejects(
      () =>
        finalizeExpertDeliverableOutflow({
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'Blueprinter',
          responsibleAgent: 'Blueprinter',
          actingActor: 'Blueprinter',
          deliverableName: 'blueprint.md',
          technicalApproach: 'Spec',
          workCompleted: 'Spec without persistence',
          verificationEvidence: 'Static check',
          reviewerStatus: 'FAIL',
          readiness: 'READY',
          readinessRationale: 'Premature readiness',
        }),
      /Readiness Integrity Exception/
    );

    // Responsible expert CAN declare NOT_READY or READY_WITH_DOCUMENTED_LIMITATIONS, contest finding, then finalize READY after PASS
    const draftOutflow = await finalizeExpertDeliverableOutflow({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Blueprinter',
      responsibleAgent: 'Blueprinter',
      actingActor: 'Blueprinter',
      deliverableName: 'blueprint.md',
      technicalApproach: 'Added Task.position persistence contract in src/app/api/tasks/route.ts',
      workCompleted: 'Updated blueprint.md with Task.position API & Prisma contract',
      filesProduced: ['blueprint.md'],
      verificationEvidence: 'Awaiting Reviewer re-audit',
      reviewerStatus: 'FAIL',
      reviewerFindings: revAudit.findings,
      readiness: 'NOT_READY',
      readinessRationale: 'Addressing R-01 Reviewer finding before handoff',
      nextAgent: 'Coder',
    });

    // Test 14: Expert rebuttal & Reviewer reassessment
    const rebutted = await respondToReviewerFinding({
      outflowId: draftOutflow.id,
      actingAgent: 'Blueprinter',
      technicalReasoning: 'Added transactional position reorder endpoint POST /api/tasks/reorder using Task.position.',
      supportingEvidence: 'blueprint.md updated with Task.position & route.ts contract',
      queenComplianceRuling: 'R-01 is satisfied by updated contract.',
      reassessedReviewerStatus: 'PASS',
    });
    assert.strictEqual(rebutted.reviewerStatus, 'PASS');

    // Expert finalizes its own outflow with READY declaration -> handed off cleanly
    const finalBlueprinterOutflow = await finalizeExpertDeliverableOutflow({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Blueprinter',
      responsibleAgent: 'Blueprinter',
      actingActor: 'Blueprinter',
      deliverableName: 'blueprint.md',
      technicalApproach: 'Transactional Task.position contract',
      workCompleted: 'Completed blueprint.md v2 with full R-01 coverage',
      filesProduced: ['blueprint.md'],
      verificationEvidence: 'Compliance PASS (R-01 verified) & Dependency Graph valid',
      reviewerStatus: 'PASS',
      readiness: 'READY',
      readinessRationale: 'All mandatory contracts validated cleanly',
      nextAgent: 'Coder',
    });
    assert.strictEqual(finalBlueprinterOutflow.expertDeclaration, EXPERT_SELF_DECLARATION);
    assert.ok(finalBlueprinterOutflow.handedOffAt !== null);

    // Test 20: Independent ownership verified across Architect, System, Coder as well
    const coderOutflow = await finalizeExpertDeliverableOutflow({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Coder',
      responsibleAgent: 'Coder',
      actingActor: 'Coder',
      deliverableName: 'workspace.manifest.json',
      technicalApproach: 'Implemented route & Prisma reorder handler',
      workCompleted: 'Generated workspace files',
      verificationEvidence: 'Typecheck passed',
      reviewerStatus: 'PASS',
      readiness: 'READY_WITH_DOCUMENTED_LIMITATIONS',
      readinessRationale: 'Awaiting end-to-end browser verification in Tester stage',
      remainingLimitations: 'Playwright runtime check runs next in Tester',
      nextAgent: 'Tester',
    });
    assert.strictEqual(coderOutflow.responsibleAgent, 'Coder');
    assert.strictEqual(coderOutflow.expertReadiness, 'READY_WITH_DOCUMENTED_LIMITATIONS');
  });

  it('Tests 15, 16, 17, 19: honest testing, logical module parser integrity without fabricated files, retry integrity & full auditability', async () => {
    const { cid, run, room } = await seedWorkspace('t15-t19');

    // Test 15: Tester CANNOT declare READY/PASS without executing test runner
    await assert.rejects(
      () =>
        finalizeExpertDeliverableOutflow({
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'Tester',
          responsibleAgent: 'Tester',
          actingActor: 'Tester',
          deliverableName: 'test_report.md',
          technicalApproach: 'Verification',
          workCompleted: 'Static review',
          verificationEvidence: 'All tests PASS',
          readiness: 'READY',
          readinessRationale: 'Claimed PASS without running',
          testsExecuted: false,
        }),
      /Tester Integrity Exception/
    );

    const blockedTester = await finalizeExpertDeliverableOutflow({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Tester',
      responsibleAgent: 'Tester',
      actingActor: 'Tester',
      deliverableName: 'test_report.md',
      technicalApproach: 'Verification',
      workCompleted: 'Runner unavailable',
      verificationEvidence: 'BLOCKED: No runner executed',
      readiness: 'BLOCKED',
      readinessRationale: 'Test runner unavailable',
      testsExecuted: false,
    });
    assert.strictEqual(blockedTester.expertReadiness, 'BLOCKED');

    // Test 16: Explicit logical non-file-owning module accepted WITHOUT fabricating filenames; bare malformed empty module fails with line number!
    const archWithLogical = `### Tech Stack
- **Frontend**: Next.js App Router
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: None
- **Backend Entry Point**: None
- **Database**: None
- **ORM**: None
- **Authentication**: None
- **Build Tool**: Next.js
- **Additional**: None

### Project Folder Structure
project-root/
└── src/
    └── app/
        └── page.tsx

### Project Files
- src/app/page.tsx

### Modules
**UI Module**
- Responsibility: Renders UI
- Owned Files: src/app/page.tsx
- Depends On: Domain Event Bus

**Domain Event Bus**
- Module Type: Logical
- Responsibility: Logical coordination contract across client components
- Owned Files: Logical Non-File-Owning Module
- Inputs: UI events
- Outputs: State updates
- Responsible Agent: Coder
- Depends On: None

### Conventions
- **File Naming**: camelCase`;

    const logicalCheck = validateArchitectureArtifact(archWithLogical);
    assert.strictEqual(logicalCheck.valid, true, `Logical module failed: ${logicalCheck.errors.join('; ')}`);

    const malformedArch = archWithLogical
      .replace('- Module Type: Logical\n', '')
      .replace('- Owned Files: Logical Non-File-Owning Module', '- Owned Files: None');
    const malformedCheck = validateArchitectureArtifact(malformedArch);
    assert.strictEqual(malformedCheck.valid, false);
    assert.ok(malformedCheck.errors.some((e) => e.includes('Domain Event Bus') && /line \d+/.test(e)));

    // Test 17: Repeated unchanged failure does NOT keep retrying endlessly
    const c1 = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: malformedCheck.errors,
      candidateContent: malformedArch,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(c1.allowRetry, true);
    const c2 = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: malformedCheck.errors,
      candidateContent: malformedArch,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(c2.duplicateBlocked, true);
    assert.strictEqual(c2.allowRetry, false);

    // Test 19: Reconstruct complete end-to-end lineage
    await extractRequirementTraceabilityMatrix({ conversationId: cid, pipelineRunId: run.id, userPrompt: 'Build Kanban board' });
    await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'Architect',
      problem: 'Clarify logical module boundary',
      evidence: 'architecture.md',
      impact: 'Clean graph',
      proposedSolution: 'Declare logical module explicitly',
      acceptanceCriteria: 'Parser passes cleanly',
    });
    await synthesizeResolutionBrief({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      stageName: 'Architect',
      originalObjective: 'Build Kanban board',
    });

    const trail = await reconstructDeliverableAuditTrail(cid);
    assert.ok(trail.originalPrompt.length > 0);
    assert.ok(trail.requirements.length >= 1);
    assert.ok(trail.issues.length >= 1);
    assert.ok(trail.resolutionBriefs.length >= 1);
    assert.ok(trail.expertDeliverableOutflows.length >= 1);
  });
});
