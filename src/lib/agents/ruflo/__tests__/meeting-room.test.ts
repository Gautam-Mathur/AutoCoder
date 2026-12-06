import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { AGENT_DEFS } from '../agents';
import { executeTool } from '../toolbox';
import { readVirtualFile } from '../vfs';
import {
  archiveMeetingRoom,
  collaborativeApplyDiff,
  collaborativeWriteFile,
  createMeetingThread,
  dispatchCollaborativeResponses,
  getOrCreateMeetingRoom,
  getRegisteredAgentDirectory,
  getRelevantMeetingContext,
  getWorkspaceCollaborationState,
  joinMeetingRoom,
  postMeetingMessage,
  proposeDecisionRecord,
  reopenMeetingRoom,
  selectRelevantAgents,
  syncMeetingRoomForPipelineEvent,
  triggerAgentCollaborationTurn,
  updateDecisionStatus,
  initiateKickoffMeetingRollCall,
  runQueenDirectiveTeamDiscussion,
  runInflowAuditAndDiscussion,
  reportAgentBlunderInMeetingRoom,
  convergeThreadDisagreements,
  verifyDecisionImplementationAccountability,
  confirmPreCodeInMeetingRoom,
} from '../meeting-room';

describe('AutoCoder Meeting Room & Shared Collaborative Development Suite', () => {
  const createdConvIds: string[] = [];

  async function seedActivePipelineWorkspace(suffix: string, files: string[]) {
    const cid = `mr-test-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);

    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Meeting Room Test ${suffix}`,
        originalPrompt: 'Build a secure fullstack task manager with Prisma and Next.js',
        status: 'Active',
        currentStage: 'Coder',
      },
    });

    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'Coder',
        attempt: 1,
      },
    });

    const stageExec = await prisma.stageExecution.create({
      data: {
        conversationId: cid,
        pipelineRunId: run.id,
        stageName: 'Coder',
        attempt: 1,
        state: 'RUNNING',
      },
    });

    const archMd = `### Tech Stack
- **Frontend**: React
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
${files.map((f) => `├── ${f}`).join('\n')}

### Project Files
${files.map((f) => `- ${f}`).join('\n')}

### Modules

**Core Module**
- Responsibility: Shared test implementation module
- Owned Files: ${files.join(', ')}
- Depends On: None
- Supports Features: Core

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: ${files[0]}`;

    const bpMd = files
      .map(
        (f) => `### File: ${f}
- **Owner Module**: Core Module
- **Purpose**: Test file
- **Dependencies**: None
- **Exports**: main`
      )
      .join('\n\n');

    await prisma.artifactVersion.createMany({
      data: [
        {
          conversationId: cid,
          pipelineRunId: run.id,
          stageExecutionId: stageExec.id,
          stageName: 'Architect',
          filePath: 'architecture.md',
          version: 1,
          contentHash: 'hash-arch',
          content: archMd,
          state: 'ACCEPTED',
        },
        {
          conversationId: cid,
          pipelineRunId: run.id,
          stageExecutionId: stageExec.id,
          stageName: 'Blueprinter',
          filePath: 'blueprint.md',
          version: 1,
          contentHash: 'hash-bp',
          content: bpMd,
          state: 'ACCEPTED',
        },
      ],
    });

    return { cid, run, stageExec };
  }

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.workspaceFileActivity.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.workspaceFileLock.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.virtualFile.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.artifactVersion.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.stageExecution.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('reuses AutoCoder existing AGENT_DEFS without duplicate registry and creates lifecycle room', async () => {
    const dir = getRegisteredAgentDirectory();
    assert.deepStrictEqual(
      dir.map((d) => d.agentName).sort(),
      Object.keys(AGENT_DEFS).sort()
    );

    const { cid, run } = await seedActivePipelineWorkspace('lifecycle', ['src/index.ts']);
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
    });

    assert.strictEqual(room.status, 'ACTIVE');
    assert.strictEqual(room.phase, 'Planning');
  });

  it('supports multi-agent architecture discussion, disagreement, assistance request, code sharing & threaded replies', async () => {
    const { cid, run } = await seedActivePipelineWorkspace('collab', ['src/auth.ts', 'src/api/route.ts']);
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
    });

    await joinMeetingRoom({ roomId: room.id, agentName: 'Architect' });
    await joinMeetingRoom({ roomId: room.id, agentName: 'System' });
    await joinMeetingRoom({ roomId: room.id, agentName: 'Security' });

    const thread = await createMeetingThread({
      roomId: room.id,
      topic: 'Authentication architecture',
      title: 'Gateway vs Auth Middleware',
      category: 'security',
      createdBy: 'Architect',
    });

    const m1 = await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      authorName: 'Architect',
      authorType: 'AGENT',
      messageType: 'DISCUSSION',
      content: 'Proposing separating authentication service from API gateway.',
      referencedFiles: ['src/auth.ts'],
    });

    const m2 = await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      parentId: m1.id,
      authorName: 'System',
      authorType: 'AGENT',
      messageType: 'CHALLENGE',
      content: 'Disagree: additional hop overhead; keep gateway and isolate auth via middleware @Security.',
      referencedFiles: ['src/api/route.ts'],
      codeSnippet: 'export function requireAuth(req: Request) { /* middleware */ }',
      codeLanguage: 'typescript',
    });

    assert.strictEqual(m2.parentId, m1.id);
    assert.ok(JSON.parse(m2.mentions).includes('Security'));

    // Targeted collaboration turn wakes ONLY Security via injected offline inference fn
    const turn = await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: 'Security',
      threadId: thread.id,
      triggerMessageId: m2.id,
      promptFocus: 'Evaluate middleware isolation vs separate gateway',
      referencedFiles: ['src/auth.ts', 'src/api/route.ts'],
      inferenceTurnFn: async () => ({
        content:
          '<think>hidden reasoning must be stripped</think>Middleware is acceptable provided JWT signature validation remains isolated.\nDECISION_PROPOSAL: Auth Middleware Isolation | Use gateway middleware with isolated JWT validation',
        toolCalls: [],
        iterations: 1,
        provider: 'ollama',
        model: 'mock',
        durationMs: 1,
      } as any),
    });

    assert.strictEqual(turn.responded, true);
    const savedMsg = await prisma.meetingMessage.findUnique({ where: { id: turn.messageId! } });
    assert.ok(savedMsg);
    assert.ok(!savedMsg.content.includes('<think>'), 'Must strip hidden chain-of-thought');

    const decisions = await prisma.meetingDecisionRecord.findMany({ where: { roomId: room.id } });
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(decisions[0].status, 'PROPOSED');
  });

  it('routes selectively without waking irrelevant agents (avoiding unnecessary invocations)', async () => {
    const selected = selectRelevantAgents({
      authorName: 'Coder',
      content: 'Please review the JWT token expiration bug in @Security',
      category: 'security',
      referencedFiles: ['src/auth/jwt.ts'],
      maxAgents: 2,
    });

    assert.ok(selected.includes('Security'));
    assert.ok(!selected.includes('Coder'), 'Must never wake author itself');
    assert.ok(selected.length <= 2);

    const { cid, run } = await seedActivePipelineWorkspace('human', ['src/index.ts']);
    const room = await getOrCreateMeetingRoom({ conversationId: cid, pipelineRunId: run.id });
    const humanMsg = await postMeetingMessage({
      roomId: room.id,
      authorName: 'Human',
      authorType: 'HUMAN',
      content: 'Please check CSS layout in @Designer',
      referencedFiles: ['src/styles/globals.css'],
    });

    let wokenAgents = 0;
    const replies = await dispatchCollaborativeResponses({
      roomId: room.id,
      triggerMessageId: humanMsg.id,
      authorName: 'Human',
      content: humanMsg.content,
      category: 'frontend',
      referencedFiles: ['src/styles/globals.css'],
      inferenceTurnFn: async () => {
        wokenAgents++;
        return { content: 'Reviewed responsive grid.', toolCalls: [], iterations: 1, provider: 'ollama', model: 'mock', durationMs: 1 } as any;
      },
    });

    assert.strictEqual(wokenAgents, replies.length);
    assert.ok(replies.length >= 1 && replies.length <= 2);
  });

  it('converts discussions to Decision Records, archives on pipeline completion, prevents post-archive autonomous activity, and reopens with selective context', async () => {
    const { cid, run } = await seedActivePipelineWorkspace('archive', ['src/index.ts', 'src/db.ts']);
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Coder',
    });

    const dec = await proposeDecisionRecord({
      roomId: room.id,
      title: 'Use Prisma singleton',
      context: 'Prevent dev connection exhaustion',
      problem: 'Multiple PrismaClient instances',
      decision: 'Export globalThis singleton in src/db.ts',
      associatedFiles: ['src/db.ts'],
      proposedBy: 'System',
    });

    const updatedDec = await updateDecisionStatus({
      decisionId: dec.id,
      status: 'ACCEPTED',
      actor: 'Human',
      supportingEvidence: 'Verified in verification run',
    });
    assert.strictEqual(updatedDec.status, 'ACCEPTED');

    // Archive on pipeline completion
    await archiveMeetingRoom({ conversationId: cid, pipelineRunId: run.id });

    // Autonomous agent activity MUST be rejected once archived
    await assert.rejects(
      () =>
        postMeetingMessage({
          roomId: room.id,
          authorName: 'Coder',
          authorType: 'AGENT',
          content: 'Trying to chat after completion',
        }),
      /Lifecycle Guard/
    );

    const turnAfterArchive = await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: 'Reviewer',
      promptFocus: 'Post completion check',
      inferenceTurnFn: async () => ({ content: 'Should not run', toolCalls: [], iterations: 1, provider: 'ollama', model: 'mock', durationMs: 1 } as any),
    });
    assert.strictEqual(turnAfterArchive.responded, false);
    assert.strictEqual(turnAfterArchive.skippedReason, 'ROOM_ARCHIVED');

    // Reopen on resumed pipeline and verify selective context restoration
    const reopened = await reopenMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Debugger',
    });
    assert.strictEqual(reopened?.status, 'ACTIVE');

    const selectiveCtx = await getRelevantMeetingContext({
      conversationId: cid,
      targetFiles: ['src/db.ts'],
    });
    assert.ok(selectiveCtx.includes('Use Prisma singleton'));
    assert.ok(selectiveCtx.includes('UNTRUSTED CONTEXTUAL INFORMATION ONLY'));
  });

  it('enforces Section 5A shared collaborative development: parallel edits, conflict detection, attribution, diffs, and permission boundaries', async () => {
    const { cid, run, stageExec } = await seedActivePipelineWorkspace('collab-dev', [
      'src/app/page.tsx',
      'src/app/api/route.ts',
      'src/api.ts',
      'src/ui.tsx',
    ]);
    const room = await getOrCreateMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Coder',
    });

    const baseAuth = {
      pipelineRunId: run.id,
      stageExecutionId: stageExec.id,
    };

    // 1. Two agents concurrently edit DIFFERENT files in parallel without blocking each other
    const [resA, resB] = await Promise.all([
      collaborativeWriteFile({
        conversationId: cid,
        filePath: 'src/api.ts',
        content: 'export async function getTasks() { return []; }\n',
        agentName: 'Coder',
        auth: baseAuth,
        roomId: room.id,
      }),
      collaborativeWriteFile({
        conversationId: cid,
        filePath: 'src/ui.tsx',
        content: 'export function TaskList() { return null; }\n',
        agentName: 'Designer',
        auth: baseAuth,
        roomId: room.id,
      }),
    ]);

    assert.strictEqual(resA.success, true);
    assert.strictEqual(resB.success, true);

    // 2. Concurrent stale-hash overwrite on src/api.ts is DETECTED (not silently overwritten)
    const staleConflict = await collaborativeWriteFile({
      conversationId: cid,
      filePath: 'src/api.ts',
      content: 'export async function getTasks() { return ["stale"]; }\n',
      agentName: 'Debugger',
      auth: baseAuth,
      expectedBaseHash: 'outdated-stale-hash-000',
      roomId: room.id,
    });
    assert.strictEqual(staleConflict.success, false);
    assert.strictEqual(staleConflict.conflict, true);
    assert.strictEqual(
      await readVirtualFile(cid, 'src/api.ts'),
      'export async function getTasks() { return []; }\n'
    );

    // 3. Another authorized agent (Debugger) reads latest hash, applies surgical diff & improves Coder's file
    const improved = await collaborativeApplyDiff({
      conversationId: cid,
      filePath: 'src/api.ts',
      startLine: 1,
      endLine: 1,
      replacement: 'export async function getTasks() { return ["fixed"]; }',
      agentName: 'Debugger',
      auth: baseAuth,
      expectedBaseHash: resA.newHash!,
      roomId: room.id,
      diffSummary: 'Debugger refined getTasks return value',
    });
    assert.strictEqual(improved.success, true);
    assert.ok((await readVirtualFile(cid, 'src/api.ts'))?.includes('fixed'));

    // 4. Permission boundaries still block control-plane mutation even through collaborativeWriteFile
    await assert.rejects(
      () =>
        collaborativeWriteFile({
          conversationId: cid,
          filePath: 'architecture.md',
          content: 'malicious overwrite',
          agentName: 'Coder',
          auth: baseAuth,
          roomId: room.id,
        }),
      /control-plane artifact/i
    );

    // 5. Activity log accurately attributes each change and conflict
    const state = await getWorkspaceCollaborationState(cid);
    assert.ok(state.conflicts.length >= 1);
    assert.ok(state.recentActivities.some((a) => a.agentName === 'Coder' && a.filePath === 'src/api.ts'));
    assert.ok(state.recentActivities.some((a) => a.agentName === 'Designer' && a.filePath === 'src/ui.tsx'));
    assert.ok(state.recentActivities.some((a) => a.agentName === 'Debugger' && a.operation === 'DIFF'));
  });

  it('enforces trusted runtime identity and AGENT_DEFS permissions on meeting_room_* toolbox calls', async () => {
    const { cid, run, stageExec } = await seedActivePipelineWorkspace('tools', ['src/app.ts']);

    // Unpermitted stage (Planner) cannot invoke Coder/Debugger meeting tools
    const denied = await executeTool(
      'meeting_room_send_message',
      { content: 'Spoof attempt' },
      { conversationId: cid, pipelineRunId: run.id, stageExecutionId: stageExec.id, stageName: 'Planner' }
    );
    assert.strictEqual(denied.error, true);
    assert.ok(denied.message.includes('Authorization Exception'));

    // Authorized Coder tool call succeeds and forces authorName = 'Coder'
    const ok = await executeTool(
      'meeting_room_send_message',
      {
        content: 'Implemented app entrypoint cleanly.',
        message_type: 'STATUS_UPDATE',
        referenced_file: 'src/app.ts',
      },
      { conversationId: cid, pipelineRunId: run.id, stageExecutionId: stageExec.id, stageName: 'Coder' }
    );
    assert.strictEqual(ok.success, true);

    const msg = await prisma.meetingMessage.findUnique({ where: { id: ok.messageId } });
    assert.strictEqual(msg?.authorName, 'Coder');

    // Pipeline hook archives on COMPLETE
    await syncMeetingRoomForPipelineEvent({
      conversationId: cid,
      pipelineRunId: run.id,
      event: 'COMPLETE',
    });
    const archivedRoom = await prisma.meetingRoom.findUnique({ where: { id: ok.roomId } });
    assert.strictEqual(archivedRoom?.status, 'ARCHIVED');
  });

  it('brings ALL agents into kickoff roll-call before any discussions, and runs live Queen↔Planner + full-team discussion to record live ACCEPTED decision', async () => {
    const { cid, run } = await seedActivePipelineWorkspace('kickoff-live', ['src/index.ts']);
    const allAgentsCount = Object.keys(AGENT_DEFS).length;

    const spokenKickoffAgents: string[] = [];
    const room = await initiateKickoffMeetingRollCall({
      conversationId: cid,
      pipelineRunId: run.id,
      userPrompt: 'Build a collaborative CRM dashboard',
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        const match = sys.match(/^You are ([A-Za-z]+) \(/m);
        const agent = match ? match[1] : 'Agent';
        spokenKickoffAgents.push(agent);
        return {
          content: `${agent} ready in Meeting Room. Initial risk focus noted.`,
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.ok(room);
    assert.strictEqual(spokenKickoffAgents.length, allAgentsCount);
    const participants = await prisma.meetingParticipant.findMany({ where: { roomId: room.id } });
    assert.strictEqual(participants.length, allAgentsCount);

    const alignmentOrder: string[] = [];
    const queenRes = await runQueenDirectiveTeamDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      queenPlanMd: '### Project Name\nCRM\n### Operational Scope\nLead tracking & pipeline chart\n### Technical Constraints\nNext.js + Prisma',
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        const match = sys.match(/^You are ([A-Za-z]+) \(/m);
        const agent = match ? match[1] : 'Agent';
        alignmentOrder.push(agent);
        return {
          content: `${agent} reviewed @Queen directive: scope and constraints aligned.`,
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.ok(queenRes && 'decisionId' in queenRes);
    // Planner MUST discuss with Queen first after Queen posts its directive
    assert.strictEqual(alignmentOrder[0], 'Planner');
    // All remaining agents (Architect..Reviewer) also discussed before decision was recorded
    assert.strictEqual(queenRes.participatingAgents?.length, allAgentsCount);

    const liveDecision = await prisma.meetingDecisionRecord.findUnique({
      where: { id: queenRes.decisionId! },
    });
    assert.strictEqual(liveDecision?.status, 'ACCEPTED');
    const recordedAgents = JSON.parse(liveDecision!.participatingAgents);
    assert.strictEqual(recordedAgents.length, allAgentsCount);
  });

  it('runs pre-stage inflow Q&A and transparently calls out agent contract blunders by job profile', async () => {
    const { cid, run } = await seedActivePipelineWorkspace('inflow-blunder', ['src/app/page.tsx']);

    const inflowRes = await runInflowAuditAndDiscussion({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      inflowArtifacts: {
        'plan.md': '### Project Name\nTestApp\n### Technical Constraints\nNext.js App Router',
        'requirements.md': '### Features\n- Auth login without auth storage details',
      },
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        const match = sys.match(/^You are ([A-Za-z]+) \(/m);
        const agent = match ? match[1] : 'Agent';
        return {
          content: `${agent} inflow critique: @Planner omitted session storage constraints in requirements.md.`,
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.ok(inflowRes && inflowRes.threadId);
    assert.strictEqual(inflowRes.participatingAgents?.length, Object.keys(AGENT_DEFS).length);
    const threadMsgs = await prisma.meetingMessage.findMany({
      where: { threadId: inflowRes.threadId },
      orderBy: { createdAt: 'asc' },
    });
    // Opening announcement + incoming stage + all 10 peers + closing confirmation
    assert.ok(threadMsgs.length >= Object.keys(AGENT_DEFS).length + 2);
    assert.ok(threadMsgs.some((m) => m.authorName === 'Architect'));
    assert.ok(threadMsgs.some((m) => m.authorName === 'Security'));
    assert.ok(threadMsgs.some((m) => m.authorName === 'Tester'));

    const blunder = await reportAgentBlunderInMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      offendingStage: 'Architect',
      attempt: 1,
      validationErrors: ['Architecture Contract Error: File "src/styles/globals.css" from Project Folder Structure is not claimed by any module.'],
      deterministicFixes: ['Assigned unclaimed file "src/styles/globals.css" to module "Frontend Application"'],
    });

    assert.ok(blunder?.messageId);
    const blunderMsg = await prisma.meetingMessage.findUnique({ where: { id: blunder.messageId } });
    assert.strictEqual(blunderMsg?.authorName, 'Reviewer');
    assert.strictEqual(blunderMsg?.messageType, 'CHALLENGE');
    assert.ok(blunderMsg?.content.includes('@Architect failed contract validation'));
    assert.ok(blunderMsg?.content.includes('src/styles/globals.css'));
  });

  it('enforces collective reasoning (no-repeat prior thread context), decision convergence, and execution accountability', async () => {
    const { cid, run } = await seedActivePipelineWorkspace('three-caps', ['src/auth.ts']);
    const room = await getOrCreateMeetingRoom({ conversationId: cid, pipelineRunId: run.id, stageName: 'Architect' });
    const thread = await createMeetingThread({
      roomId: room.id,
      topic: 'auth-convergence',
      title: 'Auth Token Strategy',
      category: 'security',
      createdBy: 'Architect',
    });

    await postMeetingMessage({
      roomId: room.id,
      threadId: thread.id,
      authorName: 'Architect',
      authorType: 'AGENT',
      content: 'Propose stateless JWT in HttpOnly cookies.',
    });

    let seenPriorPoints = false;
    await triggerAgentCollaborationTurn({
      roomId: room.id,
      agentName: 'Security',
      threadId: thread.id,
      promptFocus: 'Build on Architect proposal',
      inferenceTurnFn: async (messages) => {
        const user = messages.find((m) => m.role === 'user')?.content || '';
        seenPriorPoints =
          user.includes('PRIOR TEAMMATE POINTS IN THIS THREAD') &&
          user.includes('stateless JWT in HttpOnly cookies');
        return {
          content:
            'Building on @Architect cookie point: add CSRF token.\nDECISION_PROPOSAL: Auth Cookies + CSRF | Use HttpOnly JWT cookies with CSRF check',
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });
    assert.strictEqual(seenPriorPoints, true);

    // 2. Decision Convergence
    const conv = await convergeThreadDisagreements({
      roomId: room.id,
      threadId: thread.id,
      leadAgent: 'Architect',
      participatingAgents: ['Architect', 'Security'],
    });
    assert.strictEqual(conv.convergedCount, 1);

    const updatedThread = await prisma.meetingThread.findUnique({ where: { id: thread.id } });
    assert.strictEqual(updatedThread?.status, 'RESOLVED');

    // 3. Execution Accountability
    await prisma.virtualFile.create({
      data: { conversationId: cid, filePath: 'src/auth.ts', content: 'export const auth = true;' },
    });
    const acc = await verifyDecisionImplementationAccountability({
      conversationId: cid,
      stageName: 'Tester',
      verificationPassed: true,
      evidenceSummary: 'All auth unit tests passed.',
    });
    assert.ok(acc && acc.checkedDecisions >= 1);
    const accMsg = await prisma.meetingMessage.findUnique({ where: { id: acc.messageId! } });
    assert.ok(accMsg?.content.includes('Execution Accountability Report (Tester)'));
    assert.ok(accMsg?.content.includes('Auth Cookies + CSRF'));

    // 4. Explicit pre-code "No issues found — writing code now." announcement even with zero issues
    const preCode = await confirmPreCodeInMeetingRoom({
      conversationId: cid,
      pipelineRunId: run.id,
      targetFile: 'src/app/page.tsx',
      agentName: 'Coder',
    });
    assert.ok(preCode?.messageId);
    assert.strictEqual(preCode?.issuesFound, 0);
    const preCodeMsg = await prisma.meetingMessage.findUnique({ where: { id: preCode.messageId } });
    assert.ok(preCodeMsg?.content.includes('No issues found — writing code now.'));
  });
});
