import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { prisma } from '../../../db';
import { attemptDeterministicDocumentRepair } from '../contract-self-healer';
import { validateArchitectureArtifact } from '../spec-contract';
import { validateStageCandidate } from '../stage-acceptance';
import {
  captureFailureTelemetry,
  checkUnsupportedClaims,
  computeTextSimilarity,
  getOrCreateMeetingRoom,
  isSemanticallyDuplicateMessage,
  proposeDecisionRecord,
  reopenDeliberationOnFinding,
  reviewDraftArtifactBeforeFinalization,
  runChallengeResolutionCycle,
  runCollaborativeIncidentRecovery,
  triggerAgentCollaborationTurn,
  createMeetingThread,
  postMeetingMessage,
} from '../meeting-room';

describe('Deliberation Quality & Execution Integrity Patch (Priorities 1–7 Kanban Regression)', () => {
  const seedKanbanConvo = async (suffix: string) => {
    const cid = `kanban-qual-${suffix}-${crypto.randomUUID().slice(0, 8)}`;
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Kanban Workspace (${suffix})`,
        status: 'Active',
        currentStage: 'Architect',
        originalPrompt: 'Build a Kanban workspace with drag-and-drop columns/tasks, Prisma SQLite, and JWT auth.',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: { conversationId: cid, state: 'RUNNING', currentStage: 'Architect' },
    });
    return { cid, run };
  };

  it('Priority 1: eliminates semantically repetitive agent messages and duplicate decision records', async () => {
    const { cid, run } = await seedKanbanConvo('p1-dedup');
    const room = await getOrCreateMeetingRoom({ conversationId: cid, pipelineRunId: run.id, stageName: 'Architect' });
    const thread = await createMeetingThread({
      roomId: room.id,
      topic: 'kanban-sync-dedup',
      title: 'Kanban Task Sync Alignment',
      category: 'architecture',
      createdBy: 'Architect',
    });

    await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      authorName: 'Architect',
      authorType: 'AGENT',
      messageType: 'DISCUSSION',
      content: 'Use a 300ms debounced update strategy on drop so drag operations batch position updates cleanly.',
    });

    // Near-identical echo from Coder should be semantically suppressed
    const dupTurn = await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: 'Coder',
      threadId: thread.id,
      promptFocus: 'Review drag behavior',
      inferenceTurnFn: async () =>
        ({
          content: 'We should use a 300ms debounced update strategy on drop so drag operations batch position updates cleanly.',
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        }) as any,
    });

    assert.strictEqual(dupTurn.responded, false);
    assert.strictEqual(dupTurn.skippedReason, 'SEMANTIC_DUPLICATE_SUPPRESSED');
    assert.strictEqual(
      isSemanticallyDuplicateMessage(
        'The architecture.md file fails validation due to missing JWT env config and Prisma schema.',
        ['The architecture.md file fails validation due to missing JWT env config and Prisma schema!']
      ),
      true
    );
    assert.ok(computeTextSimilarity('abc def ghi', 'xyz uvw rst') < 0.2);

    // Proposing same decision twice consolidates into ONE decision record
    const d1 = await proposeDecisionRecord({
      roomId: room.id,
      threadId: thread.id,
      title: 'Resolve Auth Model Conflict',
      context: 'Kanban auth check',
      problem: 'Auth alignment',
      participatingAgents: ['Queen', 'Architect'],
      decision: 'Use JWT HttpOnly cookie session auth in src/lib/auth.ts.',
      proposedBy: 'Queen',
    });
    const d2 = await proposeDecisionRecord({
      roomId: room.id,
      threadId: thread.id,
      title: 'Resolve Auth Model Conflict',
      context: 'Kanban auth check repeated',
      problem: 'Auth alignment',
      participatingAgents: ['Security'],
      decision: 'Use JWT HttpOnly cookie session auth in src/lib/auth.ts.',
      proposedBy: 'Security',
    });
    assert.strictEqual(d1.id, d2.id);
  });

  it('Priority 3: repairs duplicate ownership by transferring cleanly and NEVER inserting placeholder "None" or emptying a module', () => {
    const soloEmptiedArch = `### Tech Stack
- **Frontend**: Next.js App Router
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js API Routes
- **Backend Entry Point**: src/app/api/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: JWT
- **Build Tool**: Next.js
- **Additional**: None

### Project Folder Structure
project-root/
├── src/
│   ├── app/
│   │   ├── page.tsx
│   │   └── api/
│   │       └── route.ts
│   └── lib/
│       └── prisma.ts
└── package.json

### Project Files
- src/app/page.tsx
- src/app/api/route.ts
- src/lib/prisma.ts
- package.json

### Modules
**Frontend App**
- Responsibility: UI
- Owned Files: src/app/page.tsx
- Depends On: None

**API Routes**
- Responsibility: API
- Owned Files: src/app/api/route.ts
- Depends On: Task Management

**Task Management**
- Responsibility: Task logic
- Owned Files: src/lib/prisma.ts
- Depends On: Database Module

**Database Module**
- Responsibility: Prisma client
- Owned Files: src/lib/prisma.ts
- Depends On: None

### Conventions
- **File Naming**: camelCase`;

    const check = validateArchitectureArtifact(soloEmptiedArch);
    assert.strictEqual(check.valid, false);
    const repair = attemptDeterministicDocumentRepair({
      stageName: 'Architect',
      candidateContent: soloEmptiedArch,
      errors: check.errors,
    });
    // Priority 3: MUST NEVER insert "Owned Files: None"!
    assert.ok(!/Owned Files:\s*None/i.test(repair.content), 'Auto-healer must NEVER emit placeholder Owned Files: None');
  });

  it('Priority 4: keeps unapplied fixes & unexecuted tests FAILED/REJECTED and blocks pipeline resume', async () => {
    const { cid, run } = await seedKanbanConvo('p4-integrity');
    const telemetry = await captureFailureTelemetry({
      conversationId: cid,
      pipelineRunId: run.id,
      failingStage: 'Coder',
      error: new Error("TypeError: Cannot read properties of undefined (reading 'position')"),
    });

    // No applyFixFn or testsExecuted: false -> Decision must become REJECTED, authorizedToResume must be false
    let hypCalls = 0;
    const recovery = await runCollaborativeIncidentRecovery({
      failureContext: telemetry,
      maxRecoveryAttempts: 1,
      verifyFixFn: async () => ({
        passed: true,
        reproducedOriginalFailure: false,
        testsExecuted: false, // Test NOT actually executed!
        summary: 'Skipped running unit test',
      }),
      inferenceTurnFn: async (msgs) => {
        const sys = msgs[0].content;
        if (sys.includes('coordinating Incident')) {
          return {
            content: JSON.stringify({
              escalateUnsafe: false,
              confirmedRootCause: 'Task ordering read undefined position field',
              resolutionOwner: 'Coder',
              approvedFix: 'Default task.position ?? 0 in drop handler',
              targetFiles: ['src/components/KanbanBoard.tsx'],
              rationale: 'Missing guard on position',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        hypCalls++;
        return {
          content: JSON.stringify(
            hypCalls === 1
              ? {
                  confidence: 'CONFIRMED_ROOT_CAUSE',
                  hypothesis: 'Drop handler dereferences position on uninitialized task.',
                  evidence: 'Stack trace line 42',
                  proposedFix: 'Guard null task object',
                  targetFiles: ['src/components/KanbanBoard.tsx'],
                }
              : {
                  noNewEvidence: true,
                  concursWithId: 'H1',
                  hypothesis: 'Drop handler dereferences position on uninitialized task.',
                }
          ),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(recovery.authorizedToResume, false, 'Pipeline must NOT resume when fix not applied / tests not executed');
    assert.strictEqual(recovery.status, 'ESCALATED');
    assert.strictEqual(recovery.resolutionOwnership?.resolutionOwner, 'Coder');
    assert.ok(recovery.resolutionOwnership?.incidentId);

    const dec = await prisma.meetingDecisionRecord.findUnique({ where: { id: recovery.decisionId! } });
    assert.strictEqual(dec?.status, 'REJECTED', 'Decision must remain REJECTED when verification/fix failed');

    // Confirm only 1 hypothesis message posted instead of N duplicate walls of text
    const msgs = await prisma.meetingMessage.findMany({
      where: { roomId: recovery.roomId!, threadId: recovery.threadId!, authorName: { not: 'Queen' } },
    });
    const hypPosts = msgs.filter((m) => m.content.includes('[CONFIRMED_ROOT_CAUSE]'));
    assert.strictEqual(hypPosts.length, 1, 'Duplicate root-cause echoes must be deduplicated');
  });

  it('Priority 5 & 6: flags unsupported implementation claims when VFS has no code & blocks circular deliberation reopens', async () => {
    const { cid, run } = await seedKanbanConvo('p5-p6-claims');
    const claim = checkUnsupportedClaims({
      text: 'I have confirmed that JWT handling in src/lib/auth.ts correctly loads secrets and all tests passed.',
      existingVfsFiles: ['plan.md', 'architecture.md'], // zero code files in VFS!
      testsExecuted: false,
      phase: 'ARCHITECTURAL',
    });
    assert.strictEqual(claim.valid, false);
    assert.ok(claim.ungroundedClaims.some((c) => c.includes('src/lib/auth.ts')));
    assert.ok(claim.ungroundedClaims.some((c) => c.includes('test runner')));

    // Circular reopen without new evidence
    const room = await getOrCreateMeetingRoom({ conversationId: cid, pipelineRunId: run.id, stageName: 'Architect' });
    const thread = await createMeetingThread({ roomId: room.id, topic: 'p6-reopen', title: 'Delib', category: 'architecture', createdBy: 'Queen' });
    await prisma.deliberationState.create({
      data: {
        conversationId: cid,
        roomId: room.id,
        threadId: thread.id,
        importanceLevel: 'LEVEL_3_COLLECTIVE',
        relatedArtifact: 'architecture.md',
        status: 'CONCLUDED',
        originalObjective: 'Kanban app',
        queenInterpretation: 'Kanban app',
      },
    });

    await reopenDeliberationOnFinding({ conversationId: cid, findingSource: 'Tester', reason: 'Missing position ordering field' });
    const afterFirst = await prisma.deliberationState.findFirst({ where: { conversationId: cid } });
    const countAfter1 = JSON.parse(afterFirst!.disagreementsJson).length;

    // Repeating same reopen without new evidence must NOT grow disagreements infinitely
    await reopenDeliberationOnFinding({ conversationId: cid, findingSource: 'Tester', reason: 'Missing position ordering field' });
    const afterSecond = await prisma.deliberationState.findFirst({ where: { conversationId: cid } });
    const countAfter2 = JSON.parse(afterSecond!.disagreementsJson).length;
    assert.strictEqual(countAfter1, countAfter2);
  });

  it('Priority 7 E2E Kanban Acceptance Scenario: resolves real disagreement -> meaningful revision -> Queen decision -> executed verification -> safe continuation', async () => {
    const { cid, run } = await seedKanbanConvo('p7-kanban-e2e');
    const upstream = {
      'plan.md': '### Project Name\nKanban Workspace\n### Technical Constraints\n- Authentication: JWT\n- Database: Prisma SQLite\n- Persistence: Drag-and-drop task ordering across columns persisted server-side',
      'requirements.md': '### Features\n1. **Kanban Board**\n- Description: Drag tasks between columns cleanly\n2. **Authentication**\n- Description: Users log in via JWT session',
    };

    const initialKanbanArch = `### Tech Stack
- **Frontend**: Next.js App Router
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js API Routes
- **Backend Entry Point**: src/app/api/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: None
- **Build Tool**: Next.js
- **Additional**: None

### Project Folder Structure
project-root/
├── src/
│   ├── app/
│   │   ├── page.tsx
│   │   └── api/
│   │       └── route.ts
│   └── lib/
│       └── prisma.ts
└── package.json

### Project Files
- src/app/page.tsx
- src/app/api/route.ts
- src/lib/prisma.ts
- package.json

### Modules
**Board Frontend**
- Responsibility: Renders Kanban columns and cards
- Owned Files: src/app/page.tsx
- Depends On: API Layer
- Supports Features: Kanban Board

**API Layer**
- Responsibility: Exposes Next.js API handlers
- Owned Files: src/app/api/route.ts
- Depends On: Database Layer
- Supports Features: Kanban Board

**Database Layer**
- Responsibility: Manages Prisma client
- Owned Files: src/lib/prisma.ts
- Depends On: None
- Supports Features: Kanban Board

### Conventions
- **File Naming**: camelCase`;

    // 1. Structural & contract check catches auth mismatch -> triggers Queen-owned Challenge Resolution
    const v1 = await validateStageCandidate({
      conversationId: cid,
      pipelineRunId: run.id,
      candidate: { stage: 'Architect', executionId: 'e1', attempt: 1, content: initialKanbanArch, contentHash: 'h1', generatedAt: new Date() },
      upstreamContext: upstream,
    });
    assert.strictEqual(v1.accepted, false);

    const cycle = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: v1.errors,
      candidateContent: initialKanbanArch,
      upstreamArtifacts: upstream,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(cycle.allowRetry, true);
    assert.strictEqual(cycle.resolutionOwnership?.resolutionOwner, 'Architect');
    assert.ok(cycle.resolutionOwnership?.incidentId);

    // 2. Architect revises architecture.md legitimately (JWT + src/lib/auth.ts + Task Ordering note, no placeholder hacks)
    const revisedKanbanArch = initialKanbanArch
      .replace('**Authentication**: None', '**Authentication**: JWT')
      .replace('│       └── prisma.ts', '│       ├── prisma.ts\n│       └── auth.ts')
      .replace('- src/lib/prisma.ts', '- src/lib/prisma.ts\n- src/lib/auth.ts')
      .replace(
        '### Conventions',
        '**Authentication Service**\n- Responsibility: Handles JWT authentication and session validation\n- Owned Files: src/lib/auth.ts\n- Depends On: None\n- Supports Features: Authentication\n\n### Conventions'
      );

    // 3. Collective draft review: Security challenges missing auth module, Architect disagrees with System Prisma-schema request, System hands off Prisma details cleanly
    let secCycle = 0;
    const review = await reviewDraftArtifactBeforeFinalization({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      draftContent: revisedKanbanArch,
      upstreamArtifacts: upstream,
      importanceLevel: 'LEVEL_3_COLLECTIVE',
      recommendedAgents: ['Security', 'System'],
      originalObjective: 'Kanban Workspace with JWT and Drag-and-Drop',
      maxRevisionCycles: 2,
      inferenceTurnFn: async (msgs) => {
        const sys = msgs[0].content;
        if (sys.includes('You are Security (')) {
          secCycle++;
          return {
            content: JSON.stringify({ hasContribution: false, message: 'NO_CONTRIBUTION' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('You are System (')) {
          return {
            content: JSON.stringify({
              hasContribution: true,
              severity: 'CRITICAL',
              message: 'Define complete database schema in prisma/schema.prisma including tables for tasks, columns, and position ordering.',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        return {
          content: JSON.stringify({
            approveFinalization: true,
            rationale: 'In-scope architecture verified; Prisma table schema routed cleanly to System stage.',
            revisionDirectives: '',
            unresolvedConcerns: [],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });
    assert.strictEqual(review.finalized, true);

    const v2 = await validateStageCandidate({
      conversationId: cid,
      pipelineRunId: run.id,
      candidate: { stage: 'Architect', executionId: 'e2', attempt: 2, content: review.finalContent, contentHash: 'h2', generatedAt: new Date() },
      upstreamContext: upstream,
    });
    assert.strictEqual(v2.accepted, true, `Expected final Kanban architecture.md to pass, got: ${v2.errors.join('; ')}`);

    // 4. Actual implementation written in VFS + executed runtime verification succeeds cleanly
    await prisma.virtualFile.create({
      data: {
        conversationId: cid,
        filePath: 'src/lib/auth.ts',
        content: 'export function signJwt(userId: string) { return `${process.env.JWT_SECRET}:${userId}`; }',
      },
    });
    const claimPostImpl = checkUnsupportedClaims({
      text: 'JWT secret loading is implemented in src/lib/auth.ts and unit tests passed.',
      existingVfsFiles: ['src/lib/auth.ts'],
      testsExecuted: true,
      phase: 'VERIFICATION',
    });
    assert.strictEqual(claimPostImpl.valid, true);

    const recoveryPass = await runCollaborativeIncidentRecovery({
      failureContext: await captureFailureTelemetry({
        conversationId: cid,
        pipelineRunId: run.id,
        failingStage: 'Coder',
        error: new Error('Missing JWT export check in src/lib/auth.ts'),
      }),
      applyFixFn: async () => ({
        applied: true,
        modifiedFiles: ['src/lib/auth.ts'],
        fixSummary: 'Exported verifyJwt helper reading process.env.JWT_SECRET',
      }),
      verifyFixFn: async (files) => ({
        passed: true,
        reproducedOriginalFailure: true,
        testsExecuted: true,
        summary: `Executed Jest/TSX verification across ${files.join(', ')}: PASS`,
      }),
      inferenceTurnFn: async (msgs) => {
        const sys = msgs[0].content;
        if (sys.includes('coordinating Incident')) {
          return {
            content: JSON.stringify({
              escalateUnsafe: false,
              confirmedRootCause: 'verifyJwt export omitted in initial src/lib/auth.ts draft',
              resolutionOwner: 'Coder',
              approvedFix: 'Add verifyJwt export reading process.env.JWT_SECRET',
              targetFiles: ['src/lib/auth.ts'],
              rationale: 'Verified root cause',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('independently examining')) {
          return {
            content: JSON.stringify({ approved: true, notes: 'Verified executed tests and file diff' }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        return {
          content: JSON.stringify({
            confidence: 'CONFIRMED_ROOT_CAUSE',
            hypothesis: 'src/lib/auth.ts did not export verifyJwt',
            evidence: 'Inspected VFS src/lib/auth.ts',
            proposedFix: 'Add verifyJwt export',
            targetFiles: ['src/lib/auth.ts'],
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(recoveryPass.authorizedToResume, true);
    assert.strictEqual(recoveryPass.status, 'RESOLVED');
    assert.strictEqual(recoveryPass.resolutionOwnership?.resolutionOwner, 'Coder');
    const decPass = await prisma.meetingDecisionRecord.findUnique({ where: { id: recoveryPass.decisionId! } });
    assert.strictEqual(decPass?.status, 'ACCEPTED');
  });
});
