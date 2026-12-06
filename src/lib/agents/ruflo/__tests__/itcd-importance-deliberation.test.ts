import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import {
  confirmPreCodeInMeetingRoom,
  escalateCollaborationLevel,
  evaluateTaskImportance,
  reviewDraftArtifactBeforeFinalization,
  runInflowAuditAndDiscussion,
} from '../meeting-room';

describe('Importance-Triggered Collective Deliberation (ITCD)', () => {
  const createdConvIds: string[] = [];

  async function seedConv(suffix: string) {
    const cid = `itcd-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `ITCD ${suffix}`,
        originalPrompt: 'Build an e-commerce app with Prisma and Stripe',
        status: 'Active',
        currentStage: 'Blueprinter',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'Blueprinter',
        attempt: 1,
      },
    });
    return { cid, run };
  }

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.deliberationState.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('classifies routine vs cross-functional vs foundational artifacts and supports dynamic escalation', () => {
    const routine = evaluateTaskImportance({
      stageName: 'Coder',
      targetFile: 'src/components/UI/Button.tsx',
      dependentFileCount: 1,
      unresolvedErrorCount: 0,
    });
    assert.strictEqual(routine.level, 'LEVEL_1_ROUTINE');
    assert.strictEqual(routine.requiresDraftReviewBeforeFinalization, false);

    const crossFunctional = evaluateTaskImportance({
      stageName: 'Coder',
      targetFile: 'src/app/api/orders/route.ts',
      dependentFileCount: 3,
    });
    assert.ok(
      crossFunctional.level === 'LEVEL_2_CROSS_FUNCTIONAL' ||
        crossFunctional.level === 'LEVEL_3_COLLECTIVE'
    );
    assert.ok(crossFunctional.recommendedAgents.includes('System'));

    const foundational = evaluateTaskImportance({
      stageName: 'Blueprinter',
      artifactContent: '### File: prisma/schema.prisma\n### File: src/app/api/checkout/route.ts',
    });
    assert.strictEqual(foundational.level, 'LEVEL_3_COLLECTIVE');
    assert.strictEqual(foundational.foundationalArtifact, true);
    assert.strictEqual(foundational.requiresDraftReviewBeforeFinalization, true);
    assert.ok(foundational.recommendedAgents.includes('Security'));
    assert.ok(foundational.recommendedAgents.includes('Architect'));

    const escalated = escalateCollaborationLevel(routine, 'Uncaught runtime bug discovered');
    assert.strictEqual(escalated.level, 'LEVEL_2_CROSS_FUNCTIONAL');
    assert.ok(escalated.reasons.some((r) => r.includes('Escalated: Uncaught runtime bug')));
  });

  it('skips unnecessary group discussion for Level 1 routine leaf tasks', async () => {
    const { cid, run } = await seedConv('routine-skip');

    const res = await confirmPreCodeInMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      targetFile: 'src/styles/globals.css',
      agentName: 'Coder',
    });

    assert.ok(res && 'skipped' in res);
    assert.strictEqual(res.skipped, true);

    const unknownStageInflow = await runInflowAuditAndDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Coder',
      inflowArtifacts: { 'src/styles/globals.css': 'body { margin: 0; }' },
    });
    // Coder without api/auth/schema signals in small isolated context routes appropriately
    assert.ok(unknownStageInflow);
  });

  it('reviews foundational Blueprinter draft, skips NO_CONTRIBUTION agents, enforces revision before finalization, and saves Level 3 Decision Record', async () => {
    const { cid, run } = await seedConv('blueprinter-review');
    let revisionCalled = false;
    let securityCycle = 0;

    const review = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Blueprinter',
      artifactName: 'blueprint.md',
      draftContent: '### File: src/app/api/checkout/route.ts\n- Dependencies: prisma/schema.prisma\n- Auth: None',
      upstreamArtifacts: {
        'architecture.md': 'Authentication: JWT\nBackend Entry Point: src/app/api/checkout/route.ts',
      },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Architect', 'Security', 'Tester'],
      originalObjective: 'Build authenticated e-commerce checkout',
      maxRevisionCycles: 2,
      reviseDraftFn: async (directives) => {
        revisionCalled = true;
        assert.ok(directives.includes('JWT'));
        return '### File: src/app/api/checkout/route.ts\n- Dependencies: prisma/schema.prisma, src/lib/auth.ts\n- Auth: Required (JWT)';
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;

        // Architect has no extra comment -> returns NO_CONTRIBUTION and must NOT pollute room!
        if (sys.includes('You are Architect (')) {
          return {
            content: JSON.stringify({ hasContribution: false, message: 'NO_CONTRIBUTION' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }

        // Security raises CRITICAL objection on cycle 1, then approves after revision on cycle 2
        if (sys.includes('You are Security (')) {
          securityCycle++;
          if (securityCycle === 1) {
            return {
              content: JSON.stringify({
                hasContribution: true,
                severity: 'CRITICAL',
                message: 'Checkout route sets Auth: None despite JWT requirement in architecture.md.',
              }),
              toolCalls: [],
              iterations: 1,
              provider: 'ollama',
              model: 'mock',
              durationMs: 1,
            } as any;
          }
          return {
            content: JSON.stringify({ hasContribution: false, message: 'NO_CONTRIBUTION' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }

        // Tester has no objection
        if (sys.includes('You are Tester (')) {
          return {
            content: JSON.stringify({ hasContribution: false, message: 'NO_CONTRIBUTION' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }

        // Queen Decision Gate
        return {
          content: JSON.stringify({
            approveFinalization: securityCycle > 1,
            rationale: securityCycle > 1 ? 'Security JWT objection resolved in revised blueprint.' : 'Requires JWT auth fix.',
            revisionDirectives: securityCycle === 1 ? 'Require JWT auth on checkout route' : '',
            unresolvedConcerns: [],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(revisionCalled, true);
    assert.strictEqual(review.finalized, true);
    assert.strictEqual(review.revisionCount, 1);
    assert.ok(review.finalContent.includes('Auth: Required (JWT)'));

    const msgs = await prisma.meetingMessage.findMany({ where: { roomId: (await prisma.meetingRoom.findFirst({ where: { conversationId: cid } }))!.id } });
    // Architect & Tester returned NO_CONTRIBUTION -> zero manufactured messages from them!
    assert.strictEqual(msgs.some((m) => m.authorName === 'Architect'), false);
    assert.strictEqual(msgs.some((m) => m.authorName === 'Tester'), false);
    assert.strictEqual(msgs.some((m) => m.authorName === 'Security' && m.messageType === 'CHALLENGE'), true);

    const decision = await prisma.meetingDecisionRecord.findUnique({ where: { id: review.decisionId! } });
    assert.strictEqual(decision?.importanceLevel, 'LEVEL_3_COLLECTIVE');
    assert.strictEqual(decision?.relatedArtifact, 'blueprint.md');
    assert.strictEqual(decision?.status, 'ACCEPTED');
  });

  it('blocks finalization of foundational artifact if critical objections remain unresolved', async () => {
    const { cid, run } = await seedConv('blocked-finalization');

    const blocked = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      draftContent: 'Cyclic broken modules',
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Reviewer'],
      originalObjective: 'Build clean modular app',
      maxRevisionCycles: 1,
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.includes('You are Reviewer (')) {
          return {
            content: JSON.stringify({
              hasContribution: true,
              severity: 'CRITICAL',
              message: 'Unresolved dependency cycle across Core and Auth modules.',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        return {
          content: JSON.stringify({
            approveFinalization: true, // Even if Queen tries early approval, critical objection blocks it!
            rationale: 'Attempted premature approval',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(blocked.finalized, false);
    assert.ok(blocked.blockingReason?.includes('dependency cycle'));
  });

  it('routes out-of-scope Prisma schema, API CRUD, and secret env-var objections on Architect as DOWNSTREAM_HANDOFF without blocking architecture.md', async () => {
    const { cid, run } = await seedConv('arch-out-of-scope-handoff');

    const review = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      draftContent:
        '### Tech Stack\n- **Frontend**: Next.js App Router\n- **Backend**: Next.js API Routes\n- **Authentication**: JWT\n### Modules\n**Board Module**\n- Responsibility: Task board\n- Owned Files: src/app/page.tsx, src/app/api/tasks/route.ts',
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security', 'System'],
      originalObjective: 'Build Kanban board with drag-and-drop tasks and JWT auth',
      maxRevisionCycles: 2,
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.includes('You are Security (')) {
          return {
            content: JSON.stringify({
              hasContribution: true,
              severity: 'CRITICAL',
              message:
                'Implement secure secret management practices by loading JWT keys and database credentials from environment variables or secure vaults.',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('You are System (')) {
          return {
            content: JSON.stringify({
              hasContribution: true,
              severity: 'CRITICAL',
              message:
                'Define complete database schema in prisma/schema.prisma including tables for tasks, columns, and labels with proper relationships and constraints. Detail API endpoint contracts for all CRUD operations on tasks.',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        return {
          content: JSON.stringify({
            approveFinalization: false,
            rationale: 'Checking out-of-scope handoff convergence',
            revisionDirectives: '',
            unresolvedConcerns: [],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(review.finalized, true, 'Out-of-scope System/Coder objections must not block Architect finalization');

    const msgs = await prisma.meetingMessage.findMany({
      where: { roomId: (await prisma.meetingRoom.findFirst({ where: { conversationId: cid } }))!.id },
    });
    assert.ok(msgs.some((m) => m.content.includes('[DOWNSTREAM_HANDOFF -> Coder / Security]')));
    assert.ok(msgs.some((m) => m.content.includes('[DOWNSTREAM_HANDOFF -> System]')));
  });
});
