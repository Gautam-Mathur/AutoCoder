import { NextRequest, NextResponse } from 'next/server';
import { fetch as undiciFetch } from 'undici';
import { getLLMConfig, directAgent } from '@/lib/agents/inference';
import { resolveProviderHealth } from '@/lib/agents/provider-health';
import { AGENT_DEFS } from '@/lib/agents/ruflo/agents';
import { resolveAgentModelRoute } from '@/lib/agents/ruflo/runtime/model-router';
import { isOllamaModelInstalled } from '@/lib/agents/ruflo/runtime/model-runtime';
import { recoverStalledActivePipelines } from '@/lib/agents/ruflo/orchestrator';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request?: NextRequest) {
  void recoverStalledActivePipelines().catch(() => {});
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '*';
  process.env.no_proxy = '*';

  const config = await getLLMConfig();
  const verifyRemote = request?.nextUrl?.searchParams?.get('verify') === 'true';

  const health = await resolveProviderHealth(config, {
    verifyRemote,
    fetchImpl: (input, init) => undiciFetch(input, init as Parameters<typeof undiciFetch>[1]),
    dispatcher: directAgent,
    timeoutMs: 3000,
  });

  // Calculate real latency stats from AgentOutput table
  const modelStats: Record<string, { ttft: string; tps: string; avgDurationMs: number; runs: number }> = {};

  try {
    const outputs = await prisma.agentOutput.findMany({
      where: {
        executionTime: { gt: 0 }, // Only real runs
      },
    });

    // Group by model
    const groups: Record<string, { totalTime: number; totalTokens: number; count: number }> = {};
    outputs.forEach((o: { model?: string | null; executionTime: number; tokenUsage: number }) => {
      // Normalize model name (e.g. remove "ollama/" prefix if any)
      const modelName = (o.model || 'unknown').replace('ollama/', '');
      if (!groups[modelName]) {
        groups[modelName] = { totalTime: 0, totalTokens: 0, count: 0 };
      }
      groups[modelName].totalTime += o.executionTime;
      groups[modelName].totalTokens += o.tokenUsage;
      groups[modelName].count++;
    });

    Object.keys(groups).forEach((modelName) => {
      const g = groups[modelName];
      const avgDuration = g.totalTime / g.count;
      const avgTps = g.totalTime > 0 ? g.totalTokens / (g.totalTime / 1000) : 0;
      const estimatedTtft = Math.max(500, Math.min(3500, Math.round(avgDuration * 0.05)));

      modelStats[modelName] = {
        ttft: `${estimatedTtft}ms`,
        tps: avgTps.toFixed(1),
        avgDurationMs: Math.round(avgDuration),
        runs: g.count,
      };
    });
  } catch (dbErr) {
    console.error('Failed to query database for latency stats:', dbErr);
  }

  const agentModels: Record<
    string,
    {
      agentName: string;
      modelTier: string | null;
      modelTag: string;
      provider: string;
      deterministicOnly: boolean;
      temperature: number;
      maxTokens: number;
      isInstalled: boolean;
    }
  > = {};

  const tierRoutingEnabled = config.provider === 'ollama' && config.tierRoutingEnabled !== false;
  const tierModels = tierRoutingEnabled
    ? {
        '7B': config.ollamaModel7b,
        '14B': config.ollamaModel14b,
        '30B': config.ollamaModel30b,
      }
    : undefined;

  for (const [agentName, def] of Object.entries(AGENT_DEFS)) {
    try {
      const route = resolveAgentModelRoute({
        agentName,
        provider: health.provider,
        configuredModel: health.model,
        tierModels,
        enableTierRouting: tierRoutingEnabled,
      });
      agentModels[agentName] = {
        agentName,
        modelTier: route.modelTier,
        modelTag: route.modelTag,
        provider: route.provider,
        deterministicOnly: route.deterministicOnly,
        temperature: def.temperature,
        maxTokens: def.maxTokens,
        isInstalled:
          route.deterministicOnly ||
          health.provider !== 'ollama' ||
          isOllamaModelInstalled(route.modelTag, health.models),
      };
    } catch {
      agentModels[agentName] = {
        agentName,
        modelTier: def.modelTier ?? null,
        modelTag: health.model || 'unconfigured',
        provider: health.provider,
        deterministicOnly: def.modelTier === null,
        temperature: def.temperature,
        maxTokens: def.maxTokens,
        isInstalled: false,
      };
    }
  }

  return NextResponse.json({
    connected: health.connected,
    providerConnected: health.connected,
    ollamaConnected: health.ollamaConnected,
    provider: health.provider,
    host: health.host,
    model: health.model,
    models: health.models,
    reason: health.reason,
    modelStats,
    agentModels,
  });
}
