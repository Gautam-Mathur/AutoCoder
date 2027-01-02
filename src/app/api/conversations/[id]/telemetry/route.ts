/**
 * @file src/app/api/conversations/[id]/telemetry/route.ts
 * @description API route (`GET /api/conversations/[id]/telemetry`) aggregating
 * per-conversation token usage, stage latencies, invocation frequencies, active
 * `PipelineRun` / `StageExecution` states, non-streaming `PipelineEvent` logs,
 * and RAID+ prompt/acceptance/scope-grant audit telemetry.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { verifyConversationOwnership } from '@/lib/auth';
import { getTierAGrantAuditLog } from '@/lib/agents/ruflo/workspace-policy';

/**
 * Forces dynamic rendering so telemetry reflects live execution metrics.
 */
export const dynamic = 'force-dynamic';

/**
 * Aggregates execution telemetry, stage progress, and RAID+ audit events for
 * conversation `id`.
 *
 * @param request - Incoming Next.js GET request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON telemetry payload or an error response.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Verify caller owns the requested conversation.
    const { id } = await context.params;
    const auth = await verifyConversationOwnership(request, id);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    // Fetch history logs and stage executions in parallel
    const [history, stageExecs] = await Promise.all([
      prisma.executionHistory.findMany({
        where: { conversationId: id },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.stageExecution.findMany({
        where: { conversationId: id },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    // 1. Calculate Agent Token Usage, Latency, and Frequency
    const tokenUsageMap: Record<string, number> = {};
    const latencyHistory: Array<{ stage: string; timeMs: number }> = [];
    const frequencyMap: Record<string, number> = {};

    history.forEach((h: any) => {
      const logMsg = h.logs || '';
      // Prefer structured JSON telemetry logs (`rich_step_log`) when available.
      if (logMsg.trim().startsWith('{') && logMsg.includes('"telemetryType":"rich_step_log"')) {
        try {
          const parsed = JSON.parse(logMsg);
          const stage = parsed.executionMemory?.stage || h.stage;
          if (stage && stage !== 'Unknown' && stage !== 'Pipeline') {
            frequencyMap[stage] = (frequencyMap[stage] || 0) + 1;
            if (parsed.orchestration?.durationMs) {
              latencyHistory.push({
                stage,
                timeMs: parsed.orchestration.durationMs,
              });
            }
            // Approximate token count from character length (~4 chars/token) across prompt & response.
            const inputLen = (parsed.inflow?.systemInstructions?.length || 0) + (parsed.inflow?.userContent?.length || 0);
            const outputLen = (parsed.outflow?.content?.length ?? parsed.thought?.length ?? 0);
            const estTokens = Math.round((inputLen + outputLen) / 4);
            tokenUsageMap[stage] = (tokenUsageMap[stage] || 0) + estTokens;
          }
          return;
        } catch (e) {
          // fallback
        }
      }

      // Regex fallback for plain-text token usage log lines.
      const match = logMsg.match(/(?:Estimated tokens:|Tokens generated: ~)\s*(\d+)/i);
      if (match) {
        const val = parseInt(match[1]);
        if (h.stage !== 'Unknown' && h.stage !== 'Pipeline') {
          tokenUsageMap[h.stage] = (tokenUsageMap[h.stage] || 0) + val;
        }
      }

      // Regex fallback for plain-text latency log lines.
      const lMatch = logMsg.match(/in (\d+)ms/i);
      if (lMatch) {
        latencyHistory.push({
          stage: h.stage,
          timeMs: parseInt(lMatch[1]),
        });
      }

      // Count stage invocations from attempt/loop start markers.
      if (logMsg.includes('started (Attempt') || logMsg.includes('loop started')) {
        frequencyMap[h.stage] = (frequencyMap[h.stage] || 0) + 1;
      }
    });

    // Fallback seed from StageExecution durations when history logs had no structured frequency entries
    if (Object.keys(frequencyMap).length === 0) {
      stageExecs.forEach((se: any) => {
        frequencyMap[se.stageName] = (frequencyMap[se.stageName] || 0) + 1;
        if (se.startedAt && se.completedAt && latencyHistory.length === 0) {
          latencyHistory.push({
            stage: se.stageName,
            timeMs: Math.max(0, new Date(se.completedAt).getTime() - new Date(se.startedAt).getTime()),
          });
        }
      });
    }

    // Compute aggregate token total and per-agent percentage share.
    let totalTokens = 0;
    Object.keys(tokenUsageMap).forEach((k) => {
      totalTokens += tokenUsageMap[k];
    });

    const tokenUsage = Object.keys(tokenUsageMap).map((name) => ({
      name,
      tokens: tokenUsageMap[name],
      percentage: totalTokens > 0 ? Math.round((tokenUsageMap[name] / totalTokens) * 100) : 0,
    }));

    const avgLatency = latencyHistory.length > 0 
      ? Math.round(latencyHistory.reduce((sum, item) => sum + item.timeMs, 0) / latencyHistory.length)
      : 0;

    const toolFrequency = Object.keys(frequencyMap).map((name) => ({
      tool: name,
      count: frequencyMap[name],
    }));

    // Fetch RAID+ audit events, latest pipeline run metadata, and recent non-stream pipeline events in parallel.
    const [raidEvents, latestRun, allPipelineEvents] = await Promise.all([
      prisma.pipelineEvent
        .findMany({
          where: {
            conversationId: id,
            eventType: { in: ['RAID_PROMPT_COMPOSED', 'RAID_ACCEPTANCE_EVALUATED'] },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        })
        .catch(() => []),
      prisma.pipelineRun
        .findFirst({
          where: { conversationId: id },
          orderBy: { createdAt: 'desc' },
          select: { id: true, state: true, currentStage: true, attempt: true, updatedAt: true },
        })
        .catch(() => null),
      prisma.pipelineEvent
        .findMany({
          where: {
            conversationId: id,
            eventType: { not: 'AGENT_STREAM_PROGRESS' },
          },
          orderBy: { createdAt: 'desc' },
          take: 80,
        })
        .catch(() => []),
    ]);

    // Load stage execution timeline rows for the latest pipeline run if present.
    const stageExecutions = latestRun
      ? await prisma.stageExecution
          .findMany({
            where: { pipelineRunId: latestRun.id },
            orderBy: { startedAt: 'asc' },
            select: {
              id: true,
              stageName: true,
              attempt: true,
              state: true,
              startedAt: true,
              completedAt: true,
            },
          })
          .catch(() => [])
      : [];

    /**
     * Safely parses JSON event payload strings, returning `{}` on empty or malformed payloads.
     */
    const parsePayload = (raw: string | null | undefined) => {
      try {
        return raw ? JSON.parse(raw) : {};
      } catch {
        return {};
      }
    };

    const promptEvents = raidEvents
      .filter((e) => e.eventType === 'RAID_PROMPT_COMPOSED')
      .map((e) => ({
        id: e.id,
        stageName: e.stageName,
        createdAt: e.createdAt,
        ...parsePayload(e.payload),
      }));

    const acceptanceEvents = raidEvents
      .filter((e) => e.eventType === 'RAID_ACCEPTANCE_EVALUATED')
      .map((e) => ({
        id: e.id,
        stageName: e.stageName,
        createdAt: e.createdAt,
        ...parsePayload(e.payload),
      }));

    // Retrieve in-memory Tier-A workspace scope grant audit entries for the active run.
    const scopeGrants = latestRun ? getTierAGrantAuditLog(id, latestRun.id) : [];

    return NextResponse.json({
      totalTokens,
      avgLatency,
      tokenUsage,
      latencyHistory,
      toolFrequency,
      activeRun: latestRun,
      stageExecutions,
      pipelineEvents: allPipelineEvents.map((e) => ({
        id: e.id,
        sequence: e.sequence,
        eventType: e.eventType,
        stageName: e.stageName,
        payload: parsePayload(e.payload),
        createdAt: e.createdAt,
      })),
      raidPlus: {
        promptEvents,
        acceptanceEvents,
        scopeGrants,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
