/**
 * @fileoverview Multi-phase test suite (Phases 1-13) for explicit 7B/14B/30B model routing,
 * memory-aware eviction, transactional incremental document patching (`<<<UPSERT_ITEM>>>`,
 * `SEARCH/REPLACE`), live streaming patch preview rendering, dead-process pipeline lease
 * reclamation, and section-scoped finding batching.
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { runInferenceTurn } from '../../inference';
import {
  computeHardwareInferenceEnvelope,
  evictOtherModelsIfLowRam,
  prewarmSharedModel,
  resetModelRuntimeForTests,
  resetPerformanceConfig,
  resolveAgentModelRoute,
  subscribeModelResidencyEvents,
  type ModelResidencyLifecycleEvent,
} from '../runtime';
import { extractLiveStreamingCode, sanitizeStageOutput } from '../code-sanitizer';
import { attemptDeterministicDocumentRepair } from '../contract-self-healer';
import {
  isValidBaselineDraft,
  shouldAttemptIncrementalBaselinePatch,
} from '../contract-executor';
import {
  acquirePipelineLease,
  isDeadProcessLeaseOwner,
  PROCESS_BOOT_ID,
} from '../pipeline-lease';
import {
  applyIncrementalDocumentPatch,
  createDocumentSnapshot,
  findMissedDirectiveTargets,
  formatIncrementalRevisionPacket,
  parsePatchResponse,
  planSectionScopedDirectives,
  renderLiveIncrementalPreview,
} from '../contracts/incremental-patcher';

// Suite validating routing tiers, incremental patcher safety, streaming previews, and lease reclamation
describe('Phases 1-3: Explicit 7B Routing, Grounded Multi-Finding Review & Incremental Patching', () => {
  const createdConvIds: string[] = [];

  /**
   * Seeds an active Conversation and RUNNING PipelineRun in Prisma for lease tests.
   */
  async function seedConv(suffix: string) {
    const cid = `grp-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Grounded Review ${suffix}`,
        originalPrompt: 'Build authenticated e-commerce backend with product catalog and orders',
        status: 'Active',
        currentStage: 'System',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'System',
        attempt: 1,
      },
    });
    return { cid, run };
  }

  beforeEach(() => {
    resetPerformanceConfig();
    resetModelRuntimeForTests();
  });

  after(async () => {
    for (const cid of createdConvIds) {
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  // Verifies canonical 7B/14B/30B tier routing, opt-out when disabled, and error on missing tier model
  it('Phase 1A: Enforces canonical execution model tiers without silent fallback when missing', () => {
    const installed = ['qwen2.5:7b', 'qwen2.5-coder:14b', 'qwen3-coder:30b'];
    const tierModels = { '7B': 'qwen2.5:7b', '14B': 'qwen2.5-coder:14b', '30B': 'qwen3-coder:30b' };

    const queenRoute = resolveAgentModelRoute({
      agentName: 'Queen',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: installed,
      tierModels,
      enableTierRouting: true,
    });
    assert.strictEqual(queenRoute.modelTag, 'qwen2.5:7b', 'Queen must route to 7B tier');

    const archRoute = resolveAgentModelRoute({
      agentName: 'Architect',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: installed,
      tierModels,
      enableTierRouting: true,
    });
    assert.strictEqual(archRoute.modelTag, 'qwen2.5-coder:14b', 'Architect must route to 14B tier');

    const coderRoute = resolveAgentModelRoute({
      agentName: 'Coder',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: installed,
      tierModels,
      enableTierRouting: true,
    });
    assert.strictEqual(coderRoute.modelTag, 'qwen3-coder:30b', 'Coder must route to 30B tier');

    const disabledTier = resolveAgentModelRoute({
      agentName: 'Architect',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: ['gemma3:12b'],
      tierModels,
      enableTierRouting: false,
    });
    assert.strictEqual(disabledTier.modelTag, 'gemma3:12b');
    assert.strictEqual(disabledTier.reason, 'tier routing disabled');

    assert.throws(() =>
      resolveAgentModelRoute({
        agentName: 'Security',
        provider: 'ollama',
        configuredModel: 'gemma3:12b',
        installedModels: ['gemma3:12b'],
        tierModels: { '7B': 'missing-7b:latest' },
        enableTierRouting: true,
      })
    );
  });

  // Verifies failed evictions populate failedEvictions and set coResidentSafe=false under memory pressure
  it('Phase 1B: Reports failed evictions and unsafe co-residency accurately under low memory', async () => {
    type EvictFetch = NonNullable<Parameters<typeof evictOtherModelsIfLowRam>[0]['fetchImpl']>;
    const mockFetch: EvictFetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/ps')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'gemma3:12b', size: 12_000 * 1024 * 1024 }],
          }),
        };
      }
      if (url.endsWith('/api/generate')) {
        return { ok: false, json: async () => ({ error: 'eviction refused' }) };
      }
      return { ok: false, json: async () => ({}) };
    };

    const res = await evictOtherModelsIfLowRam({
      host: 'http://127.0.0.1:11434',
      targetModel: 'qwen2.5-coder:14b',
      targetCtxTokens: 8192,
      safetyBufferMb: 200_000,
      maxRamBudgetMb: 20480,
      fetchImpl: mockFetch,
    });

    assert.deepStrictEqual(res.evictedModels, []);
    assert.deepStrictEqual(res.failedEvictions, ['gemma3:12b']);
    assert.strictEqual(res.coResidentSafe, false);
  });

  // Verifies UPSERT_ITEM preservation, stale hash rejection, safe rebase, and overlap/missing/deletion guards
  it('Phase 3: Transactional incremental patching preserves untouched sections and enforces stale hash, overlap, duplicate, and deletion guards', () => {
    const base = [
      '## Database Design',
      'model Product {',
      '  id String @id',
      '}',
      '',
      '## API Endpoints',
      '- GET /api/products — List products',
      '- POST /api/orders — Create order',
    ].join('\n');

    const snap = createDocumentSnapshot(base);
    const { packet, unlockedSectionTitles } = formatIncrementalRevisionPacket({
      snapshot: snap,
      directives: 'Add POST /api/auth/register to API Endpoints',
      artifactName: 'backend_spec.md',
    });
    assert.ok(packet.includes('[LOCKED sha:'), 'Database Design should be marked locked');
    assert.ok(unlockedSectionTitles.includes('API Endpoints'));

    // 1. Clean UPSERT_ITEM preserves Database Design byte-for-byte
    const patchRes = parsePatchResponse({
      rawResponse: [
        '<<<UPSERT_ITEM section="API Endpoints" key="POST /api/auth/register">>>',
        '- POST /api/auth/register — Register user',
        '<<<END_PATCH>>>',
      ].join('\n'),
      snapshot: snap,
    });
    const merged = applyIncrementalDocumentPatch({ baseContent: base, patch: patchRes });
    assert.strictEqual(merged.applied, true);
    assert.ok(merged.mergedContent.includes('model Product {\n  id String @id\n}'));
    assert.ok(merged.mergedContent.includes('POST /api/auth/register'));
    assert.ok(merged.mergedContent.includes('POST /api/orders'));

    // 2. Stale document hash rejected by default
    const staleAttempt = applyIncrementalDocumentPatch({
      baseContent: merged.mergedContent,
      patch: patchRes,
      allowRebaseIfUniqueAndUnchanged: false,
    });
    assert.strictEqual(staleAttempt.applied, false);
    assert.strictEqual(staleAttempt.conflicts[0].code, 'STALE_DOCUMENT_HASH');

    // 3. Safe rebase succeeds ONLY when target section ("Database Design") is unique and unchanged
    const dbPatch = parsePatchResponse({
      rawResponse: [
        '<<<UPSERT_ITEM section="Database Design" key="model User">>>',
        'model User {',
        '  id String @id',
        '}',
        '<<<END_PATCH>>>',
      ].join('\n'),
      snapshot: snap,
    });
    const rebased = applyIncrementalDocumentPatch({
      baseContent: merged.mergedContent,
      patch: dbPatch,
      allowRebaseIfUniqueAndUnchanged: true,
    });
    assert.strictEqual(rebased.applied, true);
    assert.strictEqual(rebased.rebased, true);
    assert.ok(rebased.mergedContent.includes('model User'));
    assert.ok(rebased.mergedContent.includes('POST /api/auth/register'));

    // 4. Overlapping edits rejected
    const overlap = applyIncrementalDocumentPatch({
      baseContent: base,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'STRUCTURED_BLOCKS',
        operations: [
          { op: 'REPLACE_SECTION', targetSection: 'API Endpoints', content: '## API Endpoints\n- GET /api/products' },
          { op: 'REPLACE_SECTION', targetSection: 'API Endpoints', content: '## API Endpoints\n- POST /api/orders' },
        ],
      },
    });
    assert.strictEqual(overlap.applied, false);
    assert.strictEqual(overlap.conflicts[0].code, 'OVERLAPPING_TARGET');

    // 5. Missing target & duplicate section rejected
    const missing = applyIncrementalDocumentPatch({
      baseContent: base,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'STRUCTURED_BLOCKS',
        operations: [{ op: 'REPLACE_SECTION', targetSection: 'Nonexistent Section', content: 'x' }],
      },
    });
    assert.strictEqual(missing.applied, false);
    assert.strictEqual(missing.conflicts[0].code, 'MISSING_TARGET');

    const dupSec = applyIncrementalDocumentPatch({
      baseContent: base,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'STRUCTURED_BLOCKS',
        operations: [{ op: 'ADD_SECTION', targetSection: 'API Endpoints', content: 'dup' }],
      },
    });
    assert.strictEqual(dupSec.applied, false);
    assert.strictEqual(dupSec.conflicts[0].code, 'DUPLICATE_ID');

    // 6. Unexpected deletion of existing route/model blocked
    const destructive = applyIncrementalDocumentPatch({
      baseContent: base,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'STRUCTURED_BLOCKS',
        operations: [
          {
            op: 'REPLACE_SECTION',
            targetSection: 'API Endpoints',
            expectedSectionHash: snap.sections[1].sectionHash,
            content: '## API Endpoints\n- POST /api/auth/register',
          },
        ],
      },
    });
    assert.strictEqual(destructive.applied, false);
    assert.strictEqual(destructive.conflicts[0].code, 'UNEXPECTED_DELETION');
    assert.strictEqual(destructive.mergedContent, snap.rawContent, 'Failed patch must retain exact base content');
  });

  // Verifies 14B num_ctx capping, patch tag preservation during sanitization, and swap-pressure eviction
  it('Phase 4: Caps compact patch num_ctx <= 8192 for 14B, preserves patch tags without header truncation, and evicts idle models under high swap', async () => {
    // 1. Compact incremental revision budget keeps 14B at <= 8192 context (preventing 12GB -c 16384 bloat)
    const compactEnv = computeHardwareInferenceEnvelope({
      modelName: 'qwen2.5-coder:14b',
      neededContextTokens: 3200 + 2048 + 512,
      hostAvailableRamMb: 7500,
    });
    assert.ok(compactEnv.numCtx <= 8192, `Expected numCtx <= 8192 for compact patch, got ${compactEnv.numCtx}`);

    // 2. Bypassing expectedFirstHeader keeps <<<UPSERT_ITEM>>> blocks completely intact
    const rawPatchOutput = [
      '<<<UPSERT_ITEM section="API Endpoints" key="POST /api/auth/register">>>',
      '- POST /api/auth/register — Register user',
      '<<<END_PATCH>>>',
      '### Database Design',
      'Unrelated trailing note',
    ].join('\n');
    const preserved = sanitizeStageOutput(rawPatchOutput, undefined);
    assert.ok(preserved.startsWith('<<<UPSERT_ITEM'), 'Patch tag must not be stripped when expectedFirstHeader is omitted');

    // 3. High host swap triggers eviction of idle models even when RAM budget nominally fits
    type EvictFetch = NonNullable<Parameters<typeof evictOtherModelsIfLowRam>[0]['fetchImpl']>;
    const mockFetch: EvictFetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/ps')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'qwen2.5:3b', size: 2_200 * 1024 * 1024 }],
          }),
        };
      }
      if (url.endsWith('/api/generate')) {
        return { ok: true, json: async () => ({ done: true }) };
      }
      return { ok: false, json: async () => ({}) };
    };
    const swapEvict = await evictOtherModelsIfLowRam({
      host: 'http://127.0.0.1:11434',
      targetModel: 'qwen2.5-coder:14b',
      safetyBufferMb: 0,
      maxRamBudgetMb: 20480,
      hostSwapUsedMb: 5500,
      swapPressureThresholdMb: 4096,
      fetchImpl: mockFetch,
    });
    assert.deepStrictEqual(swapEvict.evictedModels, ['qwen2.5:3b']);
  });

  // Verifies contradictory middleware repair and live inline preview rendering for partial/malformed patch streams
  it('Phase 5: Strips contradictory middleware line deterministically and renders live merged markdown preview', () => {
    const sampleBackendSpec = [
      '# Backend Specification',
      '### Database Design',
      '- User (`id`, `username`, `email`, `password` (String, Hashed via bcrypt), `createdAt`)',
      '- Card (`id`, `title`, `description`, `columnId`, `position`)',
      '',
      '### API Endpoints',
      '- `POST /api/auth/register` — Register a new user',
      '- `POST /api/cards` — Create a new card (`title`, `description`, `columnId`)',
      '- `PUT /api/cards/:id` — Update a card (`title`, `description`, `columnId`, `position`)',
      '',
      '### Middleware',
      '- **AuthMiddleware** (`src/middleware/auth.ts`) — Verifies JWT bearer token',
      'No middleware required for this project.',
      '',
      '### Seed Data',
      '- Admin user: `{ username: "admin", email: "admin@example.com", password: "hashed_admin_password" }`',
    ].join('\n');

    // 1. Deterministic System repair removes contradictory "No middleware required..." line
    const repaired = attemptDeterministicDocumentRepair({
      stageName: 'System',
      candidateContent: sampleBackendSpec,
      errors: [],
    });
    assert.strictEqual(repaired.repaired, true);
    assert.ok(!repaired.content.includes('No middleware required for this project.'));
    assert.ok(repaired.content.includes('**AuthMiddleware**'));

    // 2. Live streaming preview renders merged edits inside main markdown without raw <<< tags
    const partialStream = [
      '<<<UPSERT_ITEM section="API Endpoints" key="POST /api/auth/logout">>>',
      '- `POST /api/auth/logout` — Revoke refresh token',
    ].join('\n');
    const partialPreview = renderLiveIncrementalPreview({
      baseContent: sampleBackendSpec,
      rawStreamingText: partialStream,
    });
    assert.ok(!partialPreview.includes('<<<'), 'Live preview must not leak <<< tag markers');
    assert.ok(partialPreview.includes('POST /api/auth/logout'), 'Partial streamed item must render inline');
    assert.ok(partialPreview.includes('### Database Design'), 'Untouched sections must stay visible live');

    const completedStream = `${partialStream}\n<<<END_PATCH>>>`;
    const completedPreview = renderLiveIncrementalPreview({
      baseContent: sampleBackendSpec,
      rawStreamingText: completedStream,
    });
    assert.ok(!completedPreview.includes('<<<'), 'Completed preview must not contain patch tags');
    assert.ok(completedPreview.includes('Revoke refresh token'));
    assert.ok(completedPreview.includes('### Seed Data'));

    // Single `>` closing tag + mid-stream unclosed second block must both merge cleanly into main markdown
    const malformedBracketStream = [
      '<<<UPSERT_ITEM section="Database Design" key="User-password">',
      '- Fields:',
      '  - password: String — Bcrypt hashed password of the user',
      '<<<END_PATCH>>>',
      '',
      '<<<REPLACE_SECTION heading="Seed Data">>>',
      '## Seed Data',
      '- User: { id: "1", username: "admin", password: "hashed_password" }',
    ].join('\n');
    const malformedPreview = renderLiveIncrementalPreview({
      baseContent: sampleBackendSpec,
      rawStreamingText: malformedBracketStream,
    });
    assert.ok(!malformedPreview.includes('<<<'), 'Live preview must strip <<< tags even on single-> closing bracket');
    assert.ok(malformedPreview.includes('Bcrypt hashed password of the user'), 'Completed single-> block must render inline');
    assert.ok(malformedPreview.includes('hashed_password'), 'Partial Seed Data replacement must render inline');
    assert.ok(malformedPreview.includes('### API Endpoints'), 'Untouched API Endpoints section must stay intact');

    const parsedSingleGt = parsePatchResponse({
      rawResponse: `${malformedBracketStream}\n<<<END_PATCH>>>`,
      snapshot: createDocumentSnapshot(sampleBackendSpec),
      allowHeadingFallback: false,
    });
    assert.strictEqual(parsedSingleGt.operations.length, 2, 'parsePatchResponse must parse both single-> and >>> patch blocks');
  });

  // Verifies SEARCH/REPLACE matching, whitespace normalization, drop rejection, and live inline streaming
  it('Phase 6: Applies direct in-place SEARCH/REPLACE edits leaving untouched blocks intact, enforces guards, and streams live inline', () => {
    const baseMain = [
      '### Section One',
      'xxxx',
      'yyy',
      '',
      '### Database Design',
      '- id: UUID',
      '- password: String',
      'aaa',
      '',
      '### API Endpoints',
      '- POST /api/cards — Create card',
      '- GET /api/boards — List boards',
      'zzz',
    ].join('\n');
    const snap = createDocumentSnapshot(baseMain);

    const searchReplaceRaw = [
      '<<<<<<< SEARCH',
      '- password: String',
      'aaa',
      '=======',
      '- password: String (Hashed via bcrypt)',
      'aaa_updated',
      '>>>>>>> REPLACE',
      '',
      '<<<<<<< SEARCH',
      'zzz',
      '=======',
      '- POST /api/auth/logout — Logout user',
      'zzz_updated',
      '>>>>>>> REPLACE',
    ].join('\n');

    const parsed = parsePatchResponse({
      rawResponse: searchReplaceRaw,
      snapshot: snap,
      allowHeadingFallback: false,
    });
    assert.strictEqual(parsed.operations.length, 2);
    assert.strictEqual(parsed.operations[0].op, 'SEARCH_REPLACE');

    const applied = applyIncrementalDocumentPatch({
      baseContent: baseMain,
      patch: parsed,
    });
    assert.strictEqual(applied.applied, true);
    assert.ok(applied.mergedContent.includes('xxxx\nyyy'), 'Untouched xxxx/yyy lines must remain intact');
    assert.ok(applied.mergedContent.includes('- password: String (Hashed via bcrypt)\naaa_updated'));
    assert.ok(applied.mergedContent.includes('- POST /api/cards — Create card'));
    assert.ok(applied.mergedContent.includes('zzz_updated'));

    // Normalized indentation / whitespace line fallback
    const whitespaceParsed = parsePatchResponse({
      rawResponse: [
        '<<<<<<< SEARCH',
        '  - password: String',
        '  aaa',
        '=======',
        '- password: String — bcrypt',
        'aaa_ws',
        '>>>>>>> REPLACE',
      ].join('\n'),
      snapshot: snap,
      allowHeadingFallback: false,
    });
    const wsApplied = applyIncrementalDocumentPatch({ baseContent: baseMain, patch: whitespaceParsed });
    assert.strictEqual(wsApplied.applied, true);
    assert.ok(wsApplied.mergedContent.includes('aaa_ws'));

    // Fails closed if SEARCH target is missing or drops existing routes
    const missingSr = applyIncrementalDocumentPatch({
      baseContent: baseMain,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'STRUCTURED_BLOCKS',
        operations: [{ op: 'SEARCH_REPLACE', searchText: 'nonexistent_line_xyz', content: 'replacement' }],
      },
    });
    assert.strictEqual(missingSr.applied, false);
    assert.strictEqual(missingSr.conflicts[0].code, 'MISSING_TARGET');

    const dropRouteSr = parsePatchResponse({
      rawResponse: [
        '<<<<<<< SEARCH',
        '- POST /api/cards — Create card',
        '=======',
        '- removed',
        '>>>>>>> REPLACE',
      ].join('\n'),
      snapshot: snap,
      allowHeadingFallback: false,
    });
    const dropRejected = applyIncrementalDocumentPatch({
      baseContent: baseMain,
      patch: dropRouteSr,
      allowStructuralDrops: false,
    });
    assert.strictEqual(dropRejected.applied, false);
    assert.strictEqual(dropRejected.conflicts[0].code, 'UNEXPECTED_DELETION');

    // Live streaming preview renders partial SEARCH/REPLACE replacement inline without markers
    const streamingPartialSr = [
      '<<<<<<< SEARCH',
      '- password: String',
      'aaa',
      '=======',
      '- password: String (Hashed via bcrypt)',
      'aaa_live',
    ].join('\n');
    const livePreview = renderLiveIncrementalPreview({
      baseContent: baseMain,
      rawStreamingText: streamingPartialSr,
    });
    assert.ok(!livePreview.includes('<<<<<<<') && !livePreview.includes('======='), 'Must hide SEARCH/REPLACE markers');
    assert.ok(livePreview.includes('xxxx\nyyy'), 'Untouched top block must stay visible');
    assert.ok(livePreview.includes('aaa_live'), 'Partial replacement must appear live in place');
    assert.ok(livePreview.includes('zzz'), 'Untouched bottom lines must stay visible');
  });

  // Verifies residency lifecycle events (unloading/unloaded/loading/loaded) and incremental baseline patch gating
  it('Phase 7: Emits live model unloading, unloaded, loading, and loaded residency lifecycle events', async () => {
    const events: ModelResidencyLifecycleEvent[] = [];
    const unsubscribe = subscribeModelResidencyEvents((evt) => {
      events.push(evt);
    });
    try {
      type MockPrewarmFetch = NonNullable<Parameters<typeof prewarmSharedModel>[0]['fetchImpl']>;
      const mockFetch: MockPrewarmFetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/ps')) {
          return {
            ok: true,
            json: async () => ({
              models: [{ name: 'qwen2.5:7b', size: 4_800 * 1024 * 1024 }],
            }),
          };
        }
        if (url.endsWith('/api/generate')) {
          const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
          if (parsedBody.keep_alive === 0) {
            return { ok: true, json: async () => ({ done: true }) };
          }
          return { ok: true, json: async () => ({ done: true }) };
        }
        return { ok: false, json: async () => ({}) };
      };

      const ok = await prewarmSharedModel({
        host: 'http://127.0.0.1:11434',
        modelName: 'qwen3-coder:30b',
        installedModels: ['qwen2.5:7b', 'qwen3-coder:30b'],
        fetchImpl: mockFetch,
      });
      assert.strictEqual(ok, true);

      const phases = events.map((e) => `${e.phase}:${e.model}`);
      assert.ok(phases.includes('unloading:qwen2.5:7b'), `Expected unloading event, got ${JSON.stringify(phases)}`);
      assert.ok(phases.includes('unloaded:qwen2.5:7b'), `Expected unloaded event, got ${JSON.stringify(phases)}`);
      assert.ok(phases.includes('loading:qwen3-coder:30b'), `Expected loading event, got ${JSON.stringify(phases)}`);
      assert.ok(phases.includes('loaded:qwen3-coder:30b'), `Expected loaded event, got ${JSON.stringify(phases)}`);
    } finally {
      unsubscribe();
    }

    // Resume (stageAttempt > 1) and self-heal throw recovery (customUserContent) reuse incremental patch instead of full regeneration
    assert.strictEqual(
      shouldAttemptIncrementalBaselinePatch({
        stageName: 'System',
        artifactName: 'backend_spec.md',
        genAttempt: 1,
        stageAttempt: 1,
      }),
      false
    );
    assert.strictEqual(
      shouldAttemptIncrementalBaselinePatch({
        stageName: 'System',
        artifactName: 'backend_spec.md',
        genAttempt: 1,
        stageAttempt: 2,
      }),
      true
    );
    assert.strictEqual(
      shouldAttemptIncrementalBaselinePatch({
        stageName: 'System',
        artifactName: 'backend_spec.md',
        genAttempt: 1,
        stageAttempt: 1,
        customUserContent: '[SELF-HEALING CONTRACT RECOVERY — ROUND 1/2]',
      }),
      true
    );
    assert.strictEqual(isValidBaselineDraft('<!-- Stage: System (backend_spec.md) in progress... -->'), false);
    assert.strictEqual(isValidBaselineDraft('### Database Design\n\n**User**'), true);
  });

  // Verifies leases owned by dead process boot IDs are reclaimed immediately while active leases stay locked
  it('Phase 9: Reclaims dead-process leases immediately so restarts never stall active pipelines', async () => {
    const { cid } = await seedConv('dead-lease-reclaim');
    const futureExpiry = new Date(Date.now() + 600_000);

    await prisma.pipelineRun.update({
      where: { conversationId: cid },
      data: {
        state: 'RUNNING',
        leaseOwner: 'deadboot:prev-uuid-001',
        leaseExpiresAt: futureExpiry,
      },
    });
    assert.strictEqual(isDeadProcessLeaseOwner('deadboot:prev-uuid-001'), true);
    assert.strictEqual(isDeadProcessLeaseOwner(`${PROCESS_BOOT_ID}:same`), false);

    // Dead-process lease is reclaimed immediately even though leaseExpiresAt is still in the future
    const reclaimed = await acquirePipelineLease(cid);
    assert.strictEqual(reclaimed.acquired, true);
    assert.ok(reclaimed.ownerId.startsWith(`${PROCESS_BOOT_ID}:`));

    // An active same-process lease is preserved unless explicitly force-reclaimed
    const blocked = await acquirePipelineLease(cid);
    assert.strictEqual(blocked.acquired, false);

    const forceReclaimed = await acquirePipelineLease(cid, { forceReclaim: true });
    assert.strictEqual(forceReclaimed.acquired, true);
  });

  // Verifies markdown streaming preserves headings around internal fenced trees while code files extract clean fences
  it('Phase 10: Streams full markdown files including sections before and after internal fenced trees while unwrapping code fences', () => {
    const archStream = [
      '### Tech Stack',
      '- **Frontend**: Next.js',
      '- **Database**: SQLite',
      '',
      '### Project Folder Structure',
      '```',
      'project-root/',
      '├── src/',
      '│   └── app/page.tsx',
      '└── package.json',
      '```',
      '',
      '### Project Files',
      '- src/app/page.tsx',
      '- package.json',
      '',
      '### Modules',
      '**Frontend Application**',
      '- Owned Files: src/app/page.tsx',
    ].join('\n');

    const mdLive = extractLiveStreamingCode(archStream, 'architecture.md');
    assert.ok(mdLive.includes('### Tech Stack'), 'Markdown live stream must keep headings before fenced tree');
    assert.ok(mdLive.includes('project-root/'), 'Markdown live stream must keep fenced folder tree');
    assert.ok(mdLive.includes('### Project Files'), 'Markdown live stream must keep headings after fenced tree');
    assert.ok(mdLive.includes('### Modules'), 'Markdown live stream must keep all sections to EOF');

    const mdWrapped = extractLiveStreamingCode(`\`\`\`markdown\n${archStream}\n\`\`\``, 'architecture.md');
    assert.ok(mdWrapped.startsWith('### Tech Stack'), 'Outer ```markdown wrapper must be unwrapped without dropping inner sections');
    assert.ok(mdWrapped.includes('### Modules'));

    const mdAutoDetect = extractLiveStreamingCode(archStream);
    assert.ok(mdAutoDetect.includes('### Tech Stack') && mdAutoDetect.includes('### Modules'));

    const tsStream = [
      'Here is the complete source file:',
      '```tsx',
      'export default function HomePage() {',
      '  return <main>Storefront</main>;',
      '}',
      '```',
    ].join('\n');
    const tsLive = extractLiveStreamingCode(tsStream, 'src/app/page.tsx');
    assert.strictEqual(
      tsLive,
      'export default function HomePage() {\n  return <main>Storefront</main>;\n}',
      'Code file live stream must still extract clean source code from fence'
    );
  });

  // Verifies EMPTY_PATCH rejection, coupled section batching, and missed directive detection
  it('Phase 11: Rejects no-op SEARCH/REPLACE patches, batches multi-section directives, and verifies delta coverage', () => {
    const specDraft = [
      '### Database Design',
      '**User**',
      '- id: Int @id @default(autoincrement())',
      '- email: String @unique',
      '- password: String',
      '- role: String @default("user")',
      '',
      '**Product**',
      '- id: Int @id @default(autoincrement())',
      '- title: String',
      '',
      '### Seed Data',
      '- User: { email: "admin@example.com", password: "hashed_password", role: "admin" }',
      '',
      '### API Endpoints',
      '**POST /api/auth/login**',
      '- Request Body: { email: String, password: String }',
      '- Auth Required: No',
      '',
      '**POST /api/cart**',
      '- Request Body: { productId: Int, quantity: Int }',
      '- Auth Required: Yes',
      '',
      '**GET /api/admin/products**',
      '- Auth Required: Yes',
    ].join('\n');

    const snap = createDocumentSnapshot(specDraft);

    // 1. All-identical SEARCH === REPLACE patch must fail closed with EMPTY_PATCH
    const noopPatch = parsePatchResponse({
      rawResponse: [
        '<<<<<<< SEARCH',
        '- password: String',
        '=======',
        '- password: String',
        '>>>>>>> REPLACE',
      ].join('\n'),
      snapshot: snap,
      allowHeadingFallback: false,
    });
    const noopRes = applyIncrementalDocumentPatch({ baseContent: specDraft, patch: noopPatch });
    assert.strictEqual(noopRes.applied, false);
    assert.strictEqual(noopRes.conflicts[0].code, 'EMPTY_PATCH');

    // 2. Section-scoped batching groups Database Design & API Endpoints directives cleanly
    const directives = [
      '- [FND-1-1] [Database Design] (ref: SEC-INV-01): Password field in User table is not hashed. -> Fix: Ensure password is hashed via bcrypt.',
      '- [FND-1-2] [Database Design] (ref: FR-005): Add category field to Product.',
      '- [FND-1-6] [API Endpoints] (ref: FR-002): POST /api/cart does not validate product existence.',
      '- [FND-1-7] [API Endpoints] (ref: FR-004): /api/admin/products lacks admin role validation.',
      '- [FND-1-12] [API Endpoints] (ref: FR-005): Missing GET /api/search endpoint.',
    ].join('\n');
    const batches = planSectionScopedDirectives(snap, directives);
    assert.ok(batches.length >= 2, 'Should partition multi-section directives into focused section batches');
    assert.ok(batches.some((b) => b.sectionTitles.includes('Database Design')));
    assert.ok(batches.some((b) => b.sectionTitles.includes('API Endpoints')));

    // 2b. Coupled Architecture sections (Project Folder Structure + Project Files) stay in one batch
    const archSnap = createDocumentSnapshot([
      '### Tech Stack',
      '- Node.js',
      '### Project Folder Structure',
      'project-root/',
      '└── index.html',
      '### Project Files',
      '- index.html',
      '### Modules',
      '**Frontend**',
      '- Owned Files: index.html',
    ].join('\n'));
    const archDirectives = [
      '- [FND-1] [Tech Stack]: Add Express.',
      '- [FND-2] [Project Folder Structure]: Add server.js.',
      '- [FND-3] [Project Files]: Add server.js.',
      '- [FND-4] [Modules]: Claim server.js.',
    ].join('\n');
    const archBatches = planSectionScopedDirectives(archSnap, archDirectives);
    const treeBatch = archBatches.find((b) => b.sectionTitles.includes('Project Folder Structure'));
    assert.ok(treeBatch, 'Tree batch exists');
    assert.ok(treeBatch.sectionTitles.includes('Project Files'), 'Project Files is coupled with Project Folder Structure');

    // 3. findMissedDirectiveTargets catches when only Product changed while User.password and GET /api/search were skipped
    const partialEdit = specDraft.replace('- title: String', '- title: String\n- category: String');
    const missed = findMissedDirectiveTargets({
      baseContent: specDraft,
      mergedContent: partialEdit,
      directives,
    });
    assert.ok(missed.some((m) => m.includes('/api/search')), 'Must flag missing /api/search');
    assert.ok(missed.some((m) => m.includes('password')), 'Must flag untouched User.password');
  });

  // Verifies identical hunk deduplication, conflicting hunk rejection, and validation gap flagging
  it('Phase 12: Deduplicates identical repeated SEARCH/REPLACE hunks, rejects conflicting edits, and catches missed directives', () => {
    const baseSpec = [
      '### Database Design',
      '**User**',
      '- email: String @unique',
      '- password: String',
      '',
      '### API Endpoints',
      '**GET /api/products**',
      '- Auth Required: No',
      '',
      '**POST /api/cart**',
      '- Request Body: { productId: Int, quantity: Int }',
      '- Auth Required: Yes',
      '',
      '**POST /api/admin/products**',
      '- Auth Required: Yes',
      '',
      '### Middleware',
      '**AuthMiddleware**',
      '- Purpose: Validates JWT tokens for protected routes.',
    ].join('\n');

    const snap = createDocumentSnapshot(baseSpec);

    // 1. Exact duplicate repeated SEARCH/REPLACE hunks (like LLM repeating POST /api/admin/products twice) apply once cleanly
    const dupIdenticalPatch = parsePatchResponse({
      rawResponse: [
        '<<<<<<< SEARCH',
        '**POST /api/admin/products**',
        '- Auth Required: Yes',
        '=======',
        '**POST /api/admin/products**',
        '- Auth Required: Yes (Admin role required)',
        '>>>>>>> REPLACE',
        '',
        '<<<<<<< SEARCH',
        '**POST /api/admin/products**',
        '- Auth Required: Yes',
        '=======',
        '**POST /api/admin/products**',
        '- Auth Required: Yes (Admin role required)',
        '>>>>>>> REPLACE',
      ].join('\n'),
      snapshot: snap,
      allowHeadingFallback: false,
    });
    const dupApplied = applyIncrementalDocumentPatch({ baseContent: baseSpec, patch: dupIdenticalPatch });
    assert.strictEqual(dupApplied.applied, true, 'Identical repeated SEARCH/REPLACE blocks must deduplicate cleanly');
    assert.ok(dupApplied.mergedContent.includes('(Admin role required)'));

    // 2. Conflicting repeated SEARCH_REPLACE on the same anchor MUST still reject with OVERLAPPING_TARGET
    const conflictingPatch = parsePatchResponse({
      rawResponse: [
        '<<<<<<< SEARCH',
        '**POST /api/admin/products**',
        '- Auth Required: Yes',
        '=======',
        '**POST /api/admin/products**',
        '- Auth Required: Yes (Admin A)',
        '>>>>>>> REPLACE',
        '',
        '<<<<<<< SEARCH',
        '**POST /api/admin/products**',
        '- Auth Required: Yes',
        '=======',
        '**POST /api/admin/products**',
        '- Auth Required: Yes (Admin B)',
        '>>>>>>> REPLACE',
      ].join('\n'),
      snapshot: snap,
      allowHeadingFallback: false,
    });
    const conflictingRes = applyIncrementalDocumentPatch({ baseContent: baseSpec, patch: conflictingPatch });
    assert.strictEqual(conflictingRes.applied, false);
    assert.strictEqual(conflictingRes.conflicts[0].code, 'OVERLAPPING_TARGET');

    // 3. findMissedDirectiveTargets catches Stripe validation gap ("No validation for Stripe API calls")
    const stripeMissed = findMissedDirectiveTargets({
      baseContent: baseSpec,
      mergedContent: dupApplied.mergedContent,
      directives: '- [FND-1-10] [API Endpoints] (ref: FR-006): No validation for Stripe API calls. -> Fix: Add validation and error handling for Stripe API responses.',
    });
    assert.ok(stripeMissed.some((m) => /validation/i.test(m)), 'Must flag missed Stripe validation directive');
  });

  // Verifies unattributed tier-routed turns use the 7B tier floor and residency events retain conversationId
  it('Phase 13: Never falls back to 12B for unattributed calls when tier routing is enabled and scopes residency events by conversationId', async () => {
    const requestedModels: string[] = [];
    const seenEvents: ModelResidencyLifecycleEvent[] = [];
    const unsub = subscribeModelResidencyEvents((evt) => seenEvents.push(evt));
    try {
      const turn = await runInferenceTurn(
        [{ role: 'user', content: 'Classify or adjudicate cleanly' }],
        {
          // Deliberately omit agentName to simulate unattributed helper calls
          conversationId: 'conv-phase13-a',
          autoPull: false,
          bypassCache: true,
          configOverride: {
            provider: 'ollama',
            ollamaHost: 'http://127.0.0.1:11434',
            ollamaModel: 'llama3:8b-instruct',
            ollamaModel7b: 'qwen2.5:7b',
            tierRoutingEnabled: true,
            installedModels: ['qwen2.5:7b', 'gemma3:12b'],
          },
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.endsWith('/api/tags')) {
              return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }, { name: 'gemma3:12b' }] }) };
            }
            if (url.endsWith('/api/ps')) {
              return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b', size: 4_800 * 1024 * 1024 }] }) };
            }
            if (url.endsWith('/api/chat')) {
              const body = init?.body ? JSON.parse(String(init.body)) : {};
              requestedModels.push(String(body.model));
              return {
                ok: true,
                json: async () => ({
                  message: { content: '{"ok":true}' },
                  prompt_eval_count: 10,
                  eval_count: 5,
                }),
              };
            }
            return { ok: true, json: async () => ({}) };
          },
        }
      );

      assert.strictEqual(turn.model, 'qwen2.5:7b', 'Unattributed tier-routed turn must use 7B floor instead of fallback model');
      assert.deepStrictEqual(requestedModels, ['qwen2.5:7b']);

      await prewarmSharedModel({
        host: 'http://127.0.0.1:11434',
        modelName: 'qwen2.5:7b',
        installedModels: ['qwen2.5:7b'],
        conversationId: 'conv-phase13-b',
        agentName: 'Queen',
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/api/ps')) {
            return { ok: true, json: async () => ({ models: [] }) };
          }
          return { ok: true, json: async () => ({ done: true }) };
        },
      });
      const tagged = seenEvents.find((e) => e.conversationId === 'conv-phase13-b');
      assert.ok(tagged, 'Residency events must retain conversationId for per-pipeline isolation');
      assert.strictEqual(tagged?.agentName, 'Queen');
    } finally {
      unsub();
      resetModelRuntimeForTests();
    }
  });
});
