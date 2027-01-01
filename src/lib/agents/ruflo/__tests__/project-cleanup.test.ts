/**
 * @fileoverview Integration tests for immediate project cleanup, cache purging, and orphan reconciliation.
 * Verifies `purgeConversationArtifactsAndCaches`, `ensureProjectsDeletionWatcher`, and
 * `reconcileOrphanedProjectsAndCaches` across Prisma DB rows, SSD caches, RAM caches, and disk folders.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../../../db';
import {
  ensureProjectsDeletionWatcher,
  purgeConversationArtifactsAndCaches,
  reconcileOrphanedProjectsAndCaches,
  registerKnownProjectDir,
  stopProjectsDeletionWatcher,
} from '../project-cleanup';
import { putSsdCacheEntry, getSsdCacheEntry } from '../cache/ssd-cache-manager';
import {
  clearL1ContextCacheOnlyForTests,
  getContextCacheMetrics,
  setCachedContextPack,
} from '../context/context-cache';

// Suite verifying cascading deletion across DB, SSD memory/cache, L1 RAM cache, and disk
describe('Immediate Cache & DB Purge on Code Deletion', () => {
  const tempDirs: string[] = [];
  const createdConvIds: string[] = [];

  afterEach(async () => {
    stopProjectsDeletionWatcher();
    clearL1ContextCacheOnlyForTests();
    for (const id of createdConvIds.splice(0)) {
      await purgeConversationArtifactsAndCaches(id, { abortActivePipeline: false }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Verifies explicit purge removes Conversation, VirtualFile, RequirementTraceItem, SSD cache, L1 pack, and disk dirs
  it('1. purgeConversationArtifactsAndCaches removes non-FK DB rows, SSD memory/cache, RAM caches, and projects/<id>', async () => {
    const convId = `cleanup-purge-${Date.now()}`;
    createdConvIds.push(convId);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autocoder-purge-'));
    tempDirs.push(tmpRoot);
    const projectsRoot = path.join(tmpRoot, 'projects');
    const memoryRoot = path.join(tmpRoot, 'agent-memory');
    fs.mkdirSync(path.join(projectsRoot, convId), { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, convId), { recursive: true });
    fs.writeFileSync(path.join(projectsRoot, convId, 'index.js'), 'console.log(1);', 'utf8');
    fs.writeFileSync(path.join(memoryRoot, convId, 'manifest.json'), '{}', 'utf8');

    await prisma.conversation.create({
      data: { id: convId, title: 'Cleanup Test', status: 'Completed', currentStage: 'Reviewer' },
    });
    await prisma.virtualFile.create({
      data: { conversationId: convId, filePath: 'index.js', content: 'console.log(1);' },
    });
    await prisma.requirementTraceItem.create({
      data: {
        conversationId: convId,
        reqCode: 'FR-001',
        originalRequirement: 'Test Req',
        interpretation: 'Test Req interpretation',
      },
    });

    putSsdCacheEntry({
      bucket: 'context-packs',
      key: `pack:${convId}:Coder`,
      conversationId: convId,
      value: { compiled: 'cached-pack' },
      memoryRootDir: memoryRoot,
      maxBytesOverride: 10 * 1024 * 1024,
    });
    const now = Date.now();
    setCachedContextPack({
      key: `ctx-layer-${convId}`,
      conversationId: convId,
      pipelineRunId: 'run-1',
      mode: 'EXECUTION',
      scopeHash: 'abc',
      systemContext: 'sys',
      userContext: 'cached ram pack',
      sourceRefs: [],
      contextHash: 'hash',
      estimatedInputTokens: 10,
      dependsOnPaths: new Set(['index.js']),
      systemPromptVersion: 'p1',
      maxInputTokens: 4096,
      toolResultVersion: 'tr1',
      createdAt: now,
      lastAccessedAt: now,
      ttlMs: 60_000,
    });

    const result = await purgeConversationArtifactsAndCaches(convId, {
      deleteDbRecord: true,
      deleteDiskProjectDir: true,
      abortActivePipeline: false,
      projectsRootDir: projectsRoot,
      memoryRootDir: memoryRoot,
    });

    assert.strictEqual(result.deletedProjectDir, true);
    assert.strictEqual(result.deletedMemoryDir, true);
    assert.ok(result.deletedDbRows >= 3);
    assert.strictEqual(fs.existsSync(path.join(projectsRoot, convId)), false);
    assert.strictEqual(fs.existsSync(path.join(memoryRoot, convId)), false);
    assert.strictEqual(
      getSsdCacheEntry({ bucket: 'context-packs', key: `pack:${convId}:Coder`, memoryRootDir: memoryRoot }),
      null
    );
    assert.strictEqual(await prisma.conversation.findUnique({ where: { id: convId } }), null);
    assert.strictEqual(await prisma.virtualFile.count({ where: { conversationId: convId } }), 0);
    assert.strictEqual(await prisma.requirementTraceItem.count({ where: { conversationId: convId } }), 0);
    assert.strictEqual(getContextCacheMetrics().packCacheSize, 0);
  });

  // Verifies filesystem watcher detects manual projects/<id> deletion and triggers full purge
  it('2. ensureProjectsDeletionWatcher immediately clears DB, SSD memory/cache, and RAM caches when code dir is deleted', async () => {
    const convId = `cleanup-watch-${Date.now()}`;
    createdConvIds.push(convId);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autocoder-watch-'));
    tempDirs.push(tmpRoot);
    const projectsRoot = path.join(tmpRoot, 'projects');
    const memoryRoot = path.join(tmpRoot, 'agent-memory');
    const projDir = path.join(projectsRoot, convId);
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, convId), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'app.ts'), 'export const x = 1;', 'utf8');
    fs.writeFileSync(path.join(memoryRoot, convId, 'index.json'), '[]', 'utf8');

    await prisma.conversation.create({
      data: { id: convId, title: 'Watch Test', status: 'Completed', currentStage: 'Reviewer' },
    });
    await prisma.virtualFile.create({
      data: { conversationId: convId, filePath: 'app.ts', content: 'export const x = 1;' },
    });
    putSsdCacheEntry({
      bucket: 'context-packs',
      key: `watch:${convId}`,
      conversationId: convId,
      value: { hello: 'world' },
      memoryRootDir: memoryRoot,
      maxBytesOverride: 10 * 1024 * 1024,
    });

    const watcher = ensureProjectsDeletionWatcher({
      projectsRootDir: projectsRoot,
      memoryRootDir: memoryRoot,
      forceEnable: true,
    });
    assert.ok(watcher, 'Projects deletion watcher should start cleanly');
    registerKnownProjectDir(convId, projectsRoot);

    // Delete the generated code directory directly from disk
    fs.rmSync(projDir, { recursive: true, force: true });

    // Wait briefly for fs.watch + 100ms debounce to purge caches and DB
    let cleaned = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const vfsRemaining = await prisma.virtualFile.count({ where: { conversationId: convId } });
      const memExists = fs.existsSync(path.join(memoryRoot, convId));
      const ssdHit = getSsdCacheEntry({ bucket: 'context-packs', key: `watch:${convId}`, memoryRootDir: memoryRoot });
      if (vfsRemaining === 0 && !memExists && ssdHit === null) {
        cleaned = true;
        break;
      }
    }

    assert.strictEqual(cleaned, true, 'Deleting projects/<id> must purge VFS DB rows, SSD memory, and SSD cache');
    assert.strictEqual(await prisma.conversation.findUnique({ where: { id: convId } }), null);
  });

  // Verifies orphan reconciliation sweeps leftover DB rows and directories lacking a Conversation record
  it('3. reconcileOrphanedProjectsAndCaches sweeps orphaned DB rows, agent-memory dirs, and projects dirs', async () => {
    const orphanId = `cleanup-orphan-${Date.now()}`;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autocoder-orphan-'));
    tempDirs.push(tmpRoot);
    const projectsRoot = path.join(tmpRoot, 'projects');
    const memoryRoot = path.join(tmpRoot, 'agent-memory');
    fs.mkdirSync(path.join(projectsRoot, orphanId), { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, orphanId), { recursive: true });

    await prisma.virtualFile.create({
      data: { conversationId: orphanId, filePath: 'stale.ts', content: 'export {};' },
    });

    const stats = await reconcileOrphanedProjectsAndCaches({
      projectsRootDir: projectsRoot,
      memoryRootDir: memoryRoot,
      purgeOrphanProjectDirs: true,
    });

    assert.ok(stats.orphanedDbRowsDeleted >= 1);
    assert.ok(stats.orphanedMemoryDirsDeleted >= 1);
    assert.ok(stats.orphanedProjectDirsDeleted >= 1);
    assert.strictEqual(fs.existsSync(path.join(projectsRoot, orphanId)), false);
    assert.strictEqual(fs.existsSync(path.join(memoryRoot, orphanId)), false);
    assert.strictEqual(await prisma.virtualFile.count({ where: { conversationId: orphanId } }), 0);
  });
});
