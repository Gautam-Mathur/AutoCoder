/**
 * @fileoverview Regression test suite for Ruflo runtime hardening fixes (#1-#7).
 * Verifies stalled-stream idle timeout recovery, tier-model routing under config overrides,
 * generated Prisma client dependency checks, preview process cleanup, and SQLite WAL mode.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runInferenceTurn } from '../../inference';
import { areDependenciesInstalled } from '../runtime-validator';
import { previewProcesses, stopPreviewProcess } from '../pipeline-lifecycle';
import { prisma } from '../../../db';

// Suite covering targeted runtime stability and reliability regressions
describe('Runtime Hardening Fixes (#1–#7)', () => {
  // Verifies streamIdleTimeoutMs aborts hung streams promptly and triggers retry recovery
  it('#1: retries a stalled Ollama stream quickly via streamIdleTimeoutMs instead of hanging 10+ minutes', async () => {
    const oldMock = process.env.MOCK_INFERENCE;
    delete process.env.MOCK_INFERENCE;
    let callCount = 0;
    try {
      const turn = await runInferenceTurn(
        [{ role: 'user', content: 'Say hello' }],
        {
          agentName: 'Queen',
          autoPull: false,
          bypassCache: true,
          firstTokenTimeoutMs: 120,
          streamIdleTimeoutMs: 120,
          timeoutMs: 5000,
          configOverride: {
            provider: 'ollama',
            ollamaHost: 'http://127.0.0.1:11434',
            ollamaModel: 'qwen2.5:7b',
            tierRoutingEnabled: false,
          },
          fetchImpl: async (_url: any, init: any) => {
            callCount++;
            if (callCount === 1) {
              // Simulate an open connection whose body stream never emits chunks until aborted
              const stalledStream = new ReadableStream<Uint8Array>({
                start(controller) {
                  init?.signal?.addEventListener('abort', () => {
                    try {
                      controller.error(new Error('aborted by watchdog'));
                    } catch {}
                  });
                },
              });
              return new Response(stalledStream, { status: 200 });
            }
            return new Response(
              JSON.stringify({
                message: { role: 'assistant', content: 'Recovered quickly' },
                done: true,
                prompt_eval_count: 5,
                eval_count: 3,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          },
        }
      );

      assert.strictEqual(callCount, 2);
      assert.strictEqual(turn.content, 'Recovered quickly');
    } finally {
      if (oldMock !== undefined) process.env.MOCK_INFERENCE = oldMock;
    }
  });

  // Verifies tier-specific models remain active even when fallback ollamaModel is supplied
  it('#2: keeps tier routing active when configOverride supplies tier models alongside fallback ollamaModel', async () => {
    const oldMock = process.env.MOCK_INFERENCE;
    delete process.env.MOCK_INFERENCE;
    let requestedModel = '';
    try {
      await runInferenceTurn(
        [{ role: 'user', content: 'Route Coder to 30B' }],
        {
          agentName: 'Coder',
          mode: 'EXECUTION',
          autoPull: false,
          bypassCache: true,
          configOverride: {
            provider: 'ollama',
            ollamaHost: 'http://127.0.0.1:11434',
            ollamaModel: 'llama3:8b-instruct',
            ollamaModel7b: 'qwen2.5:7b',
            ollamaModel14b: 'qwen2.5-coder:14b',
            ollamaModel30b: 'qwen3-coder:30b',
            installedModels: ['qwen2.5:7b', 'qwen2.5-coder:14b', 'qwen3-coder:30b'],
          },
          fetchImpl: async (input: any, init: any) => {
            const url = String(input);
            if (url.endsWith('/api/ps')) {
              return new Response(JSON.stringify({ models: [] }), { status: 200 });
            }
            if (url.endsWith('/api/chat')) {
              const body = JSON.parse(String(init.body));
              requestedModel = body.model;
              return new Response(
                JSON.stringify({
                  message: { role: 'assistant', content: 'export const x = 1;' },
                  done: true,
                  prompt_eval_count: 10,
                  eval_count: 5,
                }),
                { status: 200 }
              );
            }
            return new Response(JSON.stringify({ models: [] }), { status: 200 });
          },
        }
      );
      assert.strictEqual(requestedModel, 'qwen3-coder:30b');
    } finally {
      if (oldMock !== undefined) process.env.MOCK_INFERENCE = oldMock;
    }
  });

  // Verifies Prisma projects are only considered installed once .prisma/client is generated
  it('#3: areDependenciesInstalled requires generated .prisma/client when Prisma is declared', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autocoder-prisma-check-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'prisma'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'prisma', 'schema.prisma'), 'datasource db { provider = "sqlite" }');
      fs.mkdirSync(path.join(tmpDir, 'node_modules', '@prisma', 'client'), { recursive: true });

      const pkg = { dependencies: { '@prisma/client': '^7.0.0' } };
      assert.strictEqual(areDependenciesInstalled(tmpDir, pkg), false);

      fs.mkdirSync(path.join(tmpDir, 'node_modules', '.prisma', 'client'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'node_modules', '.prisma', 'client', 'index.js'), 'module.exports = {};');
      assert.strictEqual(areDependenciesInstalled(tmpDir, pkg), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Verifies stopPreviewProcess sends SIGTERM and removes the entry from previewProcesses
  it('#4: stopPreviewProcess terminates and untracks registered preview child handles', () => {
    let killSignal: string | null = null;
    const fakeProc: any = {
      killed: false,
      kill: (sig: string) => {
        killSignal = sig;
        fakeProc.killed = true;
      },
    };
    previewProcesses.set('conv-preview-test', { proc: fakeProc, port: 31234 });
    stopPreviewProcess('conv-preview-test');
    assert.strictEqual(killSignal, 'SIGTERM');
    assert.strictEqual(previewProcesses.has('conv-preview-test'), false);
  });

  // Verifies Prisma's SQLite connection operates in WAL journal mode cleanly
  it('#7: SQLite WAL mode pragma is enabled cleanly without multi-statement errors', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>('PRAGMA journal_mode');
    assert.ok(Array.isArray(rows) && rows.length > 0);
    assert.strictEqual(String(rows[0].journal_mode).toLowerCase(), 'wal');
  });
});
