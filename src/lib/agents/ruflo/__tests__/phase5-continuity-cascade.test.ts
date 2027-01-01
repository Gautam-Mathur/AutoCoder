/**
 * @fileoverview Integration test for Phase 5 artifact-hash continuity and SSD cascade invalidation.
 * Validates that committing a new accepted upstream artifact supersedes derived SSD notes,
 * refreshes continuity context hashes, and excludes `UNTRUSTED_DISCUSSION` from execution retrieval.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { commitAcceptedArtifact } from '../artifact-store';
import { createContentHash } from '../contracts/fingerprints';
import {
  buildAgentContext,
  clearAllContextCaches,
  clearContinuityStoreForTests,
  getOrRebuildAgentContinuity,
} from '../context';
import {
  deleteConversationMemoryDir,
  listMemoryRecords,
  retrieveRelevantSsdMemoryBlock,
  writeMemoryRecord,
} from '../memory-storage';

// Suite verifying hash-anchored continuity tracking and stale derived-note quarantine
describe('Stage G (Phase 5): Artifact Hash Continuity & SSD Cascade Invalidation', () => {
  const convId = `phase5-cascade-${Date.now()}`;
  let runId = '';

  after(async () => {
    clearAllContextCaches();
    clearContinuityStoreForTests();
    try {
      deleteConversationMemoryDir(convId);
    } catch {}
    await prisma.conversation.deleteMany({ where: { id: convId } }).catch(() => {});
  });

  // Verifies DERIVED_NOTE quarantine on architecture.md supersession and UNTRUSTED_DISCUSSION exclusion
  it('cascade-invalidates derived SSD notes and continuity state when upstream accepted artifacts change and excludes UNTRUSTED_DISCUSSION', async () => {
    await prisma.conversation.create({
      data: {
        id: convId,
        title: 'Phase 5 Continuity Test',
        status: 'Running',
        currentStage: 'Architect',
        originalPrompt: 'Build a lightweight bookmark service.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Architect',
      },
    });
    runId = run.id;

    const archV1 =
      '### Tech Stack\nNode + SQLite\n\n### Project Folder Structure\nsrc/\n\n### Project Files\n- src/index.ts\n\n### Modules\n- core\n\n### Conventions\nStrict TS\n';
    const archV1Hash = createContentHash(archV1);

    await commitAcceptedArtifact({
      conversationId: convId,
      pipelineRunId: runId,
      stage: 'Architect',
      filePath: 'architecture.md',
      content: archV1,
    });

    const freshCtx = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Design backend specification using accepted architecture.',
      maxInputTokens: 6000,
    });
    assert.ok(freshCtx.userContext.includes('architecture.md'));
    assert.ok(freshCtx.userContext.includes(archV1Hash.slice(0, 8)));

    // Seed SSD derived note + untrusted note anchored on architecture.md v1
    writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'derived:architecture-note',
      title: 'Derived summary of architecture.md',
      content: 'SQLite embedded persistence finding for architecture.md',
      sourceKind: 'ARTIFACT',
      sourceId: 'architecture.md',
      sourceHash: archV1Hash,
      authorityLevel: 'DERIVED_NOTE',
      tags: ['source:architecture.md', 'derived'],
      actor: 'System',
    });
    writeMemoryRecord({
      conversationId: convId,
      pipelineRunId: runId,
      namespace: 'finding',
      key: 'untrusted:chatter',
      title: 'Untrusted chatter note',
      content: 'Unverified external suggestion',
      sourceKind: 'DECISION',
      sourceId: 'msg-1',
      sourceHash: 'abc12345',
      authorityLevel: 'UNTRUSTED_DISCUSSION',
      tags: ['discussion'],
      actor: 'Reviewer',
    });

    const beforeCommitFindings = listMemoryRecords({
      conversationId: convId,
      namespace: 'finding',
      includeStale: false,
    }).entries;
    assert.ok(beforeCommitFindings.some((e) => e.key === 'derived:architecture-note'));

    const ssdBefore = await retrieveRelevantSsdMemoryBlock({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      assignment: 'SQLite embedded persistence finding architecture.md unverified external',
      limit: 10,
    });
    assert.ok(ssdBefore.matchedKeys.includes('derived:architecture-note'));
    assert.strictEqual(
      ssdBefore.matchedKeys.includes('untrusted:chatter'),
      false,
      'UNTRUSTED_DISCUSSION must never enter EXECUTION SSD retrieval'
    );

    const contBefore = await getOrRebuildAgentContinuity({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Initial system assignment',
    });
    assert.ok(contBefore.establishedFacts.some((f) => f.sourceFilePath === 'architecture.md'));

    // Supersede architecture.md -> triggers hash-linked cascade invalidation
    const archV2 =
      '### Tech Stack\nNode + PostgreSQL\n\n### Project Folder Structure\nsrc/\n\n### Project Files\n- src/index.ts\n\n### Modules\n- core\n\n### Conventions\nStrict TS\n';
    const archV2Hash = createContentHash(archV2);
    await commitAcceptedArtifact({
      conversationId: convId,
      pipelineRunId: runId,
      stage: 'Architect',
      filePath: 'architecture.md',
      content: archV2,
    });

    const afterCommitActiveFindings = listMemoryRecords({
      conversationId: convId,
      namespace: 'finding',
      includeStale: false,
    }).entries;
    assert.strictEqual(
      afterCommitActiveFindings.some((e) => e.key === 'derived:architecture-note'),
      false,
      'Superseded DERIVED_NOTE must be quarantined as stale after upstream artifact commit'
    );

    const refreshedCtx = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Design backend specification using updated architecture.',
      maxInputTokens: 6000,
    });
    assert.ok(refreshedCtx.userContext.includes(archV2Hash.slice(0, 8)));
  });
});
