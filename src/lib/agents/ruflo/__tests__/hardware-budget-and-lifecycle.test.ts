/**
 * @file Verification tests for hardware-aware context budgeting, target-scoped Coder
 * slicing & windowing, shared model lifecycle lease coordination, and lossless sidecars.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStageContextBudget,
  DEFAULT_HARDWARE_AWARE_CONFIG,
  type HostResourceSnapshot,
} from '../runtime/perf-config';
import {
  prepareModelForStage,
  resetModelRuntimeForTests,
  scheduleModelExecution,
  withModelLifecycleLease,
  type FetchResponseLike,
} from '../runtime/model-runtime';
import { formatWindowedSource, selectRelevantSpecEntries } from '../coder-context';
import { buildLosslessArtifactSummary } from '../contracts/artifact-summary';

/** Builds a synthetic host memory snapshot for deterministic hardware budget tests. */
function makeHost(overrides: Partial<HostResourceSnapshot> = {}): HostResourceSnapshot {
  return {
    ramTotalMb: 16384,
    ramAvailableMb: 9000,
    ramUsedMb: 7384,
    ramUsedRatio: 0.45,
    swapTotalMb: 8192,
    swapUsedMb: 0,
    cpuCount: 8,
    loadAvg1m: 0.5,
    memoryPressure: false,
    ...overrides,
  };
}

describe('Hardware-aware context budget, target slicing, lifecycle lease & sidecars', () => {
  it('computeStageContextBudget keeps maxInputTokens strictly below numCtx minus output and reserve', () => {
    const budget = computeStageContextBudget({
      modelName: 'qwen2.5-coder:14b',
      expectedOutputTokens: 2048,
      config: {
        ...DEFAULT_HARDWARE_AWARE_CONFIG,
        maxRamBudgetMb: 12288,
        defaultContextTokens: 4096,
        maxContextTokens: 6144,
      },
      host: makeHost(),
    });

    assert.ok(budget.ramBudgetMb <= 12288);
    assert.ok(budget.numCtx >= 4096 && budget.numCtx <= 6144);
    assert.strictEqual(
      budget.maxInputTokens,
      budget.numCtx - budget.reservedOutputTokens - budget.safetyReserveTokens
    );
    assert.ok(budget.maxInputTokens >= 1024);
  });

  it('selectRelevantSpecEntries selects matching entries and indexes unmatched entries without dropping them', () => {
    const section = [
      '### POST /api/tasks\nCreates a task item for the user dashboard module.\n' + 'x'.repeat(600),
      '### GET /api/billing/invoices\nLists billing invoices and payment receipts.\n' + 'y'.repeat(600),
      '### DELETE /api/admin/audit-logs\nPurges audit log archives.\n' + 'z'.repeat(600),
    ].join('\n\n');

    const result = selectRelevantSpecEntries({
      sectionContent: section,
      entryKind: 'endpoint',
      target: {
        targetFile: 'src/app/api/tasks/route.ts',
        ownerModule: 'dashboard',
        dependencyPaths: [],
        referencedSpecFiles: ['backend_spec.md'],
        identifiers: ['tasks', 'task'],
        requirementIds: [],
      },
    });

    assert.strictEqual(result.selected.length, 1);
    assert.ok(result.selected[0].includes('POST /api/tasks'));
    assert.strictEqual(result.index.length, 2);
    assert.ok(result.index.some((line) => line.includes('/api/billing/invoices')));
    assert.ok(result.index.some((line) => line.includes('/api/admin/audit-logs')));
  });

  it('formatWindowedSource returns full source when small and explicit [WINDOWED] markers when oversized', () => {
    const small = formatWindowedSource({
      filePath: 'src/a.ts',
      content: 'export const a = 1;\nexport const b = 2;',
      maxChars: 500,
    });
    assert.strictEqual(small.windowed, false);
    assert.strictEqual(small.text, 'export const a = 1;\nexport const b = 2;');

    const bigContent = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n');
    const big = formatWindowedSource({
      filePath: 'src/big.ts',
      content: bigContent,
      maxChars: 800,
    });
    assert.strictEqual(big.windowed, true);
    assert.ok(big.text.includes('[WINDOWED:'));
    assert.ok(big.text.includes('read_file'));
    assert.ok(big.text.includes('1: export const line1 = 1;'));
  });

  it('withModelLifecycleLease prevents overlap with active generations and cancels aborted waiters', async () => {
    resetModelRuntimeForTests();
    const order: string[] = [];

    const genPromise = scheduleModelExecution(
      { modelName: 'qwen2.5:7b', agentName: 'Queen' },
      async () => {
        order.push('gen:start');
        await new Promise((r) => setTimeout(r, 40));
        order.push('gen:end');
      }
    );

    const leasePromise = withModelLifecycleLease('EVICT', async () => {
      order.push('evict:start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('evict:end');
    });

    const controller = new AbortController();
    const abortedPromise = withModelLifecycleLease(
      'PREWARM',
      async () => {
        order.push('aborted:should-not-run');
      },
      controller.signal
    );
    controller.abort();

    await assert.rejects(abortedPromise, /aborted/i);
    await Promise.all([genPromise, leasePromise]);

    assert.deepStrictEqual(order, ['gen:start', 'gen:end', 'evict:start', 'evict:end']);
  });

  it('prepareModelForStage refuses oversized target models when budget is exceeded', async () => {
    resetModelRuntimeForTests();
    const fakeFetch = async (url: string): Promise<FetchResponseLike> => {
      if (url.endsWith('/api/ps')) {
        return { ok: true, json: async () => ({ models: [] }) };
      }
      return { ok: true, json: async () => ({}) };
    };

    const outcome = await prepareModelForStage({
      host: 'http://127.0.0.1:11434',
      targetModel: 'qwen3-coder:30b',
      targetContextTokens: 4096,
      maxRamBudgetMb: 12288,
      fetchImpl: fakeFetch,
    });

    assert.strictEqual(outcome.ready, false);
    assert.ok(outcome.reason && outcome.reason.includes('exceeding budget'));
  });

  it('buildLosslessArtifactSummary preserves IDs, paths, endpoints, and tables while dropping narrative prose', () => {
    const content = [
      '# Architecture',
      'This is a long explanatory narrative paragraph describing the system philosophy.',
      '## Modules',
      '- **Core Module**: owns `src/app/page.tsx` and satisfies FR-001.',
      '| Method | Path |',
      '| POST | /api/tasks |',
    ].join('\n');

    const summary = buildLosslessArtifactSummary('architecture.md', content, 'abcdef1234567890');
    assert.ok(summary.summaryText.includes('# Architecture'));
    assert.ok(summary.summaryText.includes('src/app/page.tsx'));
    assert.ok(summary.summaryText.includes('FR-001'));
    assert.ok(summary.summaryText.includes('POST | /api/tasks'));
    assert.strictEqual(summary.summaryText.includes('system philosophy'), false);
  });
});
