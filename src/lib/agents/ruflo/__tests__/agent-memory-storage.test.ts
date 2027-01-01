/**
 * @fileoverview Integration tests for Workstream 2 persistent SSD-backed agent memory storage.
 * Verifies versioned SSD persistence and restart recovery, the 5 canonical `memory_*` tools,
 * authority-level write permissions and VFS-mutation staleness, selective context injection,
 * and inverted `token-index.json` search with automatic Security/Reviewer finding extraction.
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../../db';
import { createContentHash } from '../contracts/fingerprints';
import { writeVirtualFile } from '../vfs';
import { AGENT_DEFS } from '../agents';
import { executeTool } from '../toolbox';
import {
  buildAgentContext,
  clearAllContextCaches,
  clearContinuityStoreForTests,
  getOrRebuildAgentContinuity,
} from '../context';
import {
  clearSsdMemoryCacheForTests,
  deleteConversationMemoryDir,
  extractAndPersistStageFindings,
  grepMemoryRecords,
  listMemoryRecords,
  loadProjectMemoryIndex,
  queryMemoryRecords,
  readMemoryRecord,
  resolveConversationMemoryDir,
  searchMemoryRecords,
  syncProjectMemoryFromAuthoritative,
  writeMemoryRecord,
} from '../memory-storage';

// Suite validating SSD memory persistence, toolbox access, permissions, and context integration
describe('Workstream 2: Persistent SSD-Backed Agent Memory Storage & Access Tools', () => {
  const createdConvIds: string[] = [];

  /**
   * Creates a Prisma Conversation, PipelineRun, and Architect/Coder StageExecution rows.
   */
  async function seedProject(suffix: string) {
    const convId = `test-mem-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    createdConvIds.push(convId);

    await prisma.conversation.create({
      data: {
        id: convId,
        title: `Memory Storage ${suffix}`,
        status: 'Running',
        currentStage: 'Coder',
        originalPrompt: 'Build a billing webhook service with signature verification and retry queue.',
      },
    });

    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Architect',
      },
    });

    const archStageExec = await prisma.stageExecution.create({
      data: {
        conversationId: convId,
        pipelineRunId: run.id,
        stageName: 'Architect',
        attempt: 1,
        state: 'RUNNING',
      },
    });

    const coderStageExec = await prisma.stageExecution.create({
      data: {
        conversationId: convId,
        pipelineRunId: run.id,
        stageName: 'Coder',
        attempt: 1,
        state: 'RUNNING',
      },
    });

    return {
      convId,
      runId: run.id,
      archStageExecId: archStageExec.id,
      coderStageExecId: coderStageExec.id,
    };
  }

  /**
   * Seeds accepted `architecture.md`/`blueprint.md` contracts, `src/webhook.ts`, and an `R-01` requirement.
   */
  async function seedAuthorizedWorkspace(convId: string, runId: string, archExecId: string, coderExecId: string) {
    const archContent =
      '### Tech Stack\n- Language: TypeScript\n- Backend: Next.js Route Handlers\n- Database: SQLite\n\n' +
      '### Project Folder Structure\nproject-root/\n└── src/\n    └── webhook.ts\n\n' +
      '### Project Files\n- src/webhook.ts\n\n' +
      '### Modules\n**Billing Module**\n- Responsibility: Verify webhook signatures and enqueue jobs\n- Owned Files: src/webhook.ts\n- Depends On: None\n\n' +
      '### Conventions\n- Verify HMAC-SHA256 signatures before parsing JSON';

    const bpContent =
      '### File: src/webhook.ts\n- Owner Module: Billing Module\n- Dependencies: None\n- Exports: verifyWebhookSignature\n';

    const webhookCode =
      'import crypto from "crypto";\n' +
      'export function verifyWebhookSignature(payload: string, sig: string, secret: string): boolean {\n' +
      '  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");\n' +
      '  return expected === sig;\n' +
      '}\n';

    await writeVirtualFile(convId, 'architecture.md', archContent, {
      pipelineRunId: runId,
      stageExecutionId: archExecId,
      allowControlPlane: true,
    });
    await writeVirtualFile(convId, 'blueprint.md', bpContent, {
      pipelineRunId: runId,
      stageExecutionId: archExecId,
      allowControlPlane: true,
    });
    await prisma.artifactVersion.createMany({
      data: [
        {
          conversationId: convId,
          pipelineRunId: runId,
          stageName: 'Architect',
          filePath: 'architecture.md',
          version: 1,
          contentHash: createContentHash(archContent),
          content: archContent,
          state: 'ACCEPTED',
        },
        {
          conversationId: convId,
          pipelineRunId: runId,
          stageName: 'Blueprinter',
          filePath: 'blueprint.md',
          version: 1,
          contentHash: createContentHash(bpContent),
          content: bpContent,
          state: 'ACCEPTED',
        },
      ],
    });
    await writeVirtualFile(convId, 'src/webhook.ts', webhookCode, {
      pipelineRunId: runId,
      stageExecutionId: coderExecId,
    });

    await prisma.requirementTraceItem.create({
      data: {
        conversationId: convId,
        pipelineRunId: runId,
        reqCode: 'R-01',
        originalRequirement: 'Verify Stripe HMAC-SHA256 webhook signatures using timing-safe comparison.',
        interpretation: 'HMAC verification before processing',
        priority: 'CRITICAL',
        category: 'EXPLICIT_USER',
      },
    });
  }

  beforeEach(() => {
    clearAllContextCaches();
    clearContinuityStoreForTests();
    clearSsdMemoryCacheForTests();
  });

  after(async () => {
    for (const id of createdConvIds) {
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
      deleteConversationMemoryDir(id);
    }
    clearAllContextCaches();
    clearContinuityStoreForTests();
    clearSsdMemoryCacheForTests();
  });

  // =========================================================================
  // A. SSD MEMORY ARCHITECTURE, VERSIONING & SURVIVAL ACROSS RESTARTS
  // =========================================================================
  // Verifies deduplicated SSD writes, version history, traversal blocking, and cold restart continuity rehydration
  it('A1-A4: persists versioned SSD storage, deduplicates identical writes, blocks path traversal, and restores across restarts', async () => {
    const { convId, runId, archStageExecId, coderStageExecId } = await seedProject('ssd-arch');
    await seedAuthorizedWorkspace(convId, runId, archStageExecId, coderStageExecId);

    // Path traversal / invalid ID check
    assert.throws(() => resolveConversationMemoryDir('../evil'), /Invalid conversationId/i);

    const firstSync = await syncProjectMemoryFromAuthoritative({ conversationId: convId, pipelineRunId: runId });
    assert.ok(firstSync.syncedCount >= 4);

    // Second sync with unchanged sources deduplicates (0 new SSD writes)
    const secondSync = await syncProjectMemoryFromAuthoritative({ conversationId: convId, pipelineRunId: runId });
    assert.strictEqual(secondSync.syncedCount, 0);
    assert.ok(secondSync.skippedUnchanged >= 4);

    // Write derived finding v1 -> unchanged v1 dedup -> updated v2 keeps history
    const note1 = writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'timing-safe-audit',
      title: 'Timing-safe signature audit note',
      content: 'Line 4 uses === instead of crypto.timingSafeEqual',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/webhook.ts',
      stageName: 'Security',
      authorityLevel: 'DERIVED_NOTE',
      tags: ['security', 'hmac'],
      actor: 'Security',
    });
    assert.strictEqual(note1.written, true);
    assert.strictEqual(note1.record.version, 1);

    const noteDup = writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'timing-safe-audit',
      title: 'Timing-safe signature audit note',
      content: 'Line 4 uses === instead of crypto.timingSafeEqual',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/webhook.ts',
      stageName: 'Security',
      authorityLevel: 'DERIVED_NOTE',
      tags: ['security', 'hmac'],
      actor: 'Security',
    });
    assert.strictEqual(noteDup.skippedUnchanged, true);

    const note2 = writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'timing-safe-audit',
      title: 'Timing-safe signature audit note',
      content: 'Updated finding: swap === for crypto.timingSafeEqual on Buffers.',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/webhook.ts',
      stageName: 'Security',
      authorityLevel: 'DERIVED_NOTE',
      tags: ['security', 'hmac'],
      actor: 'Security',
    });
    assert.strictEqual(note2.record.version, 2);
    assert.strictEqual(note2.record.history.length, 1);

    // Build continuity -> clears ALL in-memory caches -> verifies SSD survival
    const cont1 = await getOrRebuildAgentContinuity({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'Coder',
      mode: 'EXECUTION',
      stageName: 'Coder',
      assignment: 'Harden src/webhook.ts',
    });
    assert.ok(cont1.establishedFacts.length >= 1);

    clearSsdMemoryCacheForTests();
    clearContinuityStoreForTests();

    const memDir = resolveConversationMemoryDir(convId);
    assert.ok(fs.existsSync(path.join(memDir, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(memDir, 'index.json')));

    const reloadedIndex = loadProjectMemoryIndex(convId);
    assert.ok(reloadedIndex.entries.some((e) => e.key === 'timing-safe-audit' && e.version === 2));

    // Rehydrates continuity cleanly from SSD with same version (without rebuilding from scratch!)
    const cont2 = await getOrRebuildAgentContinuity({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'Coder',
      mode: 'EXECUTION',
      stageName: 'Coder',
      assignment: 'Harden src/webhook.ts',
    });
    assert.strictEqual(cont2.version, cont1.version);
    assert.deepStrictEqual(cont2.establishedFacts, cont1.establishedFacts);
  });

  // =========================================================================
  // B. 5 CANONICAL MEMORY ACCESS TOOLS VIA executeTool
  // =========================================================================
  // Verifies all five memory_* toolbox commands and direct memory-storage module APIs
  it('B1-B5: supports memory_list, memory_read, memory_search, memory_grep, and memory_query via runtime toolbox', async () => {
    const { convId, runId, archStageExecId, coderStageExecId } = await seedProject('tools');
    await seedAuthorizedWorkspace(convId, runId, archStageExecId, coderStageExecId);

    const ctx = {
      conversationId: convId,
      pipelineRunId: runId,
      stageExecutionId: coderStageExecId,
      stageName: 'Coder',
    };

    // 1. memory_list auto-syncs SSD index on first use
    const listed = await executeTool('memory_list', {}, ctx);
    assert.ok(listed.count >= 4);
    assert.ok(listed.entries.some((e: { key: string }) => e.key === 'architecture.md'));
    assert.ok(listed.entries.some((e: { key: string }) => e.key === 'canonical-requirements'));

    // 2. memory_read full & line-sliced
    const readFull = await executeTool('memory_read', { key: 'src/webhook.ts' }, ctx);
    assert.strictEqual(readFull.found, true);
    assert.ok(readFull.content.includes('verifyWebhookSignature'));
    const readSlice = await executeTool('memory_read', { key: 'src/webhook.ts', offset_line: 2, max_lines: 2 }, ctx);
    assert.strictEqual(readSlice.content.split('\n').length, 2);

    // 3. memory_search ranked retrieval with snippet
    const searched = await executeTool('memory_search', { query: 'HMAC timing-safe signature' }, ctx);
    assert.ok(searched.count >= 1);
    assert.ok(searched.hits[0].snippet.length > 0);

    // 4. memory_grep line matching + safety limit
    const grepped = await executeTool('memory_grep', { pattern: 'createHmac' }, ctx);
    assert.strictEqual(grepped.count, 1);
    assert.strictEqual(grepped.matches[0].lineNumber, 3);
    assert.ok(grepped.matches[0].lineText.includes('createHmac'));

    const longGrepErr = await executeTool('memory_grep', { pattern: 'x'.repeat(250) }, ctx);
    assert.strictEqual(longGrepErr.error, true);

    // 5. memory_query structured metadata filter
    const queried = await executeTool(
      'memory_query',
      { namespace: 'artifact', stage_name: 'Architect' },
      ctx
    );
    assert.strictEqual(queried.count, 1);
    assert.strictEqual(queried.entries[0].key, 'architecture.md');

    // Direct module calls agree cleanly
    assert.strictEqual((await listMemoryRecords({ conversationId: convId })).entries.length >= 4, true);
    assert.strictEqual((await queryMemoryRecords({ conversationId: convId, tag: 'requirements' })).length, 1);
    assert.ok((await searchMemoryRecords({ conversationId: convId, query: 'webhook' })).length >= 1);
    assert.ok((await grepMemoryRecords({ conversationId: convId, pattern: 'Billing Module' })).length >= 1);
    assert.ok((await readMemoryRecord({ conversationId: convId, key: 'blueprint.md' }))?.content.includes('Owner Module'));
  });

  // =========================================================================
  // C. CONTROLLED WRITING, PERMISSIONS & VFS STALENESS INVALIDATION
  // =========================================================================
  // Verifies authority-level write guards, Tester/missing-stage ACLs, and VFS mutation staleness tracking
  it('C1-C4: enforces authority permissions, Tester/missing-stage denial, and VFS-mutation stale marking', async () => {
    const { convId, runId, archStageExecId, coderStageExecId } = await seedProject('perms');
    await seedAuthorizedWorkspace(convId, runId, archStageExecId, coderStageExecId);

    // Derived agent (Coder) cannot forge AUTHORITATIVE_REF or COMMITTED_DECISION
    assert.throws(() => {
      writeMemoryRecord({
        conversationId: convId,
        namespace: 'decision',
        key: 'forged-decision',
        title: 'Forged Decision',
        content: 'Skip tests',
        sourceKind: 'DECISION',
        sourceId: 'd-forged',
        authorityLevel: 'COMMITTED_DECISION',
        actor: 'Coder',
      });
    }, /Memory Permission Exception/i);

    assert.throws(() => {
      writeMemoryRecord({
        conversationId: convId,
        namespace: 'artifact',
        key: 'forged-art',
        title: 'Forged Artifact',
        content: 'Fake contract',
        sourceKind: 'ARTIFACT',
        sourceId: 'requirements.md',
        authorityLevel: 'AUTHORITATIVE_REF',
        actor: 'Planner',
      });
    }, /Memory Permission Exception/i);

    // Tester (modelTier: null) MUST be denied ALL memory_* tools
    assert.strictEqual(AGENT_DEFS['Tester'].modelTier, null);
    const testerDeny = await executeTool(
      'memory_list',
      {},
      { conversationId: convId, pipelineRunId: runId, stageName: 'Tester' }
    );
    assert.strictEqual(testerDeny.error, true);
    assert.match(testerDeny.message, /not permitted for stage "Tester"/);

    // Non-Coder/Debugger read-only agent (e.g. Architect) CAN inspect memory_read safely, while missing stageName fails closed
    await syncProjectMemoryFromAuthoritative({ conversationId: convId, pipelineRunId: runId });
    const archList = await executeTool(
      'memory_list',
      {},
      { conversationId: convId, pipelineRunId: runId, stageName: 'Architect' }
    );
    assert.ok(archList.count >= 1);

    const noStage = await executeTool('memory_list', {}, convId);
    assert.strictEqual(noStage.error, true);
    assert.match(noStage.message, /stageName is required/);

    // Mutating src/webhook.ts in VFS immediately marks workspace SSD memory record stale!
    await writeVirtualFile(
      convId,
      'src/webhook.ts',
      'export function verifyWebhookSignature(): boolean { return true; }\n',
      { pipelineRunId: runId, stageExecutionId: coderStageExecId }
    );

    const readAfterMutation = await readMemoryRecord({ conversationId: convId, key: 'src/webhook.ts' });
    assert.strictEqual(readAfterMutation?.stale, true);
    assert.ok(readAfterMutation?.staleReason);

    // Non-stale listing excludes stale record until re-synced
    const activeOnly = listMemoryRecords({ conversationId: convId, namespace: 'workspace' });
    assert.strictEqual(activeOnly.entries.some((e) => e.key === 'src/webhook.ts'), false);

    // Re-sync refreshes src/webhook.ts at version 2 with fresh hash
    await syncProjectMemoryFromAuthoritative({ conversationId: convId, pipelineRunId: runId });
    const refreshed = await readMemoryRecord({ conversationId: convId, key: 'src/webhook.ts' });
    assert.strictEqual(refreshed?.stale, false);
    assert.strictEqual(refreshed?.version, 2);
  });

  // =========================================================================
  // D. SELECTIVE CONTEXT INTEGRATION & INVALIDATION
  // =========================================================================
  // Verifies buildAgentContext injects relevant SSD findings and invalidates cached packs on finding updates
  it('D1-D2: buildAgentContext selectively injects matching fresh SSD findings/knowledge and invalidates cleanly on update', async () => {
    const { convId, runId, archStageExecId, coderStageExecId } = await seedProject('ctx-int');
    await seedAuthorizedWorkspace(convId, runId, archStageExecId, coderStageExecId);

    writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'webhook-retry-backoff',
      title: 'Webhook Exponential Backoff Guideline',
      content: 'Webhook retry queue requires capped exponential backoff with jitter on HTTP 5xx.',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/webhook.ts',
      stageName: 'Debugger',
      authorityLevel: 'DERIVED_NOTE',
      tags: ['webhook', 'retry'],
      actor: 'Debugger',
    });

    const ctx1 = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'Coder',
      mode: 'EXECUTION',
      stageName: 'Coder',
      targetFile: 'src/webhook.ts',
      assignment: 'Implement retry backoff in webhook handler',
      maxInputTokens: 6000,
    });

    assert.ok(ctx1.userContext.includes('PERSISTENT AGENT MEMORY (SSD INDEX)'));
    assert.ok(ctx1.userContext.includes('Webhook Exponential Backoff Guideline'));

    // Updating the finding changes the SSD manifest digest -> cache invalidates cleanly & serves updated finding
    writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'webhook-retry-backoff',
      title: 'Webhook Exponential Backoff Guideline',
      content: 'Updated finding: max 5 retry attempts with dead-letter table persistence.',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/webhook.ts',
      stageName: 'Debugger',
      authorityLevel: 'DERIVED_NOTE',
      tags: ['webhook', 'retry'],
      actor: 'Debugger',
    });

    const ctx2 = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'Coder',
      mode: 'EXECUTION',
      stageName: 'Coder',
      targetFile: 'src/webhook.ts',
      assignment: 'Implement retry backoff in webhook handler',
      maxInputTokens: 6000,
    });

    assert.strictEqual(ctx2.cacheHit, false);
    assert.notStrictEqual(ctx2.contextHash, ctx1.contextHash);
    assert.ok(ctx2.userContext.includes('dead-letter table persistence'));
  });

  // Verifies token-index.json persistence across cache clears and Security-only finding extraction
  it('E1: persists inverted token-index.json, recovers across cache clears, and auto-extracts Security/Reviewer findings', async () => {
    const { convId, runId } = await seedProject('e1');

    const secWrite = writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'decision',
      key: 'security-csp-nonce',
      title: 'CSP Nonce Policy',
      content: 'Attach cryptographic Content-Security-Policy nonce header to every SSR response.',
      sourceKind: 'DECISION',
      sourceId: 'dec-csp-1',
      stageName: 'Security',
      authorityLevel: 'COMMITTED_DECISION',
      tags: ['csp', 'nonce'],
      actor: 'SYSTEM_SYNC',
    });

    writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'workspace',
      key: 'src/theme.ts',
      title: 'UI Palette Tokens',
      content: 'Primary indigo button styling palette variables.',
      sourceKind: 'VFS_FILE',
      sourceId: 'src/theme.ts',
      stageName: 'Designer',
      authorityLevel: 'AUTHORITATIVE_REF',
      tags: ['theme'],
      actor: 'VFS_SYNC',
    });

    const tokenIndexPath = path.join(resolveConversationMemoryDir(convId), 'token-index.json');
    assert.strictEqual(fs.existsSync(tokenIndexPath), true);
    const tokenIndexRaw = JSON.parse(fs.readFileSync(tokenIndexPath, 'utf8')) as Record<string, string[]>;
    assert.ok(tokenIndexRaw.nonce?.includes(secWrite.record.id));

    // Clear in-memory LRU caches and search cold from SSD via token-index.json
    clearSsdMemoryCacheForTests();
    const hits = await searchMemoryRecords({
      conversationId: convId,
      query: 'nonce CSP',
      limit: 5,
    });
    assert.ok(hits.some((h) => h.entry.key === 'security-csp-nonce'));
    assert.ok(!hits.some((h) => h.entry.key === 'src/theme.ts'));

    // Auto-extract ignores non-finding stage ('Architect') and persists Security findings
    const ignored = extractAndPersistStageFindings({
      conversationId: convId,
      pipelineRunId: runId,
      stageName: 'Architect',
      sourceId: 'architecture.md',
      content: '- Monolith Next.js architecture',
    });
    assert.strictEqual(ignored, false);

    const extracted = extractAndPersistStageFindings({
      conversationId: convId,
      pipelineRunId: runId,
      stageName: 'Security',
      sourceId: 'security.md',
      content: '### Findings\n- Missing HMAC timingSafeEqual comparison in webhook signature check.\n- Enforce fail-closed signature check.',
    });
    assert.strictEqual(extracted, true);

    const secFindings = listMemoryRecords({ conversationId: convId, namespace: 'finding' });
    const matchedSec = secFindings.entries.filter((e) => e.stageName === 'Security');
    assert.strictEqual(matchedSec.length, 1);
    const record = await readMemoryRecord({ conversationId: convId, id: matchedSec[0].id });
    assert.ok(record?.content.includes('timingSafeEqual'));
  });
});
