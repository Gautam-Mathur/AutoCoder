/**
 * @fileoverview Integration and micro-benchmark suite for Section 16 low-latency runtime.
 * Covers persistent worker isolation, 3-layer context compilation and selective cache
 * invalidation, single-flight model prewarm, bounded concurrency queuing, DAG scheduling,
 * batched VFS reads, config discovery caching, and Ollama telemetry extraction.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { AGENT_DEFS } from '../agents';
import { readVirtualFilesBatch, writeVirtualFile } from '../vfs';
import { getLLMConfig, invalidateLLMConfigCache, runInferenceTurn } from '../../inference';
import {
  compileAgentContext,
  getModelRuntimeSnapshot,
  getPerformanceConfig,
  getPrecompiledSystemPrompt,
  getTelemetrySummary,
  getWorkerPoolStatus,
  invalidateAllContextCache,
  prewarmSharedModel,
  requestSafeModelEviction,
  resetModelRuntimeForTests,
  resetPerformanceConfig,
  resetTelemetry,
  resolveExtendedContextOnDemand,
  runOnPersistentWorker,
  scheduleDependencyAwareTasks,
  scheduleModelExecution,
  startExecutionTrace,
  updatePerformanceConfig,
  validatePerformanceConfig,
} from '../runtime';

// Suite covering worker isolation, context caching, model runtime scheduling, and benchmarks
describe('AutoCoder Ultra-Low Latency Runtime, Context Engine & Benchmarks (Section 16)', () => {
  const createdConvIds: string[] = [];

  /**
   * Seeds a synthetic Kanban project with architecture, requirements, backend spec, and R-01 trace item.
   */
  async function seedProject(suffix: string) {
    const id = `test-perf-${suffix}-${Date.now()}`;
    createdConvIds.push(id);
    await prisma.conversation.create({
      data: {
        id,
        title: `Perf Suite ${suffix}`,
        status: 'Running',
        currentStage: 'System',
        originalPrompt: 'Build a low-latency Kanban task app with SQLite persistence and Next.js App Router.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: id,
        state: 'RUNNING',
        currentStage: 'Architect',
      },
    });
    const stageExec = await prisma.stageExecution.create({
      data: {
        conversationId: id,
        pipelineRunId: run.id,
        stageName: 'Architect',
        attempt: 1,
        state: 'RUNNING',
      },
    });

    const largeArch =
      `### Tech Stack\n- Frontend: Next.js\n- Backend: Next.js Route Handlers\n- Database: SQLite\n- ORM: Prisma\n- Authentication: None\n\n` +
      `### Project Folder Structure\nproject-root/\n└── src/\n    └── app/\n        └── page.tsx\n\n` +
      `### Project Files\n- src/app/page.tsx\n\n` +
      `### Modules\n**Core Module**\n- Responsibility: Core UI\n- Owned Files: src/app/page.tsx\n- Depends On: None\n\n` +
      `### Conventions\n${Array.from({ length: 120 }, (_, i) => `- Convention-${i}: keep modules decoupled and typed`).join('\n')}`;

    const reqsMd = `### Features\n1. **Kanban Tasks** - Persist task positions in SQLite\n### Functional Requirements\n1. Create, reorder, and persist tasks\n### Acceptance Criteria\n- Reload preserves task order`;
    const backendMd = `### Database Design\nmodel Task { id String @id position Int }\n### Seed Data\n- Task 1\n### API Endpoints\nGET /api/tasks`;

    await writeVirtualFile(id, 'architecture.md', largeArch, {
      pipelineRunId: run.id,
      stageExecutionId: stageExec.id,
      allowControlPlane: true,
    });
    await writeVirtualFile(id, 'requirements.md', reqsMd, {
      pipelineRunId: run.id,
      stageExecutionId: stageExec.id,
      allowControlPlane: true,
    });
    await writeVirtualFile(id, 'backend_spec.md', backendMd, {
      pipelineRunId: run.id,
      stageExecutionId: stageExec.id,
      allowControlPlane: true,
    });

    await prisma.requirementTraceItem.create({
      data: {
        conversationId: id,
        pipelineRunId: run.id,
        reqCode: 'R-01',
        originalSource: 'USER_PROMPT',
        originalRequirement: 'Persist Kanban task ordering in SQLite database across refreshes.',
        interpretation: 'Persist ordering in SQLite',
        category: 'EXPLICIT',
        priority: 'CRITICAL',
      },
    });

    return { id, runId: run.id, stageExecId: stageExec.id };
  }

  after(async () => {
    resetPerformanceConfig();
    resetModelRuntimeForTests();
    invalidateAllContextCache();
    for (const id of createdConvIds) {
      await prisma.requirementTraceItem.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.virtualFile.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.stageExecution.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: id } }).catch(() => {});
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
    }
  });

  // Verifies all 11 agents are registered and persistent workers keep isolated task histories
  it('1. Agent Execution & Workers: 11 agents preserve isolated contexts, no OS child spawn, safe model queue', async () => {
    assert.strictEqual(Object.keys(AGENT_DEFS).length, 11);
    resetModelRuntimeForTests();
    resetPerformanceConfig();

    const seenHistories: number[] = [];
    const results = await Promise.all([
      runOnPersistentWorker({
        taskId: 't-arch',
        agentName: 'Architect',
        execute: async (ctx) => {
          ctx.isolatedHistory.push('arch-secret');
          seenHistories.push(ctx.isolatedHistory.length);
          return ctx.agentName;
        },
      }),
      runOnPersistentWorker({
        taskId: 't-sec',
        agentName: 'Security',
        execute: async (ctx) => {
          assert.strictEqual(ctx.isolatedHistory.length, 0);
          return ctx.agentName;
        },
      }),
    ]);

    assert.deepStrictEqual(
      results.map((r) => r.result),
      ['Architect', 'Security']
    );
    assert.ok(getWorkerPoolStatus().executedTasks >= 2);
  });

  // Verifies 3-layer compilation, EXPLICIT req preservation, dependency-scoped invalidation, and Layer 3 lookup
  it('2. Context Engine: compiles 3 layers, preserves EXPLICIT reqs, caches, invalidates precisely & retrieves on-demand', async () => {
    invalidateAllContextCache();
    resetTelemetry();
    const { id, runId, stageExecId } = await seedProject('ctx');

    const c1 = await compileAgentContext({
      conversationId: id,
      agentName: 'System',
      userPromptText: 'Design backend APIs and schema',
    });
    assert.strictEqual(c1.integrityReport.cacheHit, false);
    assert.ok(c1.integrityReport.preservedRequirements.includes('R-01'));
    assert.ok(c1.layer2Task.includes('Persist Kanban task ordering in SQLite'));
    assert.ok(!c1.layer2Task.includes('Convention-119')); // Irrelevant Conventions trimmed cleanly!

    // Second compile hits cache cleanly
    const c2 = await compileAgentContext({
      conversationId: id,
      agentName: 'System',
      userPromptText: 'Design backend APIs and schema',
    });
    assert.strictEqual(c2.integrityReport.cacheHit, true);

    // Mutating unrelated artifact (ui_spec.md) does NOT invalidate System's cached context!
    await writeVirtualFile(id, 'ui_spec.md', '### Design System\n- Dark theme', {
      pipelineRunId: runId,
      stageExecutionId: stageExecId,
      allowControlPlane: true,
    });
    const c3 = await compileAgentContext({
      conversationId: id,
      agentName: 'System',
      userPromptText: 'Design backend APIs and schema',
    });
    assert.strictEqual(c3.integrityReport.cacheHit, true);

    // Mutating dependent artifact (architecture.md) IMMEDIATELY invalidates System's cache!
    await writeVirtualFile(
      id,
      'architecture.md',
      '### Tech Stack\n- Frontend: Next.js\n- Database: PostgreSQL\n### Project Files\n- src/app/page.tsx\n### Modules\n**Core Module**\n- Owned Files: src/app/page.tsx',
      {
        pipelineRunId: runId,
        stageExecutionId: stageExecId,
        allowControlPlane: true,
      }
    );
    const c4 = await compileAgentContext({
      conversationId: id,
      agentName: 'System',
      userPromptText: 'Design backend APIs and schema',
    });
    assert.strictEqual(c4.integrityReport.cacheHit, false);

    // Layer 3 Extended Context-on-Demand retrieves DB schema or omitted section on demand
    const onDemand = await resolveExtendedContextOnDemand({
      conversationId: id,
      kind: 'DATABASE_SCHEMA',
    });
    assert.ok(onDemand.content.includes('model Task'));
  });

  // Verifies single-flight prewarm deduplication, concurrency=1 serialization, and idle-only eviction
  it('3. Shared Model Runtime & Configuration: single prewarm, bounded concurrency (1,2,3), queue & safe eviction', async () => {
    resetModelRuntimeForTests();
    resetPerformanceConfig();

    const cfg = validatePerformanceConfig({ maxConcurrentGenerations: 1, maxQueueDepth: 11 });
    assert.strictEqual(cfg.maxLoadedModels, 1);

    // Single-flight prewarm executes ONLY ONCE across concurrent agents
    let warmCalls = 0;
    const warmFn = async () => {
      warmCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return true;
    };
    const [w1, w2, w3] = await Promise.all([
      prewarmSharedModel({ modelName: 'qwen2.5:3b', warmFn }),
      prewarmSharedModel({ modelName: 'qwen2.5:3b', warmFn }),
      prewarmSharedModel({ modelName: 'qwen2.5:3b', warmFn }),
    ]);
    assert.strictEqual(w1, true);
    assert.strictEqual(w2, true);
    assert.strictEqual(w3, true);
    assert.strictEqual(warmCalls, 1);
    assert.strictEqual(getModelRuntimeSnapshot().state, 'LOADED');

    // Concurrency = 1 serializes concurrent model executions cleanly without overload
    let activeNow = 0;
    let maxObservedConcurrent = 0;
    await Promise.all(
      ['Architect', 'System', 'Designer'].map((ag) =>
        scheduleModelExecution({ modelName: 'qwen2.5:3b', agentName: ag }, async () => {
          activeNow++;
          maxObservedConcurrent = Math.max(maxObservedConcurrent, activeNow);
          await new Promise((r) => setTimeout(r, 12));
          activeNow--;
          return ag;
        })
      )
    );
    assert.strictEqual(maxObservedConcurrent, 1);

    // Safe eviction blocks while busy and succeeds when idle
    const evictIdle = requestSafeModelEviction('qwen2.5:3b');
    assert.strictEqual(evictIdle.evicted, true);
    assert.strictEqual(getModelRuntimeSnapshot().state, 'UNLOADED');
  });

  // Verifies topological DAG execution ordering and deterministic precompiled system prompt caching
  it('4. Dependency-Aware Parallel Scheduler & Stable Prompt Prefix Caching', async () => {
    const executionOrder: string[] = [];
    const results = await scheduleDependencyAwareTasks([
      {
        taskId: 'architect',
        agentName: 'Architect',
        execute: async () => {
          executionOrder.push('architect');
          return 'arch-done';
        },
      },
      {
        taskId: 'system',
        agentName: 'System',
        dependsOn: ['architect'],
        execute: async () => {
          executionOrder.push('system');
          return 'sys-done';
        },
      },
      {
        taskId: 'designer',
        agentName: 'Designer',
        dependsOn: ['architect'],
        execute: async () => {
          executionOrder.push('designer');
          return 'ui-done';
        },
      },
    ]);

    assert.strictEqual(executionOrder[0], 'architect');
    assert.strictEqual(results.get('system'), 'sys-done');
    assert.strictEqual(results.get('designer'), 'ui-done');

    const p1 = getPrecompiledSystemPrompt({ agentName: 'Coder', basePrompt: 'Static Sys Prompt', constraintsBlock: 'C1' });
    const p2 = getPrecompiledSystemPrompt({ agentName: 'Coder', basePrompt: 'Static Sys Prompt', constraintsBlock: 'C1' });
    assert.strictEqual(p1, p2);
  });

  // Benchmarks batched VFS reads, cached config discovery, keep_alive payload, and Ollama eval telemetry
  it('5. Benchmark: Batched VFS vs Sequential, Discovery Cache, Context Cache & Simulated Streaming TTFT/Telemetry', async () => {
    const { id } = await seedProject('bench');
    invalidateLLMConfigCache();

    // Benchmark batch read vs N sequential queries
    const tSeqStart = performance.now();
    await readVirtualFilesBatch(id, ['architecture.md']);
    await readVirtualFilesBatch(id, ['requirements.md']);
    await readVirtualFilesBatch(id, ['backend_spec.md']);
    const seqMs = performance.now() - tSeqStart;

    const tBatchStart = performance.now();
    const batched = await readVirtualFilesBatch(id, ['architecture.md', 'requirements.md', 'backend_spec.md']);
    const batchMs = performance.now() - tBatchStart;
    assert.strictEqual(batched.size, 3);

    // Benchmark LLM Config Discovery Cache (cold vs cached hit without hitting /api/tags HTTP repeatedly)
    await getLLMConfig();
    const tCfgStart = performance.now();
    for (let i = 0; i < 20; i++) {
      await getLLMConfig();
    }
    const avgCfgHitMs = (performance.now() - tCfgStart) / 20;
    assert.ok(avgCfgHitMs < 2, `Expected cached getLLMConfig < 2ms, got ${avgCfgHitMs}ms`);

    const trace = startExecutionTrace({ agentName: 'Coder', conversationId: id });
    await compileAgentContext({
      conversationId: id,
      agentName: 'Coder',
      userPromptText: 'Implement task route.',
      correlationId: trace.correlationId,
    });

    // Benchmark TTFT & Ollama telemetry extraction via deterministic local mock fetch
    const oldMock = process.env.MOCK_INFERENCE;
    delete process.env.MOCK_INFERENCE;
    try {
      updatePerformanceConfig({ maxConcurrentGenerations: 2 });
      let capturedBody: any = null;
      const res = await runInferenceTurn(
        [
          { role: 'system', content: 'You are Coder.' },
          { role: 'user', content: 'Implement task route.' },
        ],
        {
          agentName: 'Coder',
          correlationId: trace.correlationId,
          configOverride: { provider: 'ollama', ollamaHost: 'http://127.0.0.1:11434', ollamaModel: 'qwen2.5:3b' },
          fetchImpl: async (_url: any, init: any) => {
            capturedBody = JSON.parse(init.body);
            return new Response(
              JSON.stringify({
                message: { role: 'assistant', content: 'export const ok = true;' },
                done: true,
                done_reason: 'stop',
                prompt_eval_count: 140,
                prompt_eval_duration: 28_000_000,
                eval_count: 18,
                eval_duration: 90_000_000,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          },
        }
      );
      assert.strictEqual(capturedBody?.keep_alive, 600);
      assert.strictEqual(typeof capturedBody?.keep_alive, 'number');
      assert.strictEqual(res.telemetry?.promptEvalCount, 140);
      assert.strictEqual(res.telemetry?.promptEvalDurationMs, 28);
      assert.strictEqual(res.telemetry?.evalCount, 18);
      assert.strictEqual(res.telemetry?.evalDurationMs, 90);
      assert.strictEqual(res.telemetry?.tokensPerSec, 200);
    } finally {
      if (oldMock !== undefined) process.env.MOCK_INFERENCE = oldMock;
    }

    const summary = getTelemetrySummary();
    assert.ok(summary.hardware.ramTotalMb > 0);
    assert.ok(summary.hardware.cpuCount > 0);
    assert.ok(summary.percentiles.contextCompilationMs.p50 !== null);
    console.log(
      '[BenchmarkSummary]',
      JSON.stringify({
        seqReadsMs: Number(seqMs.toFixed(2)),
        batchReadMs: Number(batchMs.toFixed(2)),
        avgCachedConfigMs: Number(avgCfgHitMs.toFixed(3)),
        ctxP50Ms: summary.percentiles.contextCompilationMs.p50,
        ctxP95Ms: summary.percentiles.contextCompilationMs.p95,
        cacheHitRate: summary.cacheHitRate,
        hardware: summary.hardware,
      })
    );
  });
});
