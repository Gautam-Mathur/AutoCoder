import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../../db';
import { AGENT_DEFS, resolveStageTools } from '../agents';
import { runAgent } from '../agent-runner';
import { executeWithSelfHealingThrowLoop } from '../contract-self-healer';
import { evaluateContextIntegrity } from '../context/context-integrity-gate';
import { clearStagingDraft, readStagingDraft, writeStagingDraft } from '../draft-staging';
import { loadExecutiveMemory, StageLedger } from '../memory';
import { deleteConversationMemoryDir } from '../memory-storage';
import { launchVSCodePreview, previewProcesses } from '../pipeline-preview';
import {
  getOrCreateMeetingRoom,
  getRelevantMeetingContext,
  postMeetingMessage,
  proposeDecisionRecord,
} from '../meeting-room/room-service';
import { allowedTools as reviewerAllowedTools } from '../registry/Reviewer';
import { allowedTools as securityAllowedTools } from '../registry/Security';
import { allowedTools as testerAllowedTools } from '../registry/Tester';
import { readVirtualFile, writeVirtualFile } from '../vfs';

describe('Phase 3 Bypass Closure & Data-Integrity Regression Suite (Vectors 1–5)', () => {
  const prefix = `phase3-sec-${Date.now()}`;
  const convId1 = `${prefix}-v1`;
  const convId2 = `${prefix}-v2`;
  const convId4 = `${prefix}-v4`;
  const convId5 = `${prefix}-v5`;
  const prevMock = process.env.MOCK_INFERENCE;

  before(async () => {
    process.env.MOCK_INFERENCE = 'true';
    for (const id of [convId1, convId2, convId4, convId5]) {
      await prisma.conversation.create({
        data: { id, title: `Phase 3 Test ${id}`, status: 'Running', currentStage: 'Queen' },
      });
    }
  });

  after(async () => {
    process.env.MOCK_INFERENCE = prevMock;
    for (const id of [convId1, convId2, convId4, convId5]) {
      deleteConversationMemoryDir(id);
      const projDir = path.join(process.cwd(), 'projects', id);
      if (fs.existsSync(projDir)) {
        fs.rmSync(projDir, { recursive: true, force: true });
      }
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
    }
  });

  describe('Vector 1: Out-of-Band Draft Staging & Buffered VFS Persistence', () => {
    it('writes/reads/clears staging drafts on SSD without polluting VirtualFile and auto-cleans on memory delete', async () => {
      await writeStagingDraft({
        conversationId: convId1,
        filePath: 'src/app/page.tsx',
        stageName: 'Coder',
        content: 'export default function Page() { return null; }',
      });

      const staged = await readStagingDraft(convId1, 'src/app/page.tsx');
      assert.ok(staged);
      assert.strictEqual(staged.filePath, 'src/app/page.tsx');
      assert.strictEqual(staged.stageName, 'Coder');
      assert.ok(staged.content.includes('export default function Page'));

      // VirtualFile must stay completely untouched
      const vfsBefore = await readVirtualFile(convId1, 'src/app/page.tsx');
      assert.strictEqual(vfsBefore, null);

      await clearStagingDraft(convId1, 'src/app/page.tsx');
      const cleared = await readStagingDraft(convId1, 'src/app/page.tsx');
      assert.strictEqual(cleared, null);
    });

    it('runAgent with bufferVfsWrites=true skips VFS, AgentOutput, and StageLedger commits until acceptance', async () => {
      const savedMock = process.env.MOCK_INFERENCE;
      delete process.env.MOCK_INFERENCE;
      try {
        const run = await prisma.pipelineRun.create({
          data: { conversationId: convId1, state: 'RUNNING', currentStage: 'Coder', attempt: 1 },
        });
        await writeVirtualFile(
          convId1,
          'architecture.md',
          '### Tech Stack\n- **Frontend**: Vanilla HTML/CSS/JS\n',
          { pipelineRunId: run.id, allowControlPlane: true }
        );
        const mem = await loadExecutiveMemory(convId1);
        const ledger = new StageLedger(convId1, mem);

        const res = await runAgent(
          convId1,
          'Coder',
          'Build a minimal task tracker',
          () => {},
          ledger,
          1,
          undefined,
          undefined,
          undefined,
          'package.json',
          false,
          {
            pipelineRunId: run.id,
            bufferVfsWrites: true,
            enableTools: true,
            inferenceTurnFn: async (_messages, opts) => {
              const body = '{\n  "name": "task-tracker",\n  "version": "1.0.0"\n}';
              opts?.onChunk?.(body);
              return {
                content: body,
                toolCalls: [],
                rawAssistantMessage: { role: 'assistant', content: body },
                promptTokens: 100,
                completionTokens: 20,
                totalTokens: 120,
                durationMs: 12,
                finishReason: 'stop',
                provider: 'ollama',
                model: 'qwen2.5-coder:30b',
              };
            },
          }
        );

        assert.strictEqual(typeof res.durationMs, 'number');
        assert.strictEqual(typeof res.estimatedTokens, 'number');
        assert.strictEqual(res.attempt, 1);

        const vfsPkg = await readVirtualFile(convId1, 'package.json');
        assert.strictEqual(vfsPkg, null, 'Buffered runAgent must not write VirtualFile directly');

        const stagedPkg = await readStagingDraft(convId1, 'package.json');
        assert.ok(stagedPkg, 'Buffered runAgent must stage draft output cleanly on SSD');

        const outputs = await prisma.agentOutput.findMany({
          where: { conversationId: convId1, agentName: 'Coder' },
        });
        assert.strictEqual(outputs.length, 0, 'Buffered runAgent must not write AgentOutput before acceptance');
        assert.strictEqual(
          ledger.read('coder')?.['package.json'],
          undefined,
          'Buffered runAgent must not mutate StageLedger before acceptance'
        );
      } finally {
        process.env.MOCK_INFERENCE = savedMock;
      }
    });
  });

  describe('Vector 2: Post-Gate Meeting Room Context Filtering & Authority Check #13', () => {
    it('EXECUTION mode excludes uncommitted proposals, raw messages, and non-concluded deliberations', async () => {
      const room = await getOrCreateMeetingRoom({
        conversationId: convId2,
        title: 'Test Room',
        objective: 'Verify execution mode isolation',
      });
      await postMeetingMessage({
        roomId: room.id,
        authorName: 'Architect',
        authorType: 'AGENT',
        content: 'Unvetted brainstorming chat message about using eval().',
        messageType: 'DISCUSSION',
      });
      await proposeDecisionRecord({
        roomId: room.id,
        proposedBy: 'Planner',
        title: 'Proposed Advisory Idea',
        context: 'Evaluating libraries',
        problem: 'Need helper utility',
        decision: 'Use unvetted library XYZ',
        status: 'PROPOSED',
      });
      await proposeDecisionRecord({
        roomId: room.id,
        proposedBy: 'Queen',
        title: 'Committed Auth Standard',
        context: 'API boundary protection',
        problem: 'Unvalidated request payloads',
        decision: 'Enforce strict Zod validation on all routes',
        status: 'COMMITTED',
      });

      const execCtx = await getRelevantMeetingContext({
        conversationId: convId2,
        mode: 'EXECUTION',
      });
      assert.ok(execCtx.includes('Committed Auth Standard'));
      assert.strictEqual(execCtx.includes('Proposed Advisory Idea'), false);
      assert.strictEqual(execCtx.includes('Relevant Recent Discussion:'), false);
      assert.strictEqual(execCtx.includes('Unvetted brainstorming chat message'), false);

      const collabCtx = await getRelevantMeetingContext({
        conversationId: convId2,
        mode: 'COLLABORATION',
      });
      assert.ok(collabCtx.includes('Proposed Advisory Idea'));
      assert.ok(collabCtx.includes('Relevant Recent Discussion:'));
    });

    it('evaluateContextIntegrity Check #13 blocks advisory proposals and raw discussion in EXECUTION mode', () => {
      const baseInput = {
        conversationId: convId2,
        pipelineRunId: 'run-2',
        agentName: 'Coder',
        mode: 'EXECUTION' as const,
        stageName: 'Coder',
        assignment: 'Implement index.html',
        systemContext: 'You are Coder.',
        sourceRefs: [],
        estimatedInputTokens: 100,
        maxInputTokens: 8192,
        mandatoryReqCodes: [],
        requiredArtifactNames: [],
        expectedArtifactHashes: {},
        committedDecisionTitles: [],
        cacheHit: false,
      };

      const advisoryLeak = evaluateContextIntegrity({
        ...baseInput,
        userContext: '- [PROPOSED — ADVISORY DISCUSSION ONLY] Do X',
      });
      assert.strictEqual(advisoryLeak.status, 'BLOCKED');

      const rawDiscussionLeak = evaluateContextIntegrity({
        ...baseInput,
        userContext: 'Some context\n\nRelevant Recent Discussion:\n- [Planner]: hi',
      });
      assert.strictEqual(rawDiscussionLeak.status, 'BLOCKED');
    });
  });

  describe('Vector 3: Fail-Closed Registry Tool Wiring', () => {
    it('wires Tester, Security, and Reviewer tools directly to *.allowedTools and rejects forbidden overrides', () => {
      assert.deepStrictEqual(AGENT_DEFS.Tester.tools, testerAllowedTools);
      assert.deepStrictEqual(AGENT_DEFS.Security.tools, securityAllowedTools);
      assert.deepStrictEqual(AGENT_DEFS.Reviewer.tools, reviewerAllowedTools);

      assert.throws(
        () => resolveStageTools('Tester', ['read_file'], { deterministic: true }),
        /Registry Policy Error/
      );
      assert.throws(
        () => resolveStageTools('Security', ['write_file'], { readOnly: true }),
        /Registry Policy Error/
      );
      assert.deepStrictEqual(resolveStageTools('Security', ['read_file'], { readOnly: true }), ['read_file']);
    });
  });

  describe('Vector 4: Safe Workspace Preview Flush (Zero Child Spawning)', () => {
    it('flushes workspace to disk and emits sandboxed preview guidance without spawning OS child processes', async () => {
      await prisma.virtualFile.create({
        data: {
          conversationId: convId4,
          filePath: 'index.html',
          content: '<!doctype html><html><body>OK</body></html>',
        },
      });
      await prisma.virtualFile.create({
        data: {
          conversationId: convId4,
          filePath: 'server.js',
          content: 'console.log("should never spawn");',
        },
      });

      const events: any[] = [];
      await launchVSCodePreview(convId4, (evt) => events.push(evt));

      assert.strictEqual(previewProcesses.has(convId4), false, 'Must not spawn or track live child preview processes');
      const flushedHtml = path.join(process.cwd(), 'projects', convId4, 'index.html');
      assert.ok(fs.existsSync(flushedHtml), 'Must flush VFS workspace files to disk');
      assert.ok(events.some((e) => e.type === 'AGENT_LOG' && String(e.message).includes('sandboxed Live Preview')));
    });
  });

  describe('Vector 5: Self-Healer Guardrails & Fail-Closed Blueprint Preflight', () => {
    it('retries Blueprinter directly on UNAUTHORIZED_BLUEPRINT_FILE and never invokes Architect', async () => {
      const stages: string[] = [];
      let attempts = 0;

      const res = await executeWithSelfHealingThrowLoop({
        stageName: 'Blueprinter',
        maxThrowHealRounds: 2,
        onEvent: () => {},
        executeStage: async (stage, directive) => {
          stages.push(stage);
          if (stage === 'Blueprinter') {
            attempts++;
            if (attempts === 1) {
              throw new Error('Stage validation failed for Blueprinter: UNAUTHORIZED_BLUEPRINT_FILE extra.ts');
            }
            assert.ok(directive?.includes('UNAUTHORIZED_BLUEPRINT_FILE'));
            return { content: 'clean-blueprint' };
          }
          throw new Error(`Unexpected upstream stage invocation: ${stage}`);
        },
      });

      assert.deepStrictEqual(stages, ['Blueprinter', 'Blueprinter']);
      assert.deepStrictEqual(res, { content: 'clean-blueprint' });
    });

    it('re-throws ARCHITECTURE_REVISION_REQUIRED immediately when allowUpstreamArchitectureRevision=false', async () => {
      const stages: string[] = [];

      await assert.rejects(
        () =>
          executeWithSelfHealingThrowLoop({
            stageName: 'Blueprinter',
            maxThrowHealRounds: 2,
            allowUpstreamArchitectureRevision: false,
            onEvent: () => {},
            executeStage: async (stage) => {
              stages.push(stage);
              throw new Error(
                'Stage validation failed for Blueprinter: ARCHITECTURE_REVISION_REQUIRED: missing src/extra.ts'
              );
            },
          }),
        /ARCHITECTURE_REVISION_REQUIRED/
      );

      assert.deepStrictEqual(stages, ['Blueprinter']);
    });

    it('runAgent fails closed when an implementation file is absent from blueprint.md', async () => {
      const run = await prisma.pipelineRun.create({
        data: { conversationId: convId5, state: 'RUNNING', currentStage: 'Coder', attempt: 1 },
      });
      await writeVirtualFile(
        convId5,
        'blueprint.md',
        '### File: src/app/page.tsx\n- **Module**: Frontend Application\n- **Dependencies**: None\n- **Exports**: Page\n',
        { pipelineRunId: run.id, allowControlPlane: true }
      );
      const mem = await loadExecutiveMemory(convId5);
      const ledger = new StageLedger(convId5, mem);

      await assert.rejects(
        () =>
          runAgent(
            convId5,
            'Coder',
            'Implement missing module',
            () => {},
            ledger,
            1,
            undefined,
            undefined,
            undefined,
            'src/lib/unplanned-module.ts',
            false,
            { pipelineRunId: run.id, bufferVfsWrites: true }
          ),
        /absent from blueprint\.md/
      );
    });
  });
});
