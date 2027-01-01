/**
 * @fileoverview Tests for hardware-aware RAM/iGPU budget enforcement and 5GB SSD cache acceleration.
 * Verifies `computeHardwareInferenceEnvelope`, `evictOtherModelsIfLowRam`, LRU SSD cache
 * eviction, L2 SSD context-pack fallback after L1 flush, and AST summary caching.
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { prisma } from '../../../db';
import {
  clearSsdCacheForTests,
  enforceSsdStorageBudget,
  getSsdCacheEntry,
  getSsdCacheStats,
  invalidateSsdCacheEntries,
  putSsdCacheEntry,
} from '../cache/ssd-cache-manager';
import {
  computeHardwareInferenceEnvelope,
  DEFAULT_HARDWARE_AWARE_CONFIG,
  evictOtherModelsIfLowRam,
  resetModelRuntimeForTests,
  resetPerformanceConfig,
} from '../runtime';
import {
  buildAgentContext,
  clearAllContextCaches,
  clearContinuityStoreForTests,
  clearL1ContextCacheOnlyForTests,
} from '../context';
import { buildLogicFlowFromSnapshot } from '../logic-flow-builder';
import { deleteConversationMemoryDir } from '../memory-storage';
import type { InferenceOptions } from '../../inference';

// Suite covering 20GB RAM / 1GB iGPU runtime limits and 5GB fixed SSD cache mechanics
describe('Hardware Budget (20GB RAM + 1GB iGPU) & 5GB Fixed SSD Cache Acceleration', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autocoder-ssd-5gb-'));
  const prevMemDir = process.env.AUTOCODER_MEMORY_DIR;
  const createdConvIds: string[] = [];

  beforeEach(() => {
    process.env.AUTOCODER_MEMORY_DIR = tempRoot;
    resetPerformanceConfig();
    resetModelRuntimeForTests();
    clearAllContextCaches();
    clearContinuityStoreForTests();
    clearSsdCacheForTests(tempRoot);
  });

  after(async () => {
    for (const id of createdConvIds) {
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
      deleteConversationMemoryDir(id);
    }
    clearAllContextCaches();
    clearSsdCacheForTests(tempRoot);
    if (prevMemDir === undefined) delete process.env.AUTOCODER_MEMORY_DIR;
    else process.env.AUTOCODER_MEMORY_DIR = prevMemDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // Verifies 20GB RAM / 1GB iGPU / 5GB SSD defaults, context sizing, and resident model eviction
  it('1. Enforces default 20GB RAM, 1GB iGPU, 5GB SSD budgets and tunes Ollama options safely', async () => {
    assert.strictEqual(DEFAULT_HARDWARE_AWARE_CONFIG.maxRamBudgetMb, 20480);
    assert.strictEqual(DEFAULT_HARDWARE_AWARE_CONFIG.gpuVramBudgetMb, 1024);
    assert.strictEqual(DEFAULT_HARDWARE_AWARE_CONFIG.ssdCacheMaxMb, 5120);

    // 30B model on 20GB ceiling tightly caps KV context & keeps iGPU layers at 0 to prevent swap stalls
    const env30b = computeHardwareInferenceEnvelope({
      modelName: 'qwen3-coder:30b',
      neededContextTokens: 16384,
    });
    assert.ok(env30b.numCtx <= 6144, `Expected tight 30B numCtx <= 6144, got ${env30b.numCtx}`);
    assert.strictEqual(env30b.numGpu, 0);
    assert.ok(env30b.estimatedWeightMb + env30b.estimatedKvMb <= 20480);

    // 7B model fits comfortably inside 20GB RAM + offloads safe starter layers within 1GB iGPU
    const env7b = computeHardwareInferenceEnvelope({
      modelName: 'qwen2.5:7b',
      neededContextTokens: 8192,
    });
    assert.strictEqual(env7b.numCtx, 8192);
    assert.ok(env7b.numGpu > 0 && env7b.numGpu <= 6);
    assert.ok(env7b.numBatch >= 256);
    assert.ok(env7b.numThread >= 2);

    // Enforces 20GB ceiling even if host reports large free RAM by evicting resident models before 30B load
    const evicted: string[] = [];
    type EvictFetch = NonNullable<Parameters<typeof evictOtherModelsIfLowRam>[0]['fetchImpl']>;
    const mockFetch: EvictFetch = async (url, init) => {
      if (url.endsWith('/api/ps')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'gemma3:12b', model: 'gemma3:12b', size: 8_200_000_000 }],
          }),
        };
      }
      if (url.endsWith('/api/generate')) {
        const body = JSON.parse(String(init?.body || '{}')) as { model: string };
        evicted.push(body.model);
        return { ok: true, json: async () => ({ done: true }) };
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const res = await evictOtherModelsIfLowRam({
      host: 'http://127.0.0.1:11434',
      targetModel: 'qwen3-coder:30b',
      safetyBufferMb: 0,
      maxRamBudgetMb: 20480,
      fetchImpl: mockFetch,
    });
    assert.deepStrictEqual(res.evictedModels, ['gemma3:12b']);
    assert.deepStrictEqual(evicted, ['gemma3:12b']);
  });

  // Verifies LRU eviction removes cold blobs when SSD budget is exceeded while keeping hot keys
  it('2. Enforces fixed SSD quota via LRU eviction and preserves hot entries', async () => {
    const capBytes = 8192;
    const largeChunk = 'X'.repeat(2400);

    assert.strictEqual(
      putSsdCacheEntry({
        bucket: 'llm-responses',
        key: 'old-key-1',
        value: { text: largeChunk },
        memoryRootDir: tempRoot,
        maxBytesOverride: capBytes,
      }),
      true
    );
    await new Promise((r) => setTimeout(r, 10));

    assert.strictEqual(
      putSsdCacheEntry({
        bucket: 'llm-responses',
        key: 'hot-key-2',
        value: { text: largeChunk },
        memoryRootDir: tempRoot,
        maxBytesOverride: capBytes,
      }),
      true
    );
    await new Promise((r) => setTimeout(r, 10));

    // Touch hot-key-2 so old-key-1 becomes LRU victim
    const hitBefore = getSsdCacheEntry<{ text: string }>({
      bucket: 'llm-responses',
      key: 'hot-key-2',
      memoryRootDir: tempRoot,
    });
    assert.ok(hitBefore?.text === largeChunk);
    await new Promise((r) => setTimeout(r, 10));

    // Adding third+fourth blobs triggers LRU eviction under the 8192-byte budget
    putSsdCacheEntry({
      bucket: 'llm-responses',
      key: 'new-key-3',
      value: { text: largeChunk },
      memoryRootDir: tempRoot,
      maxBytesOverride: capBytes,
    });
    putSsdCacheEntry({
      bucket: 'llm-responses',
      key: 'new-key-4',
      value: { text: largeChunk },
      memoryRootDir: tempRoot,
      maxBytesOverride: capBytes,
    });

    const enforce = enforceSsdStorageBudget({ memoryRootDir: tempRoot, maxBytes: capBytes });
    assert.ok(enforce.totalBytesAfter <= capBytes, `SSD size ${enforce.totalBytesAfter} exceeded ${capBytes}`);
    assert.strictEqual(
      getSsdCacheEntry({ bucket: 'llm-responses', key: 'old-key-1', memoryRootDir: tempRoot }),
      null,
      'Cold LRU entry must be evicted first'
    );

    const stats = getSsdCacheStats(tempRoot);
    assert.ok(stats.evictedCount >= 1);
    assert.ok(stats.hitCount >= 1);
  });

  // Verifies L2 SSD context packs survive L1 RAM eviction and AST summaries populate L2 cache
  it('3. Serves L2 SSD Context Packs after L1 RAM cache flush and accelerates repeated AST graph builds', async () => {
    const convId = `test-ssd-l2-${Date.now()}`;
    createdConvIds.push(convId);

    await prisma.conversation.create({
      data: {
        id: convId,
        title: 'SSD L2 Cache Project',
        status: 'Running',
        currentStage: 'Architect',
        originalPrompt: 'Build fast cached workflow engine.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Architect',
      },
    });

    // Cold build writes BOTH L1 RAM & L2 SSD context pack
    const coldCtx = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: run.id,
      agentName: 'Architect',
      mode: 'EXECUTION',
      stageName: 'Architect',
      assignment: 'Design modular architecture',
      maxInputTokens: 4096,
    });
    assert.strictEqual(coldCtx.cacheHit, false);

    // Wipe ONLY L1 in-memory cache (simulating worker restart / RAM trim under 20GB ceiling)
    clearL1ContextCacheOnlyForTests();

    const warmFromSsd = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: run.id,
      agentName: 'Architect',
      mode: 'EXECUTION',
      stageName: 'Architect',
      assignment: 'Design modular architecture',
      maxInputTokens: 4096,
    });
    assert.strictEqual(warmFromSsd.cacheHit, true, 'L2 SSD context-pack cache must hit after L1 flush');
    assert.strictEqual(warmFromSsd.contextHash, coldCtx.contextHash);

    // Invalidating conversation purges L2 SSD entries cleanly
    invalidateSsdCacheEntries({ bucket: 'context-packs', conversationId: convId, memoryRootDir: tempRoot });
    clearL1ContextCacheOnlyForTests();
    const afterInvalidation = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: run.id,
      agentName: 'Architect',
      mode: 'EXECUTION',
      stageName: 'Architect',
      assignment: 'Design modular architecture',
      maxInputTokens: 4096,
    });
    assert.strictEqual(afterInvalidation.cacheHit, false);

    // Warm AST extraction in buildLogicFlowFromSnapshot populates L2 ast-summaries cleanly
    const srcFiles = new Map<string, string>([
      [
        'src/lib/service.ts',
        'export function computeHash(x: string): string { return x.trim(); }\n' +
          'export const VERSION = "1.0.0";\n',
      ],
    ]);
    const g1 = buildLogicFlowFromSnapshot({
      conversationId: convId,
      projectTitle: 'AST Cache Demo',
      currentStage: 'Coder',
      pipelineStatus: 'Active',
      specs: {},
      sourceFiles: srcFiles,
    });
    const g2 = buildLogicFlowFromSnapshot({
      conversationId: convId,
      projectTitle: 'AST Cache Demo',
      currentStage: 'Coder',
      pipelineStatus: 'Active',
      specs: {},
      sourceFiles: srcFiles,
    });
    assert.strictEqual(g1.nodes.length, g2.nodes.length);
    const stats = getSsdCacheStats(tempRoot);
    assert.ok(stats.buckets['ast-summaries'].count >= 1);
    assert.ok(stats.buckets['ast-summaries'].bytes > 0);
  });

  // Verifies selective eviction unloads the heaviest co-resident model first before loading a 14B model
  it('4. Keeps small fast chat model co-resident with 14B inside 20GB and selectively evicts heaviest excess', async () => {
    type EvictFetch = NonNullable<Parameters<typeof evictOtherModelsIfLowRam>[0]['fetchImpl']>;
    const evicted: string[] = [];
    // Simulate host where both qwen2.5:3b (1.9GB) and gemma3:12b (8.1GB) are resident,
    // and now qwen2.5-coder:14b (9.6GB) is requested under maxCoResidentModels=2 & 20GB cap.
    const resident = [
      { name: 'qwen2.5:3b', size: 1_900 * 1024 * 1024 },
      { name: 'gemma3:12b', size: 8_100 * 1024 * 1024 },
    ];
    const mockFetch: EvictFetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/ps')) {
        return { ok: true, json: async () => ({ models: resident }) };
      }
      if (url.endsWith('/api/generate')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.keep_alive === 0) evicted.push(body.model);
        return { ok: true, json: async () => ({ done: true }) };
      }
      return { ok: false, json: async () => ({}) };
    };

    const res = await evictOtherModelsIfLowRam({
      host: 'http://127.0.0.1:11434',
      targetModel: 'qwen2.5-coder:14b',
      safetyBufferMb: 1000,
      maxRamBudgetMb: 20480,
      allowDuringSlotPreparation: true,
      fetchImpl: mockFetch,
    });

    assert.ok(res.evictedModels.includes('gemma3:12b'), 'Heaviest excess model gemma3:12b should be evicted first');
    assert.ok(
      !res.evictedModels.includes('qwen2.5:3b') || res.availableMbBefore < 10600,
      'Lightweight qwen2.5:3b stays co-resident unless free host RAM itself is critically low'
    );
  });
});
