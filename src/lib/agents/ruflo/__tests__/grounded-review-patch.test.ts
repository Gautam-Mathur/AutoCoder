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
import {
  runInflowAuditAndDiscussion,
  reviewDraftArtifactBeforeFinalization,
} from '../meeting-room';
import {
  detectDeterministicFindingViolation,
  verifyFindingAgainstDraft,
} from '../meeting-room/draft-review-grounding';
import { attemptDeterministicDocumentRepair } from '../contract-self-healer';
import {
  isValidBaselineDraft,
  shouldAttemptIncrementalBaselinePatch,
} from '../contract-executor';
import {
  abortedBeforeRegistration,
  abortPipelineExecution,
  pipelineAbortControllers,
} from '../pipeline-lifecycle';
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

describe('Phases 1-3: Explicit 7B Routing, Grounded Multi-Finding Review & Incremental Patching', () => {
  const createdConvIds: string[] = [];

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
      await prisma.deliberationState.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('Phase 1A: Enforces 7B collaboration floor unless OLLAMA_COLLAB_MODEL is explicitly set', () => {
    const installed = ['qwen2.5:3b', 'qwen2.5:7b', 'qwen2.5-coder:14b', 'qwen3-coder:30b'];
    const tierModels = { '7B': 'qwen2.5:7b', '14B': 'qwen2.5-coder:14b', '30B': 'qwen3-coder:30b' };

    const collabDefault = resolveAgentModelRoute({
      agentName: 'Architect',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: installed,
      tierModels,
      enableTierRouting: true,
      mode: 'COLLABORATION',
    });
    assert.strictEqual(collabDefault.modelTag, 'qwen2.5:7b', 'Must NOT silently drop below 7B');
    assert.ok(collabDefault.reason?.includes('7B'));

    const explicitOverride = resolveAgentModelRoute({
      agentName: 'Architect',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: installed,
      tierModels,
      enableTierRouting: true,
      mode: 'COLLABORATION',
      explicitCollabModel: 'qwen2.5:3b',
    });
    assert.strictEqual(explicitOverride.modelTag, 'qwen2.5:3b');
    assert.ok(explicitOverride.reason?.includes('OLLAMA_COLLAB_MODEL'));

    const disabledTier = resolveAgentModelRoute({
      agentName: 'Architect',
      provider: 'ollama',
      configuredModel: 'gemma3:12b',
      installedModels: ['gemma3:12b'],
      tierModels,
      enableTierRouting: false,
      mode: 'COLLABORATION',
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
        mode: 'COLLABORATION',
      })
    );
  });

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

  it('Phase 2A: Covers bottom sections, retains multiple findings from one reviewer, and rejects invalid requirementRefs', async () => {
    const { cid, run } = await seedConv('multi-batch');
    const longFiller = 'Line item specification detail.\n'.repeat(450); // > 13 KB pushes bottom section into batch >= 2
    const longDraft = [
      '## Database Design\nmodel User { id String @id }\nmodel Product { id String @id }',
      `## Seed Data\n${longFiller}`,
      '## API Endpoints\n- GET /api/products (Public)\n- POST /api/orders\n  Auth: None\n  Missing registration endpoint POST /api/auth/register',
    ].join('\n\n');

    let securityBatchCount = 0;
    let revisedOnce = false;

    const result = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      draftContent: longDraft,
      upstreamArtifacts: {
        'requirements.md': '### Functional Requirements\n- FR-001: User registration and login endpoints\n- FR-002: Authenticated order placement via JWT',
        'architecture.md': '### Tech Stack\n- Authentication: JWT\n### Modules\n- Auth Module: src/lib/auth.ts',
      },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security'],
      originalObjective: 'Build authenticated e-commerce backend with orders',
      maxRevisionCycles: 2,
      reviseDraftFn: async (_directives, current) => {
        revisedOnce = true;
        return current
          .replace('Auth: None', 'Auth: Required (JWT)')
          .replace('Missing registration endpoint POST /api/auth/register', 'POST /api/auth/register (Public)');
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        const usr = messages[1].content;
        if (sys.includes('You are Security (')) {
          securityBatchCount++;
          // Only report once we see the bottom section (API Endpoints) in batch 2+
          if (usr.includes('API Endpoints') && !revisedOnce) {
            return {
              content: JSON.stringify({
                hasContribution: true,
                findings: [
                  {
                    severity: 'CRITICAL',
                    targetSection: 'API Endpoints',
                    requirementRef: 'FR-001',
                    issue: 'Missing POST /api/auth/register registration endpoint in API Endpoints.',
                    proposedFix: 'Add POST /api/auth/register endpoint.',
                    evidence: 'Only GET /api/products and POST /api/orders are listed.',
                  },
                  {
                    severity: 'CRITICAL',
                    targetSection: 'API Endpoints',
                    requirementRef: 'SEC-INV-01',
                    issue: 'POST /api/orders sets Auth: None despite JWT requirement.',
                    proposedFix: 'Set Auth: Required (JWT) on POST /api/orders.',
                    evidence: 'Auth: None line on POST /api/orders.',
                  },
                  {
                    severity: 'CRITICAL',
                    targetSection: 'API Endpoints',
                    requirementRef: 'INVENTED-SPEC-999',
                    issue: 'Missing product deletion rollback webhook.',
                    proposedFix: 'Add rollback webhook endpoint.',
                    evidence: 'Not present.',
                  },
                ],
              }),
              toolCalls: [],
              provider: 'ollama',
              model: 'qwen2.5:7b',
              durationMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              hasContribution: false,
              findings: [],
              resolvedFindingIds: ['FND-1-1', 'FND-1-2'],
              verificationEvidence: 'Both registration endpoint and JWT auth verified in revised API Endpoints section.',
            }),
            toolCalls: [],
            provider: 'ollama',
            model: 'qwen2.5:7b',
            durationMs: 1,
          };
        }

        return {
          content: JSON.stringify({
            approveFinalization: revisedOnce,
            rationale: revisedOnce ? 'All grounded findings verified fixed.' : 'Needs fixes.',
          }),
          toolCalls: [],
          provider: 'ollama',
          model: 'qwen2.5:7b',
          durationMs: 1,
        };
      },
    });

    assert.strictEqual(result.finalized, true);
    assert.strictEqual(revisedOnce, true);
    assert.ok(securityBatchCount >= 2, 'Bottom section must trigger multiple batches rather than truncation');
    assert.ok((result.reviewedBatchCount || 0) >= 2);
    assert.ok(result.coveredSectionIds?.includes('SEC-03'), 'Bottom SEC-03 API Endpoints must be covered');
    assert.strictEqual(result.structuredFindings?.length, 2, 'Two grounded findings must be retained individually');
    assert.strictEqual(result.rejectedFindings?.length, 1, 'Ungrounded INVENTED-SPEC-999 finding must be rejected');
    assert.ok(result.rejectedFindings?.[0].issue.includes('rollback webhook'));
  });

  it('Phase 2B: Blocks finalization when a resolved critical finding is reintroduced in revision', async () => {
    const { cid, run } = await seedConv('reintroduced');
    let cycleCalls = 0;

    const result = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      draftContent: '## API Endpoints\n- POST /api/orders\n  Auth: None',
      upstreamArtifacts: {
        'architecture.md': '### Tech Stack\n- Authentication: JWT',
      },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security'],
      originalObjective: 'Build authenticated orders API',
      maxRevisionCycles: 3,
      reviseDraftFn: async (_directives, current) => {
        cycleCalls++;
        if (cycleCalls === 1) {
          return current.replace('Auth: None', 'Auth: Required (JWT)');
        }
        // Revision 2 accidentally regresses back to Auth: None!
        return '## API Endpoints\n- POST /api/orders\n  Auth: None';
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.includes('You are Security (')) {
          if (cycleCalls === 0) {
            return {
              content: JSON.stringify({
                hasContribution: true,
                findings: [
                  {
                    severity: 'CRITICAL',
                    targetSection: 'API Endpoints',
                    requirementRef: 'SEC-INV-01',
                    issue: 'POST /api/orders has Auth: None despite JWT requirement.',
                    proposedFix: 'Require JWT auth on POST /api/orders.',
                  },
                ],
              }),
              toolCalls: [],
              provider: 'ollama',
              model: 'qwen2.5:7b',
              durationMs: 1,
            };
          }
          if (cycleCalls === 1) {
            // Cycle 2 triggers another revision on a second advisory/fix to reach cycle 3 where regression happens
            return {
              content: JSON.stringify({
                hasContribution: true,
                resolvedFindingIds: ['FND-1-1'],
                verificationEvidence: 'Auth updated to Required (JWT).',
                findings: [
                  {
                    severity: 'CRITICAL',
                    targetSection: 'API Endpoints',
                    requirementRef: 'SEC-INV-01',
                    issue: 'Missing POST /api/auth/login endpoint.',
                    proposedFix: 'Add POST /api/auth/login.',
                  },
                ],
              }),
              toolCalls: [],
              provider: 'ollama',
              model: 'qwen2.5:7b',
              durationMs: 1,
            };
          }
          return {
            content: JSON.stringify({ hasContribution: false, findings: [] }),
            toolCalls: [],
            provider: 'ollama',
            model: 'qwen2.5:7b',
            durationMs: 1,
          };
        }
        return {
          content: JSON.stringify({ approveFinalization: true, rationale: 'Queen attempted approval' }),
          toolCalls: [],
          provider: 'ollama',
          model: 'qwen2.5:7b',
          durationMs: 1,
        };
      },
    });

    assert.strictEqual(result.finalized, false, 'Reintroduced critical defect must block finalization');
    assert.ok(result.blockingReason?.includes('REINTRODUCED'), `Expected REINTRODUCED in ${result.blockingReason}`);
    assert.ok(result.structuredFindings?.some((f) => f.id === 'FND-1-1' && f.status === 'REINTRODUCED'));
  });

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
        sourceFormat: 'JSON',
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
        sourceFormat: 'JSON',
        operations: [{ op: 'REPLACE_SECTION', targetSection: 'Nonexistent Section', content: 'x' }],
      },
    });
    assert.strictEqual(missing.applied, false);
    assert.strictEqual(missing.conflicts[0].code, 'MISSING_TARGET');

    const dupSec = applyIncrementalDocumentPatch({
      baseContent: base,
      patch: {
        expectedDocumentHash: snap.documentHash,
        sourceFormat: 'JSON',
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
        sourceFormat: 'JSON',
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

  it('Phase 5: Rejects false-positive defects, skips duplicate inflow Q&A, strips contradictory middleware line, and renders live merged markdown preview', async () => {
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

    // 1. False-positive verifier rejects bogus password/seed/nested-route complaints
    const fakeUnhashedUser = verifyFindingAgainstDraft({
      issue: 'Password field in the User model is not hashed properly.',
      proposedFix: 'Hash the password with bcrypt before storing.',
      targetSection: 'Database Design',
      requirementRef: 'SEC-INV-01',
      draftContent: sampleBackendSpec,
    });
    assert.strictEqual(fakeUnhashedUser.verified, false);

    const fakeSeedPlaintext = verifyFindingAgainstDraft({
      issue: 'The password for the admin user in seed data is stored in plain text.',
      proposedFix: 'Use a hashed password placeholder in seed data.',
      targetSection: 'Seed Data',
      requirementRef: 'SEC-INV-02',
      draftContent: sampleBackendSpec,
    });
    assert.strictEqual(fakeSeedPlaintext.verified, false);

    const fakeRedundantPut = verifyFindingAgainstDraft({
      issue: 'Missing endpoint for moving a card between columns.',
      proposedFix: 'Add a PUT /api/cards/:id/column/:columnId endpoint to move a card.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-003',
      draftContent: sampleBackendSpec,
      upstreamArtifacts: {
        'requirements.md': 'FR-003: Users can move cards between columns and persist positions.',
      },
    });
    assert.strictEqual(fakeRedundantPut.verified, false);

    const fakeRedundantPost = verifyFindingAgainstDraft({
      issue: 'Missing endpoint for adding a card to a specific column.',
      proposedFix: 'Add a POST /api/cards/:id/column/:columnId endpoint.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-002',
      draftContent: sampleBackendSpec,
      upstreamArtifacts: {
        'requirements.md': 'FR-002: Users can create a card inside any column.',
      },
    });
    assert.strictEqual(fakeRedundantPost.verified, false);

    const genuineMissingEndpoint = verifyFindingAgainstDraft({
      issue: 'Missing endpoint for invalidating active user sessions.',
      proposedFix: 'Add a POST /api/auth/logout endpoint.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-004',
      draftContent: sampleBackendSpec,
    });
    assert.strictEqual(genuineMissingEndpoint.verified, true);

    // 2. Deterministic System repair removes contradictory "No middleware required..." line
    const repaired = attemptDeterministicDocumentRepair({
      stageName: 'System',
      candidateContent: sampleBackendSpec,
      errors: [],
    });
    assert.strictEqual(repaired.repaired, true);
    assert.ok(!repaired.content.includes('No middleware required for this project.'));
    assert.ok(repaired.content.includes('**AuthMiddleware**'));

    // 3. Inflow hash deduplicates repeated Q&A on resume, but runs if inflow changes
    const { cid, run } = await seedConv('inflow-dedup');
    let llmTurns = 0;
    const stubInference: NonNullable<Parameters<typeof runInflowAuditAndDiscussion>[0]['inferenceTurnFn']> = async () => {
      llmTurns += 1;
      return {
        content: 'JWT and PostgreSQL schema verified across User/Card entities; no blockers found.',
        toolCalls: [],
        provider: 'mock',
        model: 'qwen2.5:7b',
        durationMs: 1,
      };
    };
    const baseInflow = {
      'requirements.md': 'FR-001 JWT authentication, PostgreSQL persistence, RBAC permissions, and security audit requirements. '.repeat(6),
      'architecture.md': 'Next.js API routes with Prisma ORM, PostgreSQL database, JWT auth middleware, and Kanban state persistence. '.repeat(6),
    };
    const firstInflow = await runInflowAuditAndDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      inflowArtifacts: baseInflow,
      inferenceTurnFn: stubInference,
    });
    assert.ok(firstInflow && !('skipped' in firstInflow && firstInflow.skipped));
    const turnsAfterFirst = llmTurns;
    assert.ok(turnsAfterFirst > 0);

    const secondInflow = await runInflowAuditAndDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      inflowArtifacts: baseInflow,
      inferenceTurnFn: stubInference,
    });
    assert.ok(secondInflow && 'skipped' in secondInflow && secondInflow.skipped);
    assert.strictEqual('reason' in secondInflow ? secondInflow.reason : undefined, 'INFLOW_ALREADY_AUDITED');
    assert.strictEqual(llmTurns, turnsAfterFirst, 'Duplicate inflow Q&A must not re-run LLM turns');

    const updatedInflowRes = await runInflowAuditAndDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      inflowArtifacts: {
        ...baseInflow,
        'architecture.md': `${baseInflow['architecture.md']}\nAdded WebSocket sync requirement.`,
      },
      inferenceTurnFn: stubInference,
    });
    assert.ok(updatedInflowRes && !('skipped' in updatedInflowRes && updatedInflowRes.skipped));
    assert.ok(llmTurns > turnsAfterFirst, 'Changed inflow must trigger a fresh Q&A discussion');

    // 4. Live streaming preview renders merged edits inside main markdown without raw <<< tags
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

  it('Phase 8: Aborting/deleting a project immediately cancels active reviewDraftArtifactBeforeFinalization and signals Ollama', async () => {
    const { cid, run } = await seedConv('abort-delete');
    const controller = new AbortController();
    pipelineAbortControllers.set(cid, controller);
    let sawAbortedSignal = false;

    const reviewPromise = reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      draftContent: '### Database Design\n\n**User**\n- id: UUID',
      upstreamArtifacts: {
        'requirements.md': 'FR-001: Users authenticate securely.',
      },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security'],
      originalObjective: 'Build backend',
      signal: controller.signal,
      inferenceTurnFn: async (_msgs, opts) => {
        // Trigger abort during the active specialist turn (simulating project DELETE)
        setTimeout(() => {
          void abortPipelineExecution(cid);
        }, 15);
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (opts?.signal?.aborted) {
          sawAbortedSignal = true;
          throw new Error('aborted by signal');
        }
        return {
          content: JSON.stringify({ hasContribution: false, findings: [] }),
          toolCalls: [],
          provider: 'mock',
          model: 'qwen2.5:7b',
          durationMs: 1,
        };
      },
    });

    await assert.rejects(reviewPromise, /abort/i);
    assert.strictEqual(sawAbortedSignal, true, 'reviewDraftArtifactBeforeFinalization must forward AbortSignal to inference calls');
    abortedBeforeRegistration.delete(cid);
  });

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

  it('Phase 11: Rejects no-op SEARCH/REPLACE patches, batches multi-section directives, verifies delta coverage, and fixes grounding without muting real alarms', () => {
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

    // 4. Pattern 2 must NOT auto-resolve validation/authz findings just because /api/cart exists
    const cartValidationDet = detectDeterministicFindingViolation({
      finding: {
        id: 'FND-1-6',
        severity: 'CRITICAL',
        targetSection: 'API Endpoints',
        requirementRef: 'FR-002',
        validatedSource: 'requirements.md',
        issue: 'Cart endpoint does not validate product existence.',
        proposedFix: 'Add validation for product existence in POST /api/cart.',
        evidence: '',
        reportedBy: ['Reviewer'],
        status: 'OPEN',
        firstCycle: 1,
      },
      draftContent: specDraft,
    });
    assert.strictEqual(
      cartValidationDet.deterministicChecked && !cartValidationDet.stillViolated,
      false,
      'Must never silently resolve validation defects just because POST /api/cart is present'
    );

    // Pure missing endpoint DOES auto-resolve once added
    const searchDetMissing = detectDeterministicFindingViolation({
      finding: {
        id: 'FND-1-12',
        severity: 'CRITICAL',
        targetSection: 'API Endpoints',
        requirementRef: 'FR-005',
        validatedSource: 'requirements.md',
        issue: 'Missing search endpoint in API.',
        proposedFix: 'Add GET /api/search endpoint.',
        evidence: '',
        reportedBy: ['Coder'],
        status: 'OPEN',
        firstCycle: 1,
      },
      draftContent: specDraft,
    });
    assert.strictEqual(searchDetMissing.stillViolated, true);

    const searchDetPresent = detectDeterministicFindingViolation({
      finding: {
        id: 'FND-1-12',
        severity: 'CRITICAL',
        targetSection: 'API Endpoints',
        requirementRef: 'FR-005',
        validatedSource: 'requirements.md',
        issue: 'Missing search endpoint in API.',
        proposedFix: 'Add GET /api/search endpoint.',
        evidence: '',
        reportedBy: ['Coder'],
        status: 'OPEN',
        firstCycle: 1,
      },
      draftContent: `${specDraft}\n\n**GET /api/search**\n- Query Params: { q: String }`,
    });
    assert.strictEqual(searchDetPresent.deterministicChecked, true);
    assert.strictEqual(searchDetPresent.stillViolated, false);

    // 5. verifyFindingAgainstDraft rejects seed/public-login noise while preserving real defects
    const seedNoise = verifyFindingAgainstDraft({
      issue: 'Sensitive data exposed in seed data.',
      proposedFix: 'Hash passwords and remove sensitive data from seed data.',
      targetSection: 'API Endpoints',
      requirementRef: 'SEC-INV-02',
      draftContent: specDraft,
    });
    assert.strictEqual(seedNoise.verified, false, 'Already-hashed seed password noise must be rejected');

    const invertedAuthNoise = verifyFindingAgainstDraft({
      issue: 'User authentication endpoints are not secured.',
      proposedFix: 'Ensure auth endpoints require authentication.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-001',
      draftContent: specDraft,
    });
    assert.strictEqual(invertedAuthNoise.verified, false, 'Public login/register requiring prior auth must be rejected');

    const realUnhashedPw = verifyFindingAgainstDraft({
      issue: 'Password field in User table is not hashed.',
      proposedFix: 'Hash password using bcrypt before storage.',
      targetSection: 'Database Design',
      requirementRef: 'SEC-INV-01',
      draftContent: specDraft,
    });
    assert.strictEqual(realUnhashedPw.verified, true, 'Real unhashed User.password defect must NEVER be silenced');

    const realAdminRole = verifyFindingAgainstDraft({
      issue: 'Admin endpoints lack role validation.',
      proposedFix: 'Require admin role on /api/admin/products.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-004',
      draftContent: specDraft,
    });
    assert.strictEqual(realAdminRole.verified, true, 'Real missing admin role defect must NEVER be silenced');
  });

  it('Phase 12: Deduplicates identical repeated SEARCH/REPLACE hunks, rejects conflicting edits, blocks requirement-contradicting findings, and routes spec-defined implementation claims downstream', async () => {
    const { cid, run } = await seedConv('phase12-dup-and-scope');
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

    // 3. Requirement-contradicting findings rejected against requirements.md
    const reqMd = [
      '### Functional Requirements',
      '1. **FR-001 | User Browses Products**',
      '   - User can browse products anonymously.',
      '2. **FR-002 | User Adds Item to Cart**',
      '   - Authenticated users can add items to the cart.',
    ].join('\n');

    const blanketAuthErr = verifyFindingAgainstDraft({
      issue: 'API endpoints should not be publicly accessible.',
      proposedFix: 'Ensure all API endpoints require authentication.',
      targetSection: 'API Endpoints',
      requirementRef: 'SEC-INV-02',
      draftContent: baseSpec,
      upstreamArtifacts: { 'requirements.md': reqMd },
    });
    assert.strictEqual(blanketAuthErr.verified, false, 'Must reject blanket auth demand contradicting anonymous browsing');

    const unauthCartErr = verifyFindingAgainstDraft({
      issue: 'Missing endpoint to add items to cart without authentication.',
      proposedFix: 'Add POST /api/cart endpoint without auth.',
      targetSection: 'API Endpoints',
      requirementRef: 'FR-002',
      draftContent: baseSpec,
      upstreamArtifacts: { 'requirements.md': reqMd },
    });
    assert.strictEqual(unauthCartErr.verified, false, 'Must reject unauthenticated POST /api/cart contradicting FR-002');

    // 4. findMissedDirectiveTargets catches Stripe validation gap ("No validation for Stripe API calls")
    const stripeMissed = findMissedDirectiveTargets({
      baseContent: baseSpec,
      mergedContent: dupApplied.mergedContent,
      directives: '- [FND-1-10] [API Endpoints] (ref: FR-006): No validation for Stripe API calls. -> Fix: Add validation and error handling for Stripe API responses.',
    });
    assert.ok(stripeMissed.some((m) => /validation/i.test(m)), 'Must flag missed Stripe validation directive');

    // 5. Already-defined AuthMiddleware "is not implemented" on System routes to DOWNSTREAM_HANDOFF -> Coder
    const systemReview = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'System',
      artifactName: 'backend_spec.md',
      draftContent: baseSpec,
      upstreamArtifacts: { 'requirements.md': reqMd },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security'],
      originalObjective: 'E-commerce storefront',
      maxRevisionCycles: 1,
      inferenceTurnFn: async (_msgs, ctx) => {
        if (ctx?.agentName === 'Security') {
          return {
            content: JSON.stringify({
              hasContribution: true,
              findings: [
                {
                  severity: 'CRITICAL',
                  targetSection: 'Middleware',
                  requirementRef: 'SEC-INV-04',
                  issue: 'AuthMiddleware is not implemented.',
                  proposedFix: 'Implement AuthMiddleware to validate JWT tokens.',
                  evidence: 'Middleware section defines AuthMiddleware.',
                },
              ],
            }),
            toolCalls: [],
            provider: 'ollama',
            model: 'qwen2.5:7b',
            durationMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            approveFinalization: true,
            rationale: 'Middleware already specified in backend_spec.md; implementation handed off to Coder.',
            revisionDirectives: '',
            unresolvedConcerns: [],
          }),
          toolCalls: [],
          provider: 'ollama',
          model: 'qwen2.5:7b',
          durationMs: 10,
        };
      },
    });
    assert.strictEqual(
      systemReview.finalized,
      true,
      'Spec-defined AuthMiddleware implementation request must hand off downstream without blocking backend_spec.md'
    );
  });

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

  it('Phase 14: Queen enforces strict role and stage-scope boundaries and caps final-cycle soft parse noise across stages', async () => {
    const convId = `phase14-scope-${Date.now()}`;
    createdConvIds.push(convId);

    await prisma.conversation.create({
      data: {
        id: convId,
        title: 'Phase 14 Queen Scope Cap Test',
        status: 'Active',
        currentStage: 'Architect',
        originalPrompt: 'Build a reseller module with auth.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Architect',
      },
    });

    const archDraft = [
      '### Tech Stack',
      '- **Frontend**: React',
      '- **Frontend Entry Point**: index.html',
      '- **Backend**: Express',
      '- **Backend Entry Point**: server.js',
      '- **Database**: PostgreSQL',
      '- **ORM**: Prisma',
      '- **Authentication**: JWT',
      '- **Build Tool**: Webpack',
      '- **Additional**: None',
      '### Project Folder Structure',
      'project-root/',
      '├── index.html',
      '└── server.js',
      '### Project Files',
      '- index.html',
      '- server.js',
      '### Modules',
      '**Frontend Application**',
      '- Responsibility: Renders UI',
      '- Owned Files: index.html',
      '- Depends On: None',
      '- Supports Features: FR-001',
      '**Backend Application**',
      '- Responsibility: Serves API',
      '- Owned Files: server.js',
      '- Depends On: None',
      '- Supports Features: FR-001',
      '### Conventions',
      '- **File Naming**: camelCase',
      '- **Import Style**: ES6',
    ].join('\n');

    let queenCalls = 0;
    const reviewRes = await reviewDraftArtifactBeforeFinalization({
      conversationId: convId,
      pipelineRunId: run.id,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      draftContent: archDraft,
      upstreamArtifacts: {
        'requirements.md': '### Functional Requirements\n- FR-001: User registration and roles',
      },
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Designer', 'System', 'Reviewer'],
      originalObjective: 'Build a reseller module with auth.',
      maxRevisionCycles: 1,
      inferenceTurnFn: async (_msgs, opts) => {
        if (opts?.agentName === 'Designer') {
          // Out-of-role objection (Designer complaining about Prisma SQL & backend routes)
          return {
            content: JSON.stringify({
              hasContribution: true,
              findings: [
                {
                  severity: 'CRITICAL',
                  targetSection: 'Modules',
                  requirementRef: 'FR-001',
                  issue: 'Missing prisma database schema columns and /api/roles route contract in backend endpoint',
                  proposedFix: 'Add prisma table columns and Additional Routes',
                  evidence: 'Backend Application',
                },
              ],
            }),
            model: 'test-7b',
            provider: 'ollama',
            toolCalls: [],
            durationMs: 5,
          };
        }
        if (opts?.agentName === 'System') {
          // Out-of-stage objection targeting Architect even with [Modules] tag
          return {
            content: JSON.stringify({
              hasContribution: true,
              findings: [
                {
                  severity: 'CRITICAL',
                  targetSection: 'Modules',
                  requirementRef: 'FR-001',
                  issue: 'Missing API endpoint /api/roles CRUD operations in Backend Application',
                  proposedFix: 'Add Additional Routes',
                  evidence: 'Backend Application',
                },
              ],
            }),
            model: 'test-7b',
            provider: 'ollama',
            toolCalls: [],
            durationMs: 5,
          };
        }
        if (opts?.agentName === 'Reviewer') {
          // Simulate Reviewer malformed JSON on final cycle when zero valid criticals exist
          return {
            content: 'NOT_VALID_JSON{{{',
            model: 'test-7b',
            provider: 'ollama',
            toolCalls: [],
            durationMs: 5,
          };
        }
        queenCalls++;
        return {
          content: JSON.stringify({
            approveFinalization: false,
            rationale: 'Checking cycle cap',
            revisionDirectives: '',
            unresolvedConcerns: [],
          }),
          model: 'test-7b',
          provider: 'ollama',
          toolCalls: [],
          durationMs: 5,
        };
      },
    });

    assert.strictEqual(queenCalls, 1);
    assert.strictEqual(
      reviewRes.finalized,
      true,
      'Out-of-role / downstream findings + non-blocking final-cycle parse warning should be capped and approved by Queen'
    );
    assert.ok(
      reviewRes.rejectedFindings?.some((r) => r.reason.includes('QUEEN_ROLE_BOUNDARY')),
      'Out-of-role Designer finding must be blocked under QUEEN_ROLE_BOUNDARY'
    );
  });
});
