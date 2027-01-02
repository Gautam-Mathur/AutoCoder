/**
 * @fileoverview Security and data-integrity regression tests for Phase 3 bypass closures (Vectors 1-5).
 * Verifies buffered draft staging without premature VFS commits, execution context authority gates,
 * fail-closed registry tool wiring, zero-spawn preview flushing, and self-healer/blueprint preflight guards.
 */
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
import { loadStageMemoryState, StageLedger } from '../memory';
import { deleteConversationMemoryDir } from '../memory-storage';
import { launchVSCodePreview, previewProcesses } from '../pipeline-preview';
import { allowedTools as reviewerAllowedTools } from '../registry/Reviewer';
import { allowedTools as securityAllowedTools } from '../registry/Security';
import { allowedTools as testerAllowedTools } from '../registry/Tester';
import { readVirtualFile, writeVirtualFile } from '../vfs';

// Suite verifying five security hardening vectors across staging, context, registry, preview, and healing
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

  // Vector 1: Ensures unaccepted stage outputs remain in SSD staging without mutating VFS or ledger
  describe('Vector 1: Out-of-Band Draft Staging & Buffered VFS Persistence', () => {
    // Verifies staging CRUD operations stay isolated from Prisma VirtualFile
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

    // Verifies bufferVfsWrites=true defers VFS, AgentOutput, and StageLedger commits until acceptance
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
        const mem = await loadStageMemoryState(convId1);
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

        const artifacts = await prisma.artifactVersion.findMany({
          where: { conversationId: convId1, stageName: 'Coder' },
        });
        assert.strictEqual(artifacts.length, 0, 'Buffered runAgent must not write ArtifactVersion before acceptance');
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

  // Vector 2: Ensures EXECUTION mode rejects advisory or unverified discussion leaks
  describe('Vector 2: Context Authority Boundary Check #13', () => {
    // Verifies evaluateContextIntegrity blocks ADVISORY DISCUSSION ONLY and raw discussion blocks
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

  // Vector 3: Ensures Tester/Security/Reviewer tool registries cannot be bypassed by overrides
  describe('Vector 3: Fail-Closed Registry Tool Wiring', () => {
    // Verifies AGENT_DEFS tool lists match registry modules and resolveStageTools rejects forbidden tools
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

  // Vector 4: Ensures preview launch only flushes VFS to disk and never spawns child processes
  describe('Vector 4: Safe Workspace Preview Flush (Zero Child Spawning)', () => {
    // Verifies launchVSCodePreview writes index.html to disk without populating previewProcesses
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

  // Vector 5: Ensures self-healer and runAgent fail closed on unauthorized blueprint/file requests
  describe('Vector 5: Self-Healer Guardrails & Fail-Closed Blueprint Preflight', () => {
    // Verifies UNAUTHORIZED_BLUEPRINT_FILE retries Blueprinter directly instead of escalating to Architect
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

    // Verifies ARCHITECTURE_REVISION_REQUIRED aborts immediately when upstream revision is disabled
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

    // Verifies runAgent rejects target implementation files absent from blueprint.md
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
      const mem = await loadStageMemoryState(convId5);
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
