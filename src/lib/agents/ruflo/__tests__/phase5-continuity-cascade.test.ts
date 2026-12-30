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
  promoteDecisionAuthority,
} from '../context';
import {
  createMeetingThread,
  getOrCreateMeetingRoom,
  proposeDecisionRecord,
} from '../meeting-room/room-service';
import {
  deleteConversationMemoryDir,
  listMemoryRecords,
  retrieveRelevantSsdMemoryBlock,
  writeMemoryRecord,
} from '../memory-storage';

describe('Stage G (Phase 5): Meeting Room Hash Continuity & SSD Cascade Invalidation', () => {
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

  it('verifies COMMITTED decision hash bindings and downgrades hash-stale decisions to UNRESOLVED in EXECUTION mode', async () => {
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

    const archV1 = '### Tech Stack\nNode + SQLite\n\n### Project Folder Structure\nsrc/\n\n### Project Files\n- src/index.ts\n\n### Modules\n- core\n\n### Conventions\nStrict TS\n';
    const archV1Hash = createContentHash(archV1);

    await commitAcceptedArtifact({
      conversationId: convId,
      pipelineRunId: runId,
      stage: 'Architect',
      filePath: 'architecture.md',
      content: archV1,
    });

    const room = await getOrCreateMeetingRoom({
      conversationId: convId,
      pipelineRunId: runId,
      title: 'Phase 5 Room',
      objective: 'Verify hash-bound continuity',
    });
    const thread = await createMeetingThread({
      roomId: room.id,
      topic: 'Storage Engine Binding',
      title: 'Storage Engine Binding',
      category: 'architecture',
      createdBy: 'Architect',
    });

    const decision = await proposeDecisionRecord({
      roomId: room.id,
      threadId: thread.id,
      title: 'SQLite Driver Selection',
      context: 'Matches architecture.md v1',
      problem: 'Choose embedded SQLite library',
      alternatives: ['better-sqlite3', 'sql.js'],
      participatingAgents: ['Architect', 'System'],
      argumentsPresented: [{ agent: 'Architect', argument: 'Synchronous local persistence' }],
      decision: 'Use better-sqlite3 mapped to architecture.md v1',
      status: 'PROPOSED',
      proposedBy: 'Architect',
    });

    await promoteDecisionAuthority({
      decisionId: decision.id,
      targetStatus: 'ACCEPTED',
      actor: 'Queen',
    });

    await promoteDecisionAuthority({
      decisionId: decision.id,
      targetStatus: 'COMMITTED',
      actor: 'Queen',
      reconciledWithContracts: true,
      referencedArtifactHashes: {
        'architecture.md': archV1Hash,
      },
    });

    // Fresh hash -> COMMITTED decision appears under COMMITTED DECISIONS
    const freshCtx = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Design backend specification using accepted architecture.',
      maxInputTokens: 6000,
    });
    assert.ok(freshCtx.userContext.includes('=== COMMITTED DECISIONS (BINDING EXECUTION AUTHORITY) ==='));
    assert.ok(freshCtx.userContext.includes('SQLite Driver Selection'));
    assert.strictEqual(
      freshCtx.integrityReport.status === 'PASS' || freshCtx.integrityReport.status === 'PASS_WITH_WARNINGS',
      true
    );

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
      content: 'Unverified chat suggestion',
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
      assignment: 'SQLite embedded persistence finding architecture.md unverified chat',
      limit: 10,
    });
    assert.ok(ssdBefore.matchedKeys.includes('derived:architecture-note'));
    assert.strictEqual(
      ssdBefore.matchedKeys.includes('untrusted:chatter'),
      false,
      'UNTRUSTED_DISCUSSION must never enter EXECUTION SSD retrieval'
    );

    await getOrRebuildAgentContinuity({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Initial system assignment',
    });

    // Supersede architecture.md -> triggers hash-linked cascade invalidation + downgrades old COMMITTED decision
    const archV2 = '### Tech Stack\nNode + PostgreSQL\n\n### Project Folder Structure\nsrc/\n\n### Project Files\n- src/index.ts\n\n### Modules\n- core\n\n### Conventions\nStrict TS\n';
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

    const staleCtx = await buildAgentContext({
      conversationId: convId,
      pipelineRunId: runId,
      agentName: 'System',
      mode: 'EXECUTION',
      stageName: 'System',
      assignment: 'Design backend specification using updated architecture.',
      maxInputTokens: 6000,
    });
    assert.strictEqual(
      staleCtx.userContext.includes('=== COMMITTED DECISIONS (BINDING EXECUTION AUTHORITY) ==='),
      false,
      'Hash-stale COMMITTED decision must not stay under BINDING EXECUTION AUTHORITY'
    );
    assert.ok(
      staleCtx.userContext.includes('[UNRESOLVED_DISCUSSION | UNTRUSTED] [UNRESOLVED — DO NOT ASSUME] SQLite Driver Selection'),
      'Hash-stale decision must downgrade cleanly to UNRESOLVED — DO NOT ASSUME'
    );
  });
});
