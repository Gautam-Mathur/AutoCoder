import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import {
  getRelevantMeetingContext,
  reopenDeliberationOnFinding,
  runContinuousDeliberativeConsensus,
} from '../meeting-room';

describe('Continuous Deliberative Consensus (CDC) — Queen-Led Multi-Agent Intelligence', () => {
  const createdConvIds: string[] = [];

  async function seedConv(suffix: string) {
    const cid = `cdc-test-${suffix}-${Date.now()}`;
    createdConvIds.push(cid);
    await prisma.conversation.create({
      data: {
        id: cid,
        title: `CDC ${suffix}`,
        originalPrompt: 'Build a secure Next.js multi-tenant API',
        status: 'Active',
        currentStage: 'Queen',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: cid,
        state: 'RUNNING',
        currentStage: 'Queen',
        attempt: 1,
      },
    });
    return { cid, run };
  }

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.deliberationState.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.meetingRoom.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  it('supports multi-round deliberation, repeated agent turns, position revision, Queen reconsideration, and 8-part Final Output', async () => {
    const { cid, run } = await seedConv('iterative');
    let architectCalls = 0;
    let queenCalls = 0;

    const result = await runContinuousDeliberativeConsensus({
      conversationId: cid,
      pipelineRunId: run.id,
      topic: 'auth-gateway-cdc',
      topicTitle: 'Authentication Boundary Architecture',
      originalObjective: 'Build a secure Next.js multi-tenant API with tenant isolation',
      initialProposalContext: 'Initial plan places auth inside Next.js API gateway.',
      seedAgents: ['Architect', 'Security'],
      referencedFiles: ['src/app/api/route.ts'],
      maxRounds: 4,
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;

        if (sys.startsWith('You are Queen,')) {
          queenCalls++;
          if (queenCalls === 1) {
            // Round 1: Security challenged Architect; Queen refuses premature closure and targets Architect again
            return {
              content: JSON.stringify({
                action: 'CONTINUE',
                updatedInterpretation: 'Multi-tenant API requiring strict per-tenant token verification in middleware',
                assessmentReason: 'Security raised unresolved tenant-isolation risk on Architect proposal.',
                criteria: {
                  objectiveAlignment: true,
                  technicalCoherence: true,
                  feasibility: true,
                  qualityAndSafety: false,
                  reasonedAgreement: false,
                },
                nextAgents: ['Architect'],
                nextDirective: 'Address @Security tenant isolation objection or revise your middleware design.',
              }),
              toolCalls: [],
              iterations: 1,
              provider: 'ollama',
              model: 'mock',
              durationMs: 1,
            } as any;
          }
          // Round 2: Architect revised position & resolved disagreement -> Queen Gate A-E passes
          return {
            content: JSON.stringify({
              action: 'CONCLUDE',
              updatedInterpretation: 'Multi-tenant API requiring strict per-tenant token verification in middleware',
              assessmentReason: 'All 5 Decision Gate criteria satisfied after Architect revised position.',
              criteria: {
                objectiveAlignment: true,
                technicalCoherence: true,
                feasibility: true,
                qualityAndSafety: true,
                reasonedAgreement: true,
              },
              resolvedDisagreementIds: ['D1'],
              rejectedAlternatives: [{ proposal: 'Separate Auth Microservice', reason: 'Unnecessary operational hop latency' }],
              finalOutcome: {
                decision: 'Use isolated JWT middleware with explicit tenantId enforcement inside Next.js API boundary',
                interpretation: 'Multi-tenant API requiring strict per-tenant token verification',
                rationale: 'Meets tenant isolation safety while avoiding microservice network overhead',
                collectiveContributions: [
                  'Security exposed tenant-claim spoof risk in initial draft',
                  'Architect revised design to verify tenantId claim inside isolated middleware',
                ],
                rejectedAlternatives: [{ proposal: 'Separate Auth Microservice', reason: 'Unnecessary operational hop latency' }],
                unresolvedRisks: ['Ensure key rotation runbook is documented'],
                implementationPlan: ['Planner splits tenant middleware task', 'System updates API spec', 'Coder implements middleware'],
                validationCriteria: ['Security AST & cross-tenant access tests pass'],
              },
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }

        if (sys.includes('You are Architect (')) {
          architectCalls++;
          if (architectCalls === 1) {
            return {
              content: JSON.stringify({
                message: 'Keep auth checks lightweight inside route handlers without centralized middleware.',
                directedTo: 'Queen',
                stance: 'PROPOSE',
                epistemicType: 'ASSUMPTION',
              }),
              toolCalls: [],
              iterations: 1,
              provider: 'ollama',
              model: 'mock',
              durationMs: 1,
            } as any;
          }
          // Repeated turn in Round 2: Architect revises position!
          return {
            content: JSON.stringify({
              message: 'Acknowledging @Security risk: revising to centralized isolated middleware with strict tenantId claim validation.',
              directedTo: 'Security',
              stance: 'REVISE_POSITION',
              epistemicType: 'TECHNICAL_REASONING',
              revisedFrom: 'Route-local auth checks',
              revisedTo: 'Isolated middleware verifying JWT + tenantId',
              revisionReason: 'Eliminates inconsistent tenant checks across handlers',
              resolvedDisagreementId: 'D1',
            }),
            toolCalls: [],
            iterations: 1,
            provider: 'ollama',
            model: 'mock',
            durationMs: 1,
          } as any;
        }

        // Security challenges Architect in Round 1
        return {
          content: JSON.stringify({
            message: 'Challenge @Architect: decentralized route checks risk tenant-isolation bypasses if any handler forgets verification.',
            directedTo: 'Architect',
            stance: 'CHALLENGE',
            epistemicType: 'TECHNICAL_REASONING',
            newDisagreement: 'Decentralized auth checks risk tenant isolation bypass',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(result.status, 'CONCLUDED');
    assert.strictEqual(result.roundsExecuted, 2);
    assert.strictEqual(architectCalls, 2, 'Architect must participate repeatedly across rounds');
    assert.ok(result.finalOutcome?.decision.includes('tenantId'));

    const persisted = await prisma.deliberationState.findUnique({ where: { id: result.deliberationId } });
    assert.strictEqual(persisted?.status, 'CONCLUDED');
    const posChanges = JSON.parse(persisted!.positionChangesJson);
    assert.strictEqual(posChanges.length, 1);
    assert.strictEqual(posChanges[0].agent, 'Architect');

    // Downstream context retrieval surfaces Queen's structured CDC decision & interpretation
    const ctx = await getRelevantMeetingContext({ conversationId: cid });
    assert.ok(ctx.includes('Continuous Deliberative Consensus State'));
    assert.ok(ctx.includes('Use isolated JWT middleware'));
  });

  it('blocks premature convergence when Queen Gate criteria A-E are false and reopens cleanly on implementation defect', async () => {
    const { cid, run } = await seedConv('gate-reopen');

    const blocked = await runContinuousDeliberativeConsensus({
      conversationId: cid,
      pipelineRunId: run.id,
      topic: 'unsafe-approval',
      topicTitle: 'Unsafe Proposal Check',
      originalObjective: 'Build compliant payment service',
      initialProposalContext: 'Draft payment flow',
      seedAgents: ['Security'],
      maxRounds: 2,
      inferenceTurnFn: async (messages) => {
        const sys = messages[0].content;
        if (sys.startsWith('You are Queen,')) {
          // Queen tries to return CONCLUDE despite qualityAndSafety: false -> Engine MUST reject premature conclude!
          return {
            content: JSON.stringify({
              action: 'CONCLUDE',
              assessmentReason: 'Attempting early closure despite safety failure',
              criteria: {
                objectiveAlignment: true,
                technicalCoherence: true,
                feasibility: true,
                qualityAndSafety: false,
                reasonedAgreement: true,
              },
              nextAgents: ['Security'],
              nextDirective: 'Verify PCI compliance boundary',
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
            message: 'Security requires webhook HMAC verification before approval.',
            directedTo: 'Queen',
            stance: 'CHALLENGE',
            epistemicType: 'VERIFIED_FACT',
          }),
          toolCalls: [],
          iterations: 1,
          provider: 'ollama',
          model: 'mock',
          durationMs: 1,
        } as any;
      },
    });

    assert.strictEqual(blocked.status, 'NEEDS_CLARIFICATION', 'Must fail closed at budget limit rather than auto-accepting failed Gate A-E');
    assert.strictEqual(blocked.roundsExecuted, 2);

    // Reopen on implementation defect (Section 8)
    const reopened = await reopenDeliberationOnFinding({
      conversationId: cid,
      findingSource: 'Tester',
      reason: 'Webhook signature check failed integration test',
      affectedFiles: ['src/app/api/webhook/route.ts'],
    });
    assert.strictEqual(reopened?.status, 'REOPENED');
    const dis = JSON.parse(reopened!.disagreementsJson);
    assert.ok(dis.some((d: any) => d.issue.includes('Webhook signature check failed')));
  });
});
