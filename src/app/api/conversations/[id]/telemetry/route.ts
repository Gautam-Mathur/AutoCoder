import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { verifyConversationOwnership } from '@/lib/auth';
import { getTierAGrantAuditLog } from '@/lib/agents/ruflo/workspace-policy';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const auth = await verifyConversationOwnership(request, id);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    // Fetch all outputs for the conversation
    const outputs = await prisma.agentOutput.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
    });

    // Fetch all history logs to extract in-progress stats
    const history = await prisma.executionHistory.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
    });

    // 1. Calculate Agent Token Usage, Latency, and Frequency
    const tokenUsageMap: Record<string, number> = {};
    const latencyHistory: Array<{ stage: string; timeMs: number }> = [];
    const frequencyMap: Record<string, number> = {};

    history.forEach((h: any) => {
      const logMsg = h.logs || '';
      if (logMsg.trim().startsWith('{') && logMsg.includes('"telemetryType":"rich_step_log"')) {
        try {
          const parsed = JSON.parse(logMsg);
          const stage = parsed.executionMemory?.stage || h.stage;
          if (stage && stage !== 'System' && stage !== 'Unknown') {
            frequencyMap[stage] = (frequencyMap[stage] || 0) + 1;
            if (parsed.orchestration?.durationMs) {
              latencyHistory.push({
                stage,
                timeMs: parsed.orchestration.durationMs,
              });
            }
            const inputLen = (parsed.inflow?.systemInstructions?.length || 0) + (parsed.inflow?.userContent?.length || 0);
            const outputLen = parsed.thought?.length || 0;
            const estTokens = Math.round((inputLen + outputLen) / 4);
            tokenUsageMap[stage] = (tokenUsageMap[stage] || 0) + estTokens;
          }
          return;
        } catch (e) {
          // fallback
        }
      }

      const match = logMsg.match(/(?:Estimated tokens:|Tokens generated: ~)\s*(\d+)/i);
      if (match) {
        const val = parseInt(match[1]);
        if (h.stage !== 'System' && h.stage !== 'Unknown') {
          tokenUsageMap[h.stage] = (tokenUsageMap[h.stage] || 0) + val;
        }
      }

      const lMatch = logMsg.match(/in (\d+)ms/i);
      if (lMatch) {
        latencyHistory.push({
          stage: h.stage,
          timeMs: parseInt(lMatch[1]),
        });
      }

      if (logMsg.includes('started (Attempt') || logMsg.includes('loop started')) {
        frequencyMap[h.stage] = (frequencyMap[h.stage] || 0) + 1;
      }
    });

    // Seed from outputs (successful states)
    outputs.forEach((out: any) => {
      const tokens = out.tokenUsage || 0;
      if (!tokenUsageMap[out.agentName]) {
        tokenUsageMap[out.agentName] = tokens;
      }
      if (latencyHistory.length === 0) {
        latencyHistory.push({
          stage: out.stage,
          timeMs: out.executionTime || 0,
        });
      }
      if (Object.keys(frequencyMap).length === 0) {
        frequencyMap[out.agentName] = (frequencyMap[out.agentName] || 0) + 1;
      }
    });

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
