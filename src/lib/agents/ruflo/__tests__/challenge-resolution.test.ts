import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { validateArchitectureArtifact } from '../spec-contract';
import {
  extractStructuredChallenge,
  recordCorrectionAndRevalidation,
  runChallengeResolutionCycle,
} from '../meeting-room';

describe('Challenge-Driven Collaborative Resolution Engine', () => {
  const createdConvIds: string[] = [];

  async function seedConv(suffix: string) {
    const cid = `chal-test-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `Challenge ${suffix}`,
        originalPrompt: 'Build a CRM dashboard with server authentication',
        status: 'Active',
        currentStage: 'Architect',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'Architect',
        attempt: 1,
      },
    });
    return { cid, run };
  }

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.challengeResolution.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('Section 9 Acceptance Criteria: resolves authentication contradiction collaboratively, revises architecture.md, revalidates & resumes', async () => {
    const { cid, run } = await seedConv('auth-contradiction');

    const planMd = `### Project Name\nCRM\n### Technical Constraints\n- Authentication: Server authentication = required (JWT + HttpOnly cookies)`;
    const reqsMd = `### Functional Requirements\n- FR-001: Users must sign in via server authentication before accessing CRM data.`;
    const badArchMd = `### Tech Stack
- **Frontend**: React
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

**Frontend Application**
- Responsibility: Renders UI
- Owned Files: src/app/page.tsx
- Depends On: API Module
- Supports Features: FR-001

**API Module**
- Responsibility: Handles API routes
- Owned Files: src/app/api/route.ts
- Depends On: Data Access Module
- Supports Features: FR-001

**Data Access Module**
- Responsibility: Database access
- Owned Files: src/lib/prisma.ts
- Depends On: None
- Supports Features: FR-001

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: src/app/page.tsx`;

    const structured = extractStructuredChallenge({
      stageName: 'Architect',
      validationErrors: [
        'Authentication contradiction: architecture.md sets Authentication: None while plan.md & requirements.md mandate server authentication.',
      ],
      upstreamArtifacts: { 'plan.md': planMd, 'requirements.md': reqsMd },
      candidateContent: badArchMd,
    });
    assert.ok(structured.conflictingValues['architecture.md']?.includes('None'));

    const cycle = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      challengerAgent: 'Reviewer',
      validationErrors: [
        'Authentication contradiction: architecture.md sets Authentication: None while plan.md & requirements.md mandate server authentication.',
      ],
      candidateContent: badArchMd,
      upstreamArtifacts: { 'plan.md': planMd, 'requirements.md': reqsMd },
      originalObjective: 'Build a CRM dashboard with server authentication',
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.startsWith('You are Queen,')) {
          return {
            content: JSON.stringify({
              determination: 'FIX_STAGE_ARTIFACT',
              rationale: 'plan.md and requirements.md match user request requiring server auth; architecture.md is wrong.',
              correctionDirective: 'Update architecture.md Tech Stack Authentication to JWT Server Auth and add src/lib/auth.ts.',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }
        if (sys.includes('You are Architect (')) {
          return {
            content: JSON.stringify({
              disagreesWithPrior: false,
              response: 'Acknowledged omission; initially omitted auth to simplify scaffold. Will add JWT auth module.',
              evidence: 'Checked plan.md constraint Authentication = required',
              recommendedDetermination: 'FIX_STAGE_ARTIFACT',
              correctionStep: 'Set Authentication: JWT and claim auth module files.',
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
            disagreesWithPrior: sys.includes('You are Security ('),
            response: 'Server authentication is mandatory per user objective & FR-001.',
            evidence: 'Verified FR-001 and plan.md',
            recommendedDetermination: 'FIX_STAGE_ARTIFACT',
            correctionStep: 'Include JWT auth middleware & token validation.',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(cycle.allowRetry, true);
    assert.strictEqual(cycle.lifecycleState, 'CORRECTION');
    assert.strictEqual(cycle.queenDetermination, 'FIX_STAGE_ARTIFACT');
    assert.ok(cycle.decisionId);
    assert.ok(cycle.emittedEvents.includes('CHALLENGE_RAISED'));
    assert.ok(cycle.emittedEvents.includes('INCIDENT_OPENED'));
    assert.ok(cycle.emittedEvents.includes('INVESTIGATION_STARTED'));
    assert.ok(cycle.emittedEvents.includes('AGENT_RESPONSE'));
    assert.ok(cycle.emittedEvents.includes('AGENT_DISAGREEMENT'));
    assert.ok(cycle.emittedEvents.includes('EVIDENCE_SUBMITTED'));
    assert.ok(cycle.emittedEvents.includes('DECISION_REQUESTED'));
    assert.ok(cycle.emittedEvents.includes('DECISION_RECORDED'));
    assert.ok(cycle.emittedEvents.includes('CORRECTION_REQUESTED'));
    assert.ok(cycle.participatingAgents.includes('Planner'));
    assert.ok(cycle.participatingAgents.includes('Security'));
    assert.ok(cycle.participatingAgents.includes('Reviewer'));

    // Architect actually revises architecture.md and revalidates cleanly
    const fixedArchMd = badArchMd.replace('**Authentication**: None', '**Authentication**: JWT');
    const revalCheck = validateArchitectureArtifact(fixedArchMd);
    assert.strictEqual(revalCheck.valid, true);

    const finalRes = await recordCorrectionAndRevalidation({
      resolutionId: cycle.resolutionId,
      conversationId: cid,
      stageName: 'Architect',
      revisedContent: fixedArchMd,
      passed: revalCheck.valid,
    });

    assert.strictEqual(finalRes.artifactChanged, true);
    assert.strictEqual(finalRes.lifecycleState, 'RESUMPTION');
    assert.ok(finalRes.emittedEvents.includes('ARTIFACT_REVISED'));
    assert.ok(finalRes.emittedEvents.includes('VALIDATION_STARTED'));
    assert.ok(finalRes.emittedEvents.includes('VALIDATION_PASSED'));
    assert.ok(finalRes.emittedEvents.includes('INCIDENT_RESOLVED'));
  });

  it('prevents duplicate unchanged retries and preserves persistent retry counter across pipeline resumption', async () => {
    const { cid, run } = await seedConv('dedup-persist');
    const sameErrors = ['Architecture Contract Error: Authentication contradiction'];
    const unchangedArtifact = '### Tech Stack\n- **Authentication**: None';

    // Attempt 1
    const first = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: sameErrors,
      candidateContent: unchangedArtifact,
      maxRetries: 3,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(first.allowRetry, true);
    assert.strictEqual(first.persistentRetryCount, 1);

    // Attempt 2 with exact same unchanged artifact -> blocked immediately as HALTED_DUPLICATE!
    const second = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: sameErrors,
      candidateContent: unchangedArtifact,
      maxRetries: 3,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(second.allowRetry, false);
    assert.strictEqual(second.duplicateBlocked, true);
    assert.strictEqual(second.lifecycleState, 'HALTED_DUPLICATE');
    assert.strictEqual(second.persistentRetryCount, 2, 'Retry counter persists in DB rather than resetting');
  });

  it('halts retry and requests human clarification when contradiction is genuinely ambiguous (Determination C)', async () => {
    const { cid, run } = await seedConv('ambiguous');

    const cycle = await runChallengeResolutionCycle({
      conversationId: cid,
      pipelineRunId: run.id,
      stageName: 'Architect',
      validationErrors: ['Ambiguous contradiction between public anonymous access and admin-only API'],
      candidateContent: '### Tech Stack\n- **Authentication**: None',
      maxRetries: 3,
      inferenceTurnFn: async (messages) => {
        if (messages[0].content.startsWith('You are Queen,')) {
          return {
            content: JSON.stringify({
              determination: 'AMBIGUOUS_NEED_HUMAN',
              rationale: 'User prompt says no login screen, but requirements mention admin API key.',
              correctionDirective: 'Ask human whether API endpoints need authentication.',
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
            disagreesWithPrior: false,
            response: 'Intent is genuinely ambiguous across sources.',
            evidence: 'Prompt vs FR-004 conflict',
            recommendedDetermination: 'AMBIGUOUS_NEED_HUMAN',
            correctionStep: 'Escalate to human.',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(cycle.allowRetry, false);
    assert.strictEqual(cycle.requiresHumanClarification, true);
    assert.strictEqual(cycle.queenDetermination, 'AMBIGUOUS_NEED_HUMAN');
    assert.strictEqual(cycle.lifecycleState, 'HUMAN_CLARIFICATION_REQUIRED');
  });
});
