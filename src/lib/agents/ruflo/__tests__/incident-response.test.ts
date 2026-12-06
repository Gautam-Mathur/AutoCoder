import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import {
  captureFailureTelemetry,
  classifyIncidentSeverity,
  runCollaborativeIncidentRecovery,
} from '../meeting-room';

describe('Autonomous Failure Recovery — Collaborative Incident Response & Self-Healing', () => {
  const createdConvIds: string[] = [];

  async function seedConv(suffix: string) {
    const cid = `inc-test-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Incident ${suffix}`,
        originalPrompt: 'Build a fullstack app with Prisma',
        status: 'Active',
        currentStage: 'Coder',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'Coder',
        attempt: 1,
      },
    });
    return { cid, run };
  }

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.incidentRecord.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.deliberationState.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.virtualFile.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('captures exact failure telemetry and classifies Level 1 vs Level 2 vs Level 3 severity cleanly', async () => {
    const { cid, run } = await seedConv('telemetry');

    const err = new TypeError("Cannot read properties of undefined (reading 'create')");
    err.stack = `TypeError: Cannot read properties of undefined (reading 'create')\n    at createOrder (src/app/api/orders/route.ts:42:18)`;

    const ctx = await captureFailureTelemetry({
      conversationId: cid,
      pipelineRunId: run.id,
      failingStage: 'Coder',
      failingComponent: 'OrdersAPI',
      error: err,
    });

    assert.strictEqual(ctx.errorType, 'TypeError');
    assert.strictEqual(ctx.sourceFile, 'src/app/api/orders/route.ts');
    assert.strictEqual(ctx.sourceLine, 42);

    const lvl2 = classifyIncidentSeverity(ctx);
    assert.strictEqual(lvl2.severityLevel, 'LEVEL_2_CROSS_COMPONENT');
    assert.ok(lvl2.assignedAgents.includes('Debugger'));
    assert.ok(lvl2.assignedAgents.includes('System'));
    assert.ok(lvl2.assignedAgents.includes('Coder'));

    const lvl1 = classifyIncidentSeverity({
      ...ctx,
      failingStage: 'Designer',
      failingComponent: 'ButtonStyles',
      errorType: 'SyntaxError',
      errorMessage: 'Minor CSS syntax brace missing',
      sourceFile: 'src/styles/button.css',
    });
    assert.strictEqual(lvl1.severityLevel, 'LEVEL_1_LOCAL');
    assert.deepStrictEqual(lvl1.assignedAgents, ['Debugger', 'Coder', 'Tester']);

    const lvl3 = classifyIncidentSeverity({
      ...ctx,
      failingStage: 'Architect',
      errorMessage: 'Database schema.prisma relationship contradiction',
    });
    assert.strictEqual(lvl3.severityLevel, 'LEVEL_3_FOUNDATIONAL');
    assert.ok(lvl3.assignedAgents.includes('Architect'));
    assert.ok(lvl3.assignedAgents.includes('Security'));
  });

  it("Section 12 Acceptance Test: resolves `Cannot read properties of undefined (reading 'create')` collaboratively, verifies fix, and authorizes checkpoint resume", async () => {
    const { cid, run } = await seedConv('acceptance-create');

    await prisma.virtualFile.create({
      data: {
        conversationId: cid,
        filePath: 'src/app/api/orders/route.ts',
        content: 'import prisma from "@/lib/prisma";\nexport async function POST() { return prisma.order.create({}); }',
      },
    });

    const err = new TypeError("Pipeline Execution Failed: Cannot read properties of undefined (reading 'create')");
    err.stack = `TypeError: Cannot read properties of undefined (reading 'create')\n    at POST (src/app/api/orders/route.ts:2:50)`;

    const ctx = await captureFailureTelemetry({
      conversationId: cid,
      pipelineRunId: run.id,
      failingStage: 'Coder',
      error: err,
    });

    let fixApplied = false;
    let verified = false;

    const recovery = await runCollaborativeIncidentRecovery({
      failureContext: ctx,
      maxRecoveryAttempts: 2,
      applyFixFn: async ({ targetFiles, confirmedRootCause }) => {
        fixApplied = true;
        assert.ok(targetFiles.includes('src/app/api/orders/route.ts'));
        assert.ok(confirmedRootCause.includes('named export'));
        await prisma.virtualFile.update({
          where: {
            conversationId_filePath: {
              conversationId: cid,
              filePath: 'src/app/api/orders/route.ts',
            },
          },
          data: {
            content: 'import { prisma } from "@/lib/prisma";\nexport async function POST() { return prisma.order.create({}); }',
          },
        });
        return {
          applied: true,
          modifiedFiles: ['src/app/api/orders/route.ts'],
          fixSummary: 'Changed default import to named { prisma } import',
        };
      },
      verifyFixFn: async (modifiedFiles) => {
        verified = true;
        assert.deepStrictEqual(modifiedFiles, ['src/app/api/orders/route.ts']);
        return {
          passed: true,
          reproducedOriginalFailure: true,
          testsExecuted: true,
          summary: 'Reproduced POST /api/orders and verified prisma.order.create executes without TypeError.',
        };
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.includes('You are Debugger (')) {
          return {
            content: JSON.stringify({
              confidence: 'UNVERIFIED_HYPOTHESIS',
              hypothesis: 'prisma.order model might be missing from schema.',
              evidence: 'Error occurred on prisma.order.create',
              proposedFix: 'Check schema or import',
              targetFiles: ['src/app/api/orders/route.ts'],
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
              confidence: 'CONFIRMED_ROOT_CAUSE',
              hypothesis: 'src/lib/prisma.ts exports named { prisma }, not default export — default import evaluated prisma as undefined at runtime.',
              evidence: 'Inspected route.ts default import vs named export in src/lib/prisma.ts',
              challengedPriorId: 'H1',
              challengeReason: 'Schema has Order model; failure is named export mismatch causing undefined prisma.',
              proposedFix: 'Use named import { prisma } from "@/lib/prisma" in src/app/api/orders/route.ts',
              targetFiles: ['src/app/api/orders/route.ts'],
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('You are Queen coordinating Incident')) {
          return {
            content: JSON.stringify({
              escalateUnsafe: false,
              confirmedRootCause: 'Default vs named export mismatch on @/lib/prisma',
              approvedFix: 'Update import in src/app/api/orders/route.ts to named { prisma }',
              targetFiles: ['src/app/api/orders/route.ts'],
              rationale: 'Minimal surgical fix preserving schema and callers',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('You are Reviewer independently')) {
          return {
            content: JSON.stringify({ approved: true, notes: 'Minimal diff verified by test execution.' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        return {
          content: JSON.stringify({
            confidence: 'PROBABLE_ROOT_CAUSE',
            hypothesis: 'Confirmed import mismatch in orders route.',
            evidence: 'Checked route handler',
            proposedFix: 'Named import fix',
            targetFiles: ['src/app/api/orders/route.ts'],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(fixApplied, true);
    assert.strictEqual(verified, true);
    assert.strictEqual(recovery.status, 'RESOLVED');
    assert.strictEqual(recovery.authorizedToResume, true);
    assert.strictEqual(recovery.resumeStage, 'Coder');
    assert.ok(recovery.decisionId);

    const savedInc = await prisma.incidentRecord.findUnique({ where: { id: recovery.incidentId } });
    assert.strictEqual(savedInc?.status, 'RESOLVED');
    const savedHyps = JSON.parse(savedInc!.hypothesesJson);
    assert.ok(savedHyps.some((h: any) => h.status === 'CHALLENGED'));
    const rollback = JSON.parse(savedInc!.rollbackSnapshotJson);
    assert.ok(rollback['src/app/api/orders/route.ts']?.includes('import prisma from'));
  });

  it('prevents infinite loops & unsafe fixes, restores rollback snapshot on failure, and escalates to LEVEL_4_UNRESOLVED_UNSAFE', async () => {
    const { cid, run } = await seedConv('loop-rollback');

    await prisma.virtualFile.create({
      data: { conversationId: cid, filePath: 'src/index.ts', content: 'export const original = 1;' },
    });

    const ctx = await captureFailureTelemetry({
      conversationId: cid,
      pipelineRunId: run.id,
      failingStage: 'Coder',
      error: new Error('Persistent failing module export'),
    });

    let rollbackCalled = false;
    const recovery = await runCollaborativeIncidentRecovery({
      failureContext: ctx,
      maxRecoveryAttempts: 2,
      applyFixFn: async () => ({
        applied: true,
        modifiedFiles: ['src/index.ts'],
        fixSummary: 'Attempted patch',
      }),
      verifyFixFn: async () => ({
        passed: false,
        reproducedOriginalFailure: true,
        testsExecuted: true,
        summary: 'Test still fails after patch',
      }),
      rollbackFn: async (snapshot) => {
        rollbackCalled = true;
        if (snapshot['src/index.ts'] !== null && snapshot['src/index.ts'] !== undefined) {
          await prisma.virtualFile.update({
            where: { conversationId_filePath: { conversationId: cid, filePath: 'src/index.ts' } },
            data: { content: snapshot['src/index.ts'] },
          });
        }
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.includes('You are Queen coordinating Incident')) {
          return {
            content: JSON.stringify({
              escalateUnsafe: false,
              confirmedRootCause: 'Export mismatch',
              approvedFix: 'Identical fix repeated across attempts', // Triggers duplicate fix guard on attempt 2!
              targetFiles: ['src/index.ts'],
              rationale: 'Retry export update',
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
            confidence: 'PROBABLE_ROOT_CAUSE',
            hypothesis: 'Broken export',
            evidence: 'Stack trace',
            proposedFix: 'Patch export',
            targetFiles: ['src/index.ts'],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(rollbackCalled, true);
    assert.strictEqual(recovery.rollbackRestored, true);
    assert.strictEqual(recovery.severityLevel, 'LEVEL_4_UNRESOLVED_UNSAFE');
    assert.strictEqual(recovery.status, 'ESCALATED');
    assert.strictEqual(recovery.authorizedToResume, false);
  });
});
