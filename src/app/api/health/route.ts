/**
 * @file src/app/api/health/route.ts
 * @description API route (`GET /api/health`) reporting LLM provider connectivity,
 * aggregated historical model latency/throughput statistics from `AgentOutput`,
 * and per-agent model routing & local Ollama installation status. Also triggers
 * background recovery of any stalled active pipelines.
 */

import { NextRequest, NextResponse } from 'next/server';
import { fetch as undiciFetch } from 'undici';
import { getLLMConfig, directAgent } from '@/lib/agents/inference';
import { resolveProviderHealth } from '@/lib/agents/provider-health';
import { AGENT_DEFS } from '@/lib/agents/ruflo/agents';
import { resolveAgentModelRoute } from '@/lib/agents/ruflo/runtime/model-router';
import { isOllamaModelInstalled } from '@/lib/agents/ruflo/runtime/model-runtime';
import { recoverStalledActivePipelines } from '@/lib/agents/ruflo/pipeline-recovery';
import { prisma } from '@/lib/db';

/**
 * Forces dynamic evaluation so health and model stats are never statically cached.
 */
export const dynamic = 'force-dynamic';

/**
 * Disables incremental static regeneration caching.
 */
export const revalidate = 0;

/**
 * Evaluates configured LLM provider health (with optional `?verify=true` remote
 * probe), aggregates historical model latency/TPS metrics, and resolves the
 * effective model route and installation state for every pipeline agent.
 *
 * @param request - Optional incoming Next.js GET request.
 * @returns JSON health, `modelStats`, and `agentModels` status payload.
 */
export async function GET(request?: NextRequest) {
  // Kick off non-blocking recovery for any active pipelines whose worker lease lapsed.
  void recoverStalledActivePipelines().catch(() => {});
  // Clear proxy env vars and bypass proxy so local Ollama/LLM probes connect directly.
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '*';
  process.env.no_proxy = '*';

  const config = await getLLMConfig();
  const verifyRemote = request?.nextUrl?.searchParams?.get('verify') === 'true';

  // Probe the active LLM provider (Ollama, OpenAI, or Anthropic) within a 3s timeout.
  const health = await resolveProviderHealth(config, {
    verifyRemote,
    fetchImpl: (input, init) => undiciFetch(input, init as Parameters<typeof undiciFetch>[1]),
    dispatcher: directAgent,
    timeoutMs: 3000,
  });

  // Calculate real latency stats from ExecutionHistory telemetry logs
  const modelStats: Record<string, { ttft: string; tps: string; avgDurationMs: number; runs: number }> = {};

  try {
    const richLogs = await prisma.executionHistory.findMany({
      where: {
        logs: { contains: '"telemetryType":"rich_step_log"' },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });

    // Group by model
    const groups: Record<string, { totalTime: number; totalTokens: number; count: number }> = {};
    richLogs.forEach((h: { logs: string }) => {
      try {
        const parsed = JSON.parse(h.logs);
        const duration = Number(parsed?.orchestration?.durationMs || 0);
        if (duration <= 0) return;
        const modelName = String(parsed?.orchestration?.model || parsed?.model || 'unknown').replace('ollama/', '');
        const chars =
          Number(parsed?.inflow?.systemInstructions?.length || 0) +
          Number(parsed?.inflow?.userContent?.length || 0) +
          Number(parsed?.outflow?.content?.length ?? parsed?.thought?.length ?? 0);
        const estTokens = Math.max(1, Math.round(chars / 4));
        if (!groups[modelName]) {
          groups[modelName] = { totalTime: 0, totalTokens: 0, count: 0 };
        }
        groups[modelName].totalTime += duration;
        groups[modelName].totalTokens += estTokens;
        groups[modelName].count++;
      } catch {
        // Ignore unparseable log rows
      }
    });

    // Derive average duration, tokens/sec, and bounded TTFT estimate per model.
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

  // Resolve per-agent model tier routing and verify local Ollama model availability.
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
      // Fallback entry if model route resolution fails for an agent definition.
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
