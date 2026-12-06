import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { prisma } from '../../../db';
import {
  buildQueenSpecificQuestion,
  challengeIssueProposal,
  EXPERT_SELF_DECLARATION,
  extractRequirementTraceabilityMatrix,
  finalizeExpertDeliverableOutflow,
  getOrCreateMeetingRoom,
  resolveIssueByQueen,
  reviseIssueProposal,
  ROLE_SOLUTION_MANDATES,
  submitStructuredContribution,
  synthesizeResolutionBrief,
  validateSolutionFirstContribution,
  verifyQueenRequirementCompliance,
} from '../meeting-room';

describe('Solution-First Agent Contributions & Discussion Convergence (Acceptance Tests 1–10)', () => {
  const seedFitnessConvo = async (tag: string) => {
    const cid = `solfirst-${tag}-${crypto.randomUUID().slice(0, 8)}`;
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Fitness Tracker (${tag})`,
        status: 'Active',
        currentStage: 'Architect',
        originalPrompt: 'Build a personal workout and fitness tracker storing workout logs and heart-rate notes in PostgreSQL.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: { conversationId: cid, state: 'RUNNING', currentStage: 'Architect' },
    });
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
    });
    return { cid, run, room };
  };

  it('Tests 1 & 7: rejects vague buzzword-only problems/solutions and requires concrete solutions + implementation details', async () => {
    const { cid, run, room } = await seedFitnessConvo('vague-buzzwords');

    for (const vague of [
      'Implement security best practices.',
      'Use encryption.',
      'Add proper authentication.',
      'Make the application scalable.',
      'Improve error handling.',
      'Follow GDPR.',
      'Optimize the database.',
    ]) {
      const check = validateSolutionFirstContribution({
        authorName: 'Security',
        problem: 'Fitness data needs protection',
        evidence: 'User stores workout logs',
        proposedSolution: vague,
        acceptanceCriteria: 'Verified',
      });
      assert.strictEqual(check.valid, false, `Expected vague slogan "${vague}" to be rejected`);
    }

    // Strict check rejects missing implementationDetails
    const missingImpl = validateSolutionFirstContribution({
      authorName: 'Security',
      problem: 'Workout endpoints lack per-user authorization isolation',
      evidence: 'requirements.md describes multi-user workout logs',
      proposedSolution: 'Use HttpOnly JWT session cookies and middleware enforcing userId ownership on every query',
      implementationDetails: '',
      acceptanceCriteria: 'GET /api/workouts returns 401 unauthenticated and filters by session.userId',
      strictDetailCheck: true,
    });
    assert.strictEqual(missingImpl.valid, false);

    // Concrete 9-field Solution-First contribution passes & formats cleanly
    const res = await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'Security',
      title: 'Per-User Auth & Encryption Boundary',
      problem: 'Workout endpoints lack authentication and per-user data isolation.',
      evidence: 'plan.md specifies multi-user personal workout history in PostgreSQL.',
      impact: 'Unauthorized callers could read or mutate another user’s workout logs.',
      proposedSolution: 'Use NextAuth/JWT HttpOnly session cookies with userId scoping on all Prisma workout queries plus TLS 1.3 and PostgreSQL pgcrypto/disk encryption.',
      implementationDetails: 'Verify session in src/lib/auth.ts middleware, store JWT signing key in env JWT_SECRET, enforce WHERE userId = session.userId in src/app/api/workouts/route.ts.',
      alternatives: ['Opaque DB session tokens (extra DB lookup per request vs stateless signed cookie)'],
      tradeOffs: 'Stateless JWT reduces DB lookups but requires short TTL (15m) + refresh token rotation for immediate revocation.',
      dependencies: ['src/lib/auth.ts', 'src/app/api/workouts/route.ts', 'prisma/schema.prisma'],
      acceptanceCriteria: 'Unauthenticated request returns 401; User A fetching User B workout ID returns 403.',
      queenInputRequired: 'Confirm 15m JWT access token + HttpOnly refresh cookie session policy.',
      strictDetailCheck: true,
    });
    assert.strictEqual(res.issue.issueCode, 'ISSUE-001');
  });

  it('Tests 2, 3 & 8: challenges must propose corrective alternatives, cannot repeat duplicates, and converge OPEN -> CHALLENGED -> REVISED -> ACCEPTED without reopening without new evidence', async () => {
    const { cid, run, room } = await seedFitnessConvo('convergence-chain');

    const init = await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'System',
      title: 'Workout Session Ordering & Pagination',
      problem: 'Unbounded SELECT * workout query degrades as workout log history grows.',
      evidence: 'backend_spec.md lists GET /api/workouts with no cursor/limit parameters.',
      impact: 'Large response payloads and full-table scans.',
      proposedSolution: 'Add composite index (userId, performedAt DESC) and cursor pagination (limit=20, nextCursor).',
      implementationDetails: 'Add @@index([userId, performedAt]) in prisma/schema.prisma and take: limit + 1 cursor query in src/app/api/workouts/route.ts.',
      acceptanceCriteria: 'GET /api/workouts returns { items, nextCursor } in O(log n) indexed lookup.',
      strictDetailCheck: true,
    });
    assert.strictEqual(init.issue.status, 'OPEN');

    // Empty alternative on specialist challenge must be rejected (Test 2)
    await assert.rejects(
      () =>
        challengeIssueProposal({
          conversationId: cid,
          issueCode: 'ISSUE-001',
          challengerAgent: 'Coder',
          reason: 'Offset pagination is slower than cursor pagination? Actually composite key needs unique tie-breaker id.',
          evidence: 'Two workouts logged at same timestamp collide cleanly only with id tie-breaker.',
          alternativeProposal: '',
        }),
      /must propose a concrete corrective alternative/
    );

    // Valid challenge with corrective alternative moves ISSUE-001 to CHALLENGED
    const challenged = await challengeIssueProposal({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      challengerAgent: 'Coder',
      reason: 'Cursor on performedAt alone skips tie-timestamps unless id tie-breaker is included.',
      evidence: 'Identical timestamp rows dropped by strict > performedAt filter.',
      alternativeProposal: 'Add composite cursor (performedAt, id) in Prisma cursor clause and composite index @@index([userId, performedAt, id]).',
    });
    assert.strictEqual(challenged.status, 'CHALLENGED');

    // Test 3: Repeating identical challenge without new evidence is blocked!
    await assert.rejects(
      () =>
        challengeIssueProposal({
          conversationId: cid,
          issueCode: 'ISSUE-001',
          challengerAgent: 'Architect',
          reason: 'Cursor on performedAt alone skips tie-timestamps unless id tie-breaker is included.',
          evidence: 'Same timestamp concern.',
          alternativeProposal: 'Add composite cursor (performedAt, id) in Prisma cursor clause and composite index @@index([userId, performedAt, id]).',
        }),
      /Duplicate Challenge Blocked/
    );

    // Revise solution -> CHALLENGED -> REVISED
    const revised = await reviseIssueProposal({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      authorName: 'System',
      revisedSolution: 'Use composite keyset cursor (performedAt DESC, id DESC) backed by @@index([userId, performedAt, id]).',
      implementationDetails: 'Update prisma/schema.prisma index and paginate via OR [{ performedAt: { lt } }, { performedAt, id: { lt } }] in src/app/api/workouts/route.ts.',
    });
    assert.strictEqual(revised.status, 'REVISED');

    // Queen approves converged solution -> ACCEPTED
    const accepted = await resolveIssueByQueen({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      actingAgent: 'Queen',
      targetStatus: 'ACCEPTED',
      decisionSummary: 'Adopt keyset cursor pagination (performedAt, id) with composite index.',
      decisionRationale: 'Incorporates Coder tie-breaker fix while meeting query efficiency goal.',
      responsibleOwner: 'System',
    });
    assert.strictEqual(accepted.status, 'ACCEPTED');

    // Test 8: Challenged reopen without new evidence on ACCEPTED issue is blocked
    await assert.rejects(
      () =>
        challengeIssueProposal({
          conversationId: cid,
          issueCode: 'ISSUE-001',
          challengerAgent: 'Tester',
          reason: 'Re-asking pagination format',
          evidence: 'Same concern again',
          alternativeProposal: 'Use offset pagination',
        }),
      /Convergence Guard/
    );
  });

  it('Tests 4, 5, 6: Queen asks specific actionable questions, specialist roles are defined, and regulatory assumptions (HIPAA/GDPR) require conditional framing', () => {
    // Test 4: Specific Queen question
    const q = buildQueenSpecificQuestion({
      targetAgent: 'Security',
      issueTitle: 'Workout Log Authentication & Storage Protection',
      missingDecision: 'Specify JWT mechanism, secret storage, protected API routes, and isolation tests.',
      alreadyEstablishedFacts: ['PostgreSQL with Prisma selected'],
    });
    assert.ok(q.includes('@Security'));
    assert.ok(q.includes('Expected Response Format (Security)'));
    assert.ok(q.includes('Already Decided (Do NOT re-ask)'));

    // Test 5: Specialist mandates exist across all roles
    for (const role of ['Planner', 'Architect', 'System', 'Designer', 'Blueprinter', 'Coder', 'Tester', 'Debugger', 'Security', 'Reviewer', 'Queen']) {
      assert.ok(ROLE_SOLUTION_MANDATES[role]?.length > 20);
    }

    // Test 6: Unconditional HIPAA/GDPR assertion rejected as unverified regulatory assumption
    const unverifiedReg = validateSolutionFirstContribution({
      authorName: 'Security',
      problem: 'Fitness tracker records heart rate.',
      evidence: 'Workout model has heartRate Int',
      proposedSolution: 'HIPAA is mandatory and application must comply with HIPAA and GDPR audit trails.',
      acceptanceCriteria: 'Compliance verified',
    });
    assert.strictEqual(unverifiedReg.valid, false);
    assert.ok(unverifiedReg.violations.some((v) => v.includes('Unverified regulatory assumption')));

    // Conditional framing with explicit missing jurisdiction/operator question is accepted!
    const conditionalReg = validateSolutionFirstContribution({
      authorName: 'Security',
      problem: 'Fitness tracker records heart rate metrics.',
      evidence: 'Workout model includes optional heartRate field.',
      proposedSolution: 'Conditional data-export and encryption controls: use TLS 1.3 + PostgreSQL encryption; if operated as a US healthcare covered entity or serving EU data subjects, add retention/export endpoints.',
      implementationDetails: 'Enforce TLS 1.3 at proxy and authenticated DELETE /api/account Cascade delete; confirm whether operator is a covered entity before enabling HIPAA BAA audit logs.',
      acceptanceCriteria: 'TLS enforced and account deletion cascades User->Workout rows; jurisdiction assumption confirmed by Queen.',
      isProvisional: true,
      assumptions: ['Personal wellness consumer app without covered-entity healthcare status unless confirmed'],
      queenInputRequired: 'Confirm target jurisdiction (EU/US) and whether covered-entity HIPAA obligations apply.',
      strictDetailCheck: true,
    });
    assert.strictEqual(conditionalReg.valid, true, conditionalReg.violations.join('; '));
  });

  it('Tests 9 & 10: approved decisions translate into actual deliverables and responsible agent writes its own final outflow', async () => {
    const { cid, run, room } = await seedFitnessConvo('deliverable-outflow');
    await extractRequirementTraceabilityMatrix({
      conversationId: cid,
      pipelineRunId: run.id,
      userPrompt: 'Build fitness tracker with PostgreSQL workout logs and keyset cursor pagination',
    });

    await submitStructuredContribution({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      authorName: 'System',
      title: 'Workout Keyset Pagination',
      problem: 'Workout history endpoint needs deterministic keyset pagination.',
      evidence: 'requirements.md',
      impact: 'Fast workout history queries',
      proposedSolution: 'Composite keyset cursor (performedAt, id) on GET /api/workouts.',
      implementationDetails: 'Use prisma.workout.findMany({ take: limit + 1, orderBy: [{ performedAt: "desc" }, { id: "desc" }] }).',
      acceptanceCriteria: 'GET /api/workouts supports cursor parameter and returns nextCursor.',
      strictDetailCheck: true,
    });

    await resolveIssueByQueen({
      conversationId: cid,
      issueCode: 'ISSUE-001',
      actingAgent: 'Queen',
      targetStatus: 'ACCEPTED',
      decisionSummary: 'Implement keyset pagination on GET /api/workouts with PostgreSQL Workout model',
      decisionRationale: 'Scalable and deterministic ordering',
      responsibleOwner: 'System',
    });

    const brief = await synthesizeResolutionBrief({
      conversationId: cid,
      pipelineRunId: run.id,
      roomId: room.id,
      stageName: 'System',
      projectName: 'Fitness Tracker',
      originalObjective: 'PostgreSQL workout tracker with pagination',
      nextAgent: 'Blueprinter',
    });

    const actualSystemDeliverable = `### Database Design
**Workout**
- id: String @id
- heartRate: Int?
- performedAt: DateTime
@@index([performedAt, id])

### API Endpoints
**GET /api/workouts** — Paginates fitness tracker workout logs in PostgreSQL using keyset cursor pagination (performedAt, id) and returns nextCursor.`;

    const compliance = await verifyQueenRequirementCompliance({
      conversationId: cid,
      deliverableContent: actualSystemDeliverable,
      artifactName: 'backend_spec.md',
    });
    assert.strictEqual(compliance.compliant, true);

    // Queen CANNOT write System's outflow
    await assert.rejects(
      () =>
        finalizeExpertDeliverableOutflow({
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'System',
          responsibleAgent: 'System',
          actingActor: 'Queen',
          deliverableName: 'backend_spec.md',
          technicalApproach: 'PostgreSQL + keyset cursor',
          workCompleted: 'Wrote backend_spec.md',
          verificationEvidence: 'Verified',
          readiness: 'READY',
          readinessRationale: 'Ready',
        }),
      /Ownership Exception/
    );

    // Responsible agent (System) authors its own final outflow incorporating Queen's decision
    const systemOutflow = await finalizeExpertDeliverableOutflow({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      responsibleAgent: 'System',
      actingActor: 'System',
      deliverableName: 'backend_spec.md',
      resolutionBriefId: brief.id,
      decisionsIncorporated: ['ISSUE-001'],
      technicalApproach: 'PostgreSQL Workout schema + keyset cursor endpoint contract',
      workCompleted: 'Produced backend_spec.md translating ISSUE-001 into concrete schema and API route.',
      filesProduced: ['backend_spec.md'],
      verificationEvidence: 'Requirement traceability compliance PASS and schema/API contract valid.',
      reviewerStatus: 'PASS',
      readiness: 'READY',
      readinessRationale: 'All approved decisions translated into backend_spec.md.',
      nextAgent: 'Blueprinter',
    });

    assert.strictEqual(systemOutflow.responsibleAgent, 'System');
    assert.strictEqual(systemOutflow.expertDeclaration, EXPERT_SELF_DECLARATION);
    assert.ok(JSON.parse(systemOutflow.decisionsIncorporatedJson).includes('ISSUE-001'));
  });
});
