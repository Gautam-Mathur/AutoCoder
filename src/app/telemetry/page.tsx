'use client';

/**
 * @fileoverview Telemetry Dashboard page.
 * Displays live pipeline execution status, runtime inference/cache/SSD pool performance
 * metrics, the 11-stage Pipeline X-Ray & RAID+ internals strip, tool/latency/token charts,
 * and a filterable audit log table with a multi-tab step inspector.
 */

import React, { useState, useEffect } from 'react';
import { useApp } from '@/context/AppContext';
import { AgentModelBadge, AgentModelRoutingTable } from '@/components/AgentModelBadge';
import {
  BarChart2,
  TrendingUp,
  PieChart,
  ListFilter,
  CheckCircle,
  XCircle,
  RefreshCw,
  Clock,
  Search,
  Activity,
  Download,
} from 'lucide-react';

/**
 * Single pipeline execution log entry returned by `/api/conversations/[id]`.
 */
interface LogRecord {
  id: string;
  conversationId: string;
  stage: string;
  status: string;
  logs: string;
  createdAt: string;
}

/**
 * Aggregated pipeline telemetry payload returned by `/api/conversations/[id]/telemetry`.
 */
interface TelemetryData {
  totalTokens: number;
  avgLatency: number;
  tokenUsage: Array<{ name: string; tokens: number; percentage: number }>;
  latencyHistory: Array<{ stage: string; timeMs: number }>;
  toolFrequency: Array<{ tool: string; count: number }>;
  activeRun?: {
    id: string;
    state: string;
    currentStage: string | null;
    attempt: number;
    updatedAt: string;
  } | null;
  stageExecutions?: Array<{
    id: string;
    stageName: string;
    attempt: number;
    state: string;
    startedAt: string;
    completedAt: string | null;
    error: string | null;
  }>;
  pipelineEvents?: Array<{
    id: string;
    sequence: number;
    eventType: string;
    stageName: string | null;
    payload: Record<string, any>;
    createdAt: string;
  }>;
  raidPlus?: {
    promptEvents: Array<{
      id: string;
      stageName: string | null;
      agentName?: string;
      role?: string;
      autonomyTier?: string;
      modelTag?: string;
      mode?: string;
      targetFile?: string | null;
      systemPromptHash?: string;
      promptVersion?: string;
      policyVersion?: string;
      provenanceTags?: string[];
      dataSections?: string[];
      integrityStatus?: string;
      integrityChecksPassed?: string[];
      integrityWarnings?: string[];
      cacheHit?: boolean;
      estimatedInputTokens?: number | null;
      rolePreview?: string;
      guardrailsPreview?: string;
      guidelinesPreview?: string;
      actionPreview?: string;
      dataPreview?: string;
      createdAt: string;
    }>;
    acceptanceEvents: Array<{
      id: string;
      stageName: string | null;
      attempt?: number;
      status?: string;
      assumptionsCount?: number;
      assumptions?: string[];
      unresolvedQuestionsCount?: number;
      unresolvedQuestions?: string[];
      evidenceRefsCount?: number;
      createdAt: string;
    }>;
    scopeGrants: Array<{
      tier: string;
      requestedPath: string;
      ownerModule: string | null;
      granted: boolean;
      reason: string;
      escalationType?: string;
      timestamp: string;
    }>;
  };
}

/**
 * Host runtime, cache hit-rate, percentile latency, and SSD pool snapshot returned by `/api/performance`.
 */
interface RuntimePerfData {
  telemetry?: {
    cacheHitRate?: number;
    cacheHits: number;
    cacheMisses: number;
    percentiles?: {
      ttftMs?: { p50?: number; p95?: number };
      contextCompilationMs?: { p50?: number };
      tokensPerSec?: { p50?: number };
    };
    hardware?: {
      ramAvailableMb?: number;
      swapUsedMb?: number;
    };
  };
  modelRuntime?: {
    loadedModels?: string[];
    activeModel?: string | null;
  };
  config?: {
    maxRamBudgetMb?: number;
    gpuVramBudgetMb?: number;
    ssdCacheMaxMb?: number;
    ollamaNumThread?: number;
    ollamaNumBatch?: number;
  };
  ssdCache?: {
    usedMb?: number;
    maxMb?: number;
    usageRatio?: number;
    entryCount?: number;
    hitCount?: number;
    missCount?: number;
    hitRate?: number;
    evictedCount?: number;
  };
}

/**
 * Telemetry Dashboard page component for inspecting pipeline metrics, RAID+ prompt layers,
 * and execution audit logs.
 */
export default function TelemetryDashboard() {
  const { activeId, setActiveId, setActiveTitle, agentModels } = useApp();
  const [logsList, setLogsList] = useState<LogRecord[]>([]);
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [conversationsList, setConversationsList] = useState<any[]>([]);
  const [filter, setFilter] = useState<'ALL' | 'SUCCESS' | 'FAILED'>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<'TIME_DESC' | 'TIME_ASC' | 'DURATION_DESC' | 'DURATION_ASC'>('TIME_DESC');
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(true);
  const [pipelineStatus, setPipelineStatus] = useState<string>('Idle');
  const [currentStage, setCurrentStage] = useState<string>('Queen');
  const [selectedLog, setSelectedLog] = useState<any | null>(null);
  const [runtimePerf, setRuntimePerf] = useState<RuntimePerfData | null>(null);
  const [telemetrySubTab, setTelemetrySubTab] = useState<'inflow' | 'thought' | 'outflow' | 'orchestration' | 'schema' | 'ledger' | 'memory' | 'raid'>('inflow');

  /**
   * Classifies a raw log record into a high-level telemetry category for filtering and badge coloring.
   */
  const categorizeLog = (log: LogRecord): string => {
    const stage = (log.stage || '').toLowerCase();
    const text = (log.logs || '').toLowerCase();

    if (stage === 'specialistrecovery' || text.includes('specialist recovery') || text.includes('triage') || text.includes('debugger')) {
      return 'Event-Triggered Recovery';
    }
    if (stage === 'blueprinter' || text.includes('blueprint engine') || text.includes('context resolver')) {
      return 'Deterministic Engine';
    }
    if (stage === 'security' || text.includes('static regex security scan') || text.includes('owasp')) {
      return 'Security Scans';
    }
    if (text.includes('context optimized') || text.includes('minimal context')) {
      return 'Context Optimization';
    }
    if (text.includes('approval gate') || text.includes('quality gate') || text.includes('pause')) {
      return 'Quality & Gates';
    }
    return 'LLM Specialist Inference';
  };

  /**
   * Extracts execution duration in milliseconds from either structured `rich_step_log` JSON
   * or a fallback `"in <N>ms"` regex match.
   */
  const getLogDuration = (log: LogRecord): number => {
    if (log.logs.trim().startsWith('{') && log.logs.includes('"telemetryType":"rich_step_log"')) {
      try {
        const parsed = JSON.parse(log.logs);
        return parsed.orchestration?.durationMs || 0;
      } catch (e) {}
    }
    const match = log.logs.match(/in (\d+)ms/);
    return match ? parseInt(match[1], 10) : 0;
  };

  // Fetch list of conversations to support switching projects in telemetry
  // Adaptive polling loop: 4s cadence while pipeline is Active, 5s otherwise
  useEffect(() => {
    fetch('/api/conversations')
      .then((res) => {
        if (res.ok) return res.json();
      })
      .then((data) => {
        if (data) setConversationsList(data);
      })
      .catch(() => {});
  }, []);

  /**
   * Fetches global runtime performance plus conversation history and telemetry for `activeId`.
   */
  const fetchTelemetryAndLogs = async () => {
    fetch('/api/performance')
      .then((r) => (r.ok ? r.json() : null))
      .then((p) => {
        if (p) setRuntimePerf(p);
      })
      .catch(() => {});

    if (!activeId) {
      setLoading(false);
      setLogsList([]);
      setTelemetry(null);
      return;
    }
    setLoading(true);
    try {
      // 1. Fetch Logs
      const logsRes = await fetch(`/api/conversations/${activeId}`);
      if (logsRes.ok) {
        const data = await logsRes.json();
        setLogsList(data.history || []);
        setPipelineStatus(data.status);
        setCurrentStage(data.currentStage);
      }

      // 2. Fetch Telemetry
      const telRes = await fetch(`/api/conversations/${activeId}/telemetry`);
      if (telRes.ok) {
        const telData = await telRes.json();
        setTelemetry(telData);
      } else if ((logsRes.status === 404 || telRes.status === 404) && conversationsList.length > 0) {
        setActiveId(conversationsList[0].id);
        setActiveTitle(conversationsList[0].title);
        return;
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Serializes the currently loaded log records (expanding embedded `rich_step_log` JSON)
   * and triggers a browser JSON file download.
   */
  const downloadLogs = () => {
    if (!logsList || logsList.length === 0) return;
    const formattedData = logsList.map((log) => {
      let payload = log.logs;
      if (log.logs.trim().startsWith('{') && log.logs.includes('"telemetryType":"rich_step_log"')) {
        try {
          payload = JSON.parse(log.logs);
        } catch (e) {}
      }
      return {
        id: log.id,
        stage: log.stage,
        status: log.status,
        timestamp: log.createdAt,
        content: payload
      };
    });

    const blob = new Blob([JSON.stringify(formattedData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `telemetry_logs_${activeId}_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Adaptive polling loop: 4s cadence while pipeline is Active, 5s otherwise
  useEffect(() => {
    fetchTelemetryAndLogs();

    let isFinished = false;
    let timeoutId: NodeJS.Timeout | null = null;

    const runPoll = async () => {
      if (!activeId || isFinished) return;

      let nextDelay = 5000; // default 5s delay when idle
      try {
        const res = await fetch(`/api/conversations/${activeId}`);
        if (res.ok) {
          const data = await res.json();
          setLogsList(data.history || []);
          setPipelineStatus(data.status);
          setCurrentStage(data.currentStage);

          if (data.status === 'Active') {
            nextDelay = 4000; // balanced 4s delay if compiling
          }
        }

        const telRes = await fetch(`/api/conversations/${activeId}/telemetry`);
        if (telRes.ok) {
          const telData = await telRes.json();
          setTelemetry(telData);
        }

        const perfRes = await fetch('/api/performance');
        if (perfRes.ok) {
          const perfData = await perfRes.json();
          setRuntimePerf(perfData);
        }
      } catch (e) {
        console.error('Telemetry polling error:', e);
      }

      if (!isFinished) {
        timeoutId = setTimeout(runPoll, nextDelay);
      }
    };

    if (activeId) {
      timeoutId = setTimeout(runPoll, 1500);
    }

    return () => {
      isFinished = true;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [activeId]);

  // Apply status, category, and free-text filters followed by the active sort comparator
  const filteredLogs = logsList
    .filter((log) => {
      const isOk = ['success', 'completed', 'started', 'skipped'].includes((log.status || '').toLowerCase());
      const isErr = ['failed', 'error', 'rejected'].includes((log.status || '').toLowerCase());

      if (filter === 'SUCCESS' && !isOk) return false;
      if (filter === 'FAILED' && !isErr) return false;
      if (categoryFilter !== 'ALL' && categorizeLog(log) !== categoryFilter) return false;

      if (searchTerm) {
        const term = searchTerm.toLowerCase();
        return (
          log.stage.toLowerCase().includes(term) ||
          log.logs.toLowerCase().includes(term) ||
          log.status.toLowerCase().includes(term)
        );
      }
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'TIME_DESC') {
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      }
      if (sortBy === 'TIME_ASC') {
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      }
      if (sortBy === 'DURATION_DESC') {
        return getLogDuration(b) - getLogDuration(a);
      }
      if (sortBy === 'DURATION_ASC') {
        return getLogDuration(a) - getLogDuration(b);
      }
      return 0;
    });

  /**
   * Builds a CSS `conic-gradient` string representing per-agent token usage shares.
   */
  const getTokenPieGradient = () => {
    if (!telemetry || telemetry.tokenUsage.length === 0) {
      return 'conic-gradient(#475569 0% 100%)';
    }
    const colors = ['#6366f1', '#10b981', '#f59e0b', '#3b82f6', '#ec4899', '#8b5cf6'];
    let accumulated = 0;
    const points = telemetry.tokenUsage.map((u, i) => {
      const start = accumulated;
      accumulated += u.percentage;
      const color = colors[i % colors.length];
      return `${color} ${start}% ${accumulated}%`;
    });
    return `conic-gradient(${points.join(', ')})`;
  };

  return (
    <main className="flex-1 overflow-y-auto bg-slate-950 p-6 flex flex-col gap-6">
      {/* Page Header */}
      <div className="flex justify-between items-end border-b border-slate-700 pb-4">
        <div>
          <h2 className="text-xl font-bold text-on-surface">Telemetry Dashboard</h2>
          <p className="text-xs text-slate-400 mt-1">Audit log of backend command execution and tool calls.</p>
        </div>
        <div className="flex items-center gap-3">
          {conversationsList.length > 0 && (
            <div className="flex items-center gap-1.5 bg-slate-900 border border-slate-700 px-3 py-1.5 rounded text-xs font-mono text-slate-300">
              <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wide">Project:</span>
              <select
                value={activeId || ''}
                onChange={(e) => {
                  const selectedId = e.target.value;
                  if (selectedId) {
                    const c = conversationsList.find((x) => x.id === selectedId);
                    setActiveId(selectedId);
                    if (c && c.title) setActiveTitle(c.title);
                  } else {
                    setActiveId(null);
                  }
                }}
                className="bg-transparent border-none text-xs font-bold text-on-surface focus:outline-none cursor-pointer max-w-[150px] truncate"
              >
                <option value="" className="bg-slate-900 text-slate-500">Select Project...</option>
                {conversationsList.map((c) => (
                  <option key={c.id} value={c.id} className="bg-slate-900 text-slate-350">
                    {c.title}
                  </option>
                ))}
              </select>
            </div>
          )}
          {activeId && logsList.length > 0 && (
            <button
              onClick={downloadLogs}
              className="p-2 border border-slate-700 rounded text-slate-400 hover:text-on-surface hover:bg-slate-900 transition-colors flex items-center gap-1.5 text-xs font-mono"
              title="Download Logs"
            >
              <Download className="w-4 h-4" /> Download Logs
            </button>
          )}
          <button
            onClick={fetchTelemetryAndLogs}
            className="p-2 border border-slate-700 rounded text-slate-400 hover:text-on-surface hover:bg-slate-900 transition-colors"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Live Status Monitor Card */}
      {activeId && (
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className={`w-3 h-3 rounded-full ${
              pipelineStatus === 'Active' ? 'bg-indigo-500 animate-pulse shadow-[0_0_8px_rgba(99,102,241,0.5)]' :
              pipelineStatus === 'Paused' ? 'bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.3)]' :
              pipelineStatus === 'Completed' ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.3)]' : 'bg-slate-600'
            }`} />
            <div>
              <div className="text-[10px] text-slate-500 font-bold uppercase tracking-wider">Pipeline Status</div>
              <div className="text-sm font-bold text-on-surface flex items-center gap-1.5 mt-0.5">
                <span>{pipelineStatus === 'Active' ? 'Executing Stages...' : pipelineStatus}</span>
                {pipelineStatus === 'Active' && (
                  <span className="text-xs text-slate-400 font-normal flex items-center gap-1.5">
                    ({currentStage} stage active)
                    <AgentModelBadge assignment={agentModels[currentStage]} compact />
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex-1 md:border-l border-slate-800 md:pl-4 max-w-xl">
            <div className="text-[10px] text-slate-500 font-bold uppercase tracking-wider">Active Operation</div>
            <div className="text-xs text-slate-350 font-mono truncate mt-1">
              {logsList.length > 0 ? logsList[0].logs : 'No operations recorded.'}
            </div>
          </div>

          <div className="bg-slate-950/60 border border-slate-800 rounded px-3 py-1.5 text-right flex flex-col gap-0.5">
            <div className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">Last Sync</div>
            <div className="text-[10px] text-slate-400 font-mono">
              {new Date().toLocaleTimeString()}
            </div>
          </div>
        </div>
      )}

      {/* Live Inference, Cache & Residency Performance Telemetry */}
      {runtimePerf?.telemetry && (
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 grid grid-cols-2 md:grid-cols-6 gap-3 font-mono">
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">TTFT p50 / p95</div>
            <div className="text-xs text-cyan-300 font-bold mt-1">
              {runtimePerf.telemetry.percentiles?.ttftMs?.p50 ?? '—'}ms / {runtimePerf.telemetry.percentiles?.ttftMs?.p95 ?? '—'}ms
            </div>
          </div>
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">Context Build p50</div>
            <div className="text-xs text-indigo-300 font-bold mt-1">
              {runtimePerf.telemetry.percentiles?.contextCompilationMs?.p50 ?? '—'}ms
            </div>
          </div>
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">Cache Hit Rate</div>
            <div className="text-xs text-emerald-400 font-bold mt-1">
              {Math.round((runtimePerf.telemetry.cacheHitRate || 0) * 100)}% ({runtimePerf.telemetry.cacheHits}/{runtimePerf.telemetry.cacheHits + runtimePerf.telemetry.cacheMisses})
            </div>
          </div>
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">Tokens/Sec p50</div>
            <div className="text-xs text-amber-300 font-bold mt-1">
              {runtimePerf.telemetry.percentiles?.tokensPerSec?.p50 ?? '—'} tok/s
            </div>
          </div>
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">Resident Model</div>
            <div className="text-xs text-slate-200 font-bold mt-1 truncate">
              {runtimePerf.modelRuntime?.loadedModels?.join(', ') || runtimePerf.modelRuntime?.activeModel || 'None'}
            </div>
          </div>
          <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
            <div className="text-[9px] text-slate-500 uppercase font-bold">RAM Cap / Free / iGPU</div>
            <div className="text-xs text-slate-300 font-bold mt-1">
              {Math.round((runtimePerf.config?.maxRamBudgetMb ?? 20480) / 1024)}GB cap / {runtimePerf.telemetry.hardware?.ramAvailableMb ?? '—'}MB · {runtimePerf.config?.gpuVramBudgetMb ?? 1024}MB iGPU
            </div>
          </div>
          {runtimePerf.ssdCache && (
            <div className="col-span-2 md:col-span-6 bg-slate-950/70 border border-slate-800 rounded p-2.5 flex flex-wrap items-center justify-between gap-3 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="text-[9px] text-slate-400 uppercase font-bold">Fixed SSD Cache Pool:</span>
                <span className="text-emerald-300 font-bold">
                  {runtimePerf.ssdCache.usedMb ?? 0}MB / {runtimePerf.ssdCache.maxMb ?? 5120}MB
                </span>
                <span className="text-slate-400">
                  ({Math.round((runtimePerf.ssdCache.usageRatio ?? 0) * 100)}% used · {runtimePerf.ssdCache.entryCount ?? 0} entries)
                </span>
              </div>
              <div className="flex items-center gap-3 text-[10px]">
                <span className="text-cyan-300">
                  L2 Hit Rate: {Math.round((runtimePerf.ssdCache.hitRate ?? 0) * 100)}% ({runtimePerf.ssdCache.hitCount ?? 0} hits)
                </span>
                <span className="text-slate-400">
                  Evictions: {runtimePerf.ssdCache.evictedCount ?? 0}
                </span>
                <span className="text-indigo-300">
                  CPU Threads: {runtimePerf.config?.ollamaNumThread ?? 8} · Batch: {runtimePerf.config?.ollamaNumBatch ?? 512}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Agent-to-Model Routing Overview */}
      <AgentModelRoutingTable agentModels={agentModels} />

      {/* Bento Grid: Charts */}
      {/* Live Pipeline X-Ray (11-Stage Execution Strip + RAID+ Prompt Breakdown + Real-Time Event Stream) */}
      <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 font-mono space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className={`w-2 h-2 rounded-full ${telemetry?.activeRun?.state === 'RUNNING' ? 'bg-emerald-400 animate-pulse' : telemetry?.activeRun?.state === 'FAILED' ? 'bg-rose-400' : telemetry?.activeRun ? 'bg-indigo-400' : 'bg-slate-500'}`} />
            <span className="text-xs font-bold text-slate-100 uppercase tracking-wider">
              Pipeline X-Ray &amp; RAID+ Internals — {telemetry?.activeRun?.state || 'IDLE'}
            </span>
            {telemetry?.activeRun?.currentStage && (
              <span className="px-2 py-0.5 rounded bg-indigo-950/70 text-indigo-300 border border-indigo-700/50 text-[10px]">
                Stage: {telemetry.activeRun.currentStage} (Attempt {telemetry.activeRun.attempt})
              </span>
            )}
          </div>
          <span className="text-[10px] text-slate-500">
            {telemetry?.activeRun ? `Run ${telemetry.activeRun.id.slice(0, 8)}` : 'No active/past pipeline run for this project yet'}
          </span>
        </div>

        <div className="grid grid-cols-3 sm:grid-cols-6 lg:grid-cols-11 gap-1.5">
          {['Queen', 'Planner', 'Architect', 'System', 'Designer', 'Blueprinter', 'Coder', 'Tester', 'Debugger', 'Security', 'Reviewer'].map((stage) => {
            const execs = (telemetry?.stageExecutions || []).filter((s) => s.stageName === stage);
            const latest = execs[execs.length - 1];
            const state = latest?.state || 'PENDING';
            const badgeCls =
              state === 'RUNNING'
                ? 'border-amber-500/70 bg-amber-950/40 text-amber-300 animate-pulse'
                : state === 'ACCEPTED' || state === 'COMPLETED'
                ? 'border-emerald-600/60 bg-emerald-950/40 text-emerald-300'
                : state === 'FAILED'
                ? 'border-rose-600/60 bg-rose-950/40 text-rose-300'
                : 'border-slate-800 bg-slate-950/50 text-slate-500';
            return (
              <div key={stage} className={`border rounded px-2 py-1.5 text-[10px] ${badgeCls}`}>
                <div className="font-bold truncate">{stage}</div>
                <div className="text-[9px] opacity-80">{state}{latest ? ` #${latest.attempt}` : ''}</div>
              </div>
            );
          })}
        </div>

        {(() => {
          const latestPrompt = telemetry?.raidPlus?.promptEvents?.[0];
          const latestAccept = telemetry?.raidPlus?.acceptanceEvents?.[0];
          return (
            <div className="space-y-2">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-[10px]">
                <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
                  <div className="text-[9px] text-slate-500 uppercase font-bold">1. R+I (Static KV Prefix)</div>
                  <div className="text-indigo-300 font-bold mt-1">
                    {latestPrompt?.agentName || telemetry?.activeRun?.currentStage || '—'} · {latestPrompt?.mode || 'EXECUTION'}
                  </div>
                  <div className="text-slate-400 mt-0.5">
                    KV: {latestPrompt?.systemPromptHash ? String(latestPrompt.systemPromptHash).slice(0, 10) : '—'} ·{' '}
                    <span className={latestPrompt?.cacheHit ? 'text-emerald-400' : 'text-slate-400'}>
                      {latestPrompt ? (latestPrompt.cacheHit ? 'CACHE HIT' : 'CACHE MISS') : 'AWAITING'}
                    </span>
                  </div>
                </div>

                <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
                  <div className="text-[9px] text-slate-500 uppercase font-bold">2. A+D (Task &amp; Provenance)</div>
                  <div className="text-slate-200 font-bold mt-1 truncate">
                    {latestPrompt?.targetFile || (latestPrompt ? 'Stage-level artifact' : '—')}
                  </div>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {(latestPrompt?.provenanceTags || []).map((t) => (
                      <span key={t} className="px-1 py-0.5 rounded bg-indigo-950/60 text-indigo-300 text-[8px]">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
                  <div className="text-[9px] text-slate-500 uppercase font-bold">3. Integrity &amp; Scope Gate</div>
                  <div className="text-sky-300 font-bold mt-1">
                    {latestPrompt?.integrityStatus || 'AWAITING'}
                  </div>
                  <div className="text-slate-400 mt-0.5">
                    Tokens: {latestPrompt?.estimatedInputTokens ?? '—'} · Scope Grants: {telemetry?.raidPlus?.scopeGrants?.filter((g) => g.granted).length ?? 0}
                  </div>
                </div>

                <div className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
                  <div className="text-[9px] text-slate-500 uppercase font-bold">4. Semi-Structured Acceptance</div>
                  <div className={`font-bold mt-1 ${
                    latestAccept?.status === 'ACCEPTED'
                      ? 'text-emerald-300'
                      : latestAccept?.status === 'ACCEPTED_WITH_WARNINGS'
                      ? 'text-amber-300'
                      : latestAccept?.status
                      ? 'text-rose-300'
                      : 'text-slate-400'
                  }`}>
                    {latestAccept?.status || 'AWAITING'}
                  </div>
                  <div className="text-slate-400 mt-0.5">
                    Assumptions: {latestAccept?.assumptionsCount ?? 0} · Unresolved: {latestAccept?.unresolvedQuestionsCount ?? 0}
                  </div>
                </div>
              </div>

              {latestPrompt && (latestPrompt.rolePreview || latestPrompt.guardrailsPreview || latestPrompt.guidelinesPreview || latestPrompt.actionPreview || latestPrompt.dataPreview) && (
                <details className="bg-slate-950/70 border border-slate-800 rounded p-2.5">
                  <summary className="cursor-pointer text-[10px] font-bold text-cyan-300 uppercase tracking-wider">
                    Inspect Latest RAID+ Prompt Understanding Layers ({latestPrompt.agentName || latestPrompt.stageName})
                  </summary>
                  <div className="mt-2 grid grid-cols-1 lg:grid-cols-2 gap-2 text-[9px]">
                    {latestPrompt.rolePreview && (
                      <div>
                        <div className="text-indigo-400 font-bold mb-0.5">R — Role</div>
                        <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{latestPrompt.rolePreview}</pre>
                      </div>
                    )}
                    {latestPrompt.guardrailsPreview && (
                      <div>
                        <div className="text-rose-400 font-bold mb-0.5">I — Mandatory Guardrails (KV Prefix)</div>
                        <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{latestPrompt.guardrailsPreview}</pre>
                      </div>
                    )}
                    {latestPrompt.guidelinesPreview && (
                      <div>
                        <div className="text-amber-300 font-bold mb-0.5">I — Core &amp; Task Guidelines</div>
                        <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{latestPrompt.guidelinesPreview}</pre>
                      </div>
                    )}
                    {latestPrompt.actionPreview && (
                      <div>
                        <div className="text-emerald-300 font-bold mb-0.5">A — Action</div>
                        <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{latestPrompt.actionPreview}</pre>
                      </div>
                    )}
                    {latestPrompt.dataPreview && (
                      <div className="lg:col-span-2">
                        <div className="text-cyan-300 font-bold mb-0.5">D — Provenance-Tagged Data Preview</div>
                        <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300 max-h-48 overflow-y-auto">{latestPrompt.dataPreview}</pre>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
          );
        })()}

        {telemetry?.pipelineEvents && telemetry.pipelineEvents.length > 0 && (
          <div className="max-h-48 overflow-y-auto bg-slate-950/70 border border-slate-800 rounded p-2.5 space-y-1 text-[10px]">
            {telemetry.pipelineEvents.slice(0, 25).map((ev) => (
              <div key={ev.id} className="flex items-start gap-2 border-b border-slate-900 pb-1 last:border-0">
                <span className="text-slate-600 shrink-0">#{ev.sequence}</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 shrink-0 text-[9px]">{ev.eventType}</span>
                {ev.stageName && <span className="text-indigo-300 font-bold shrink-0">{ev.stageName}</span>}
                <span className="text-slate-400 truncate">
                  {ev.payload?.targetFile ? `${ev.payload.targetFile} · ` : ''}
                  {ev.payload?.status ? `status=${ev.payload.status} · ` : ''}
                  {ev.payload?.systemPromptHash ? `KV=${String(ev.payload.systemPromptHash).slice(0, 8)} · ` : ''}
                  {ev.payload?.provenanceTags?.length ? `[${ev.payload.provenanceTags.join(', ')}]` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        
        {/* Chart 1: Tool Execution Frequency */}
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 flex flex-col gap-3">
          <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider flex items-center gap-1.5">
            <BarChart2 className="w-4 h-4 text-electric-indigo" /> Tool Execution Frequency
          </h3>
          <div className="flex-1 min-h-[120px] bg-slate-950 rounded border border-slate-700 p-2 flex items-end gap-1.5 justify-around relative">
            {!telemetry || telemetry.toolFrequency.length === 0 ? (
              <div className="absolute inset-0 flex items-center justify-center text-[10px] text-slate-500 font-mono">
                No tool data compiled yet
              </div>
            ) : (
              (() => {
                const maxCount = Math.max(...telemetry.toolFrequency.map((tf) => tf.count), 1);
                return telemetry.toolFrequency.map((tf, i) => {
                  const heightPercent = Math.round((tf.count / maxCount) * 80) + 10;
                  return (
                    <div
                      key={tf.tool}
                      className="flex-1 bg-electric-indigo/25 border border-electric-indigo/50 rounded-t hover:bg-electric-indigo/50 transition-all relative group"
                      style={{ height: `${heightPercent}%` }}
                    >
                      <div className="absolute -top-6 left-1/2 -translate-x-1/2 bg-slate-800 text-[9px] font-mono text-on-surface px-1.5 py-0.5 rounded opacity-0 group-hover:opacity-100 border border-slate-600 z-20 whitespace-nowrap">
                        {tf.tool}: {tf.count}
                      </div>
                    </div>
                  );
                });
              })()
            )}
          </div>
        </div>

        {/* Chart 2: System Latency */}
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 flex flex-col gap-3">
          <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider flex items-center gap-1.5">
            <TrendingUp className="w-4 h-4 text-electric-indigo" /> System Latency (ms)
          </h3>
          <div className="flex-1 min-h-[120px] bg-slate-950 rounded border border-slate-700 p-2 relative overflow-hidden flex items-center justify-center">
            {!telemetry || telemetry.latencyHistory.length === 0 ? (
              <span className="text-[10px] text-slate-500 font-mono">No compiler latency stats logged</span>
            ) : (
              <>
                <svg className="w-full h-full" viewBox="0 0 100 40" preserveAspectRatio="none">
                  {(() => {
                    const maxTime = Math.max(...telemetry.latencyHistory.map((l) => l.timeMs), 1);
                    const points = telemetry.latencyHistory
                      .map((l, idx) => {
                        const x = Math.round((idx / (telemetry.latencyHistory.length - 1 || 1)) * 100);
                        const y = Math.round(40 - (l.timeMs / maxTime) * 30 - 5);
                        return { x, y, stage: l.stage, ms: l.timeMs };
                      });
                    const pathString = `M0,40 ` + points.map((p) => `L${p.x},${p.y}`).join(' ') + ` L100,40 Z`;
                    const polylineString = points.map((p) => `${p.x},${p.y}`).join(' ');

                    return (
                      <>
                        <path d={pathString} fill="rgba(99, 102, 241, 0.1)" />
                        <polyline fill="none" stroke="#6366f1" strokeWidth="1.5" points={polylineString} />
                      </>
                    );
                  })()}
                </svg>
                <div className="absolute bottom-2 right-2 text-[9px] font-mono text-slate-500">
                  Avg: {telemetry.avgLatency}ms
                </div>
              </>
            )}
          </div>
        </div>

        {/* Chart 3: Agent Token Usage */}
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 flex flex-col gap-3">
          <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider flex items-center gap-1.5">
            <PieChart className="w-4 h-4 text-electric-indigo" /> Agent Token Usage
          </h3>
          <div className="flex-1 min-h-[120px] bg-slate-950 rounded border border-slate-700 p-2 flex items-center justify-between relative">
            {!telemetry || telemetry.tokenUsage.length === 0 ? (
              <div className="absolute inset-0 flex items-center justify-center text-[10px] text-slate-500 font-mono">
                No token usage logged
              </div>
            ) : (
              <>
                <div
                  className="relative w-16 h-16 rounded-full flex items-center justify-center mx-4 flex-shrink-0"
                  style={{ background: getTokenPieGradient() }}
                >
                  <div className="w-12 h-12 bg-slate-950 rounded-full flex items-center justify-center shadow-inner">
                    <span className="font-mono text-[9px] text-on-surface">
                      {telemetry.totalTokens > 1000 
                        ? `${(telemetry.totalTokens / 1000).toFixed(1)}k` 
                        : telemetry.totalTokens}
                    </span>
                  </div>
                </div>
                <div className="flex flex-col gap-1 flex-1 pr-2 max-h-[100px] overflow-y-auto">
                  {telemetry.tokenUsage.slice(0, 4).map((u, i) => {
                    const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-blue-500', 'bg-pink-500'];
                    const color = colors[i % colors.length];
                    return (
                      <div key={u.name} className="flex justify-between items-center font-mono text-[9px]">
                        <div className="flex items-center gap-1.5 truncate">
                          <span className={`w-1.5 h-1.5 rounded-sm ${color} flex-shrink-0`}></span>
                          <span className="truncate">{u.name}</span>
                        </div>
                        <span className="text-slate-400">{u.percentage}%</span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Live Communication & Thought Processes */}
      {activeId && (
        <div className="bg-slate-900 border border-slate-700 rounded-lg p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider flex items-center gap-1.5">
              <TrendingUp className="w-4 h-4 text-electric-indigo" /> Live Agent Communication
            </h3>
            <span className="text-[10px] text-slate-500 font-mono">Stream: Active</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Left: Inflow | Outflow */}
            <div className="flex flex-col gap-3">
              <div className="bg-slate-950 p-4 rounded border border-slate-800 flex flex-col gap-4">
                <div className="flex justify-between items-center">
                  <span className="text-[10px] text-indigo-400 font-bold uppercase tracking-wider">Inflow (Context Feed)</span>
                  <span className="text-[10px] text-slate-500 font-mono">Input Payload</span>
                </div>
                <div className="flex justify-between items-end">
                  <div className="text-lg font-bold font-mono text-on-surface">
                    {telemetry ? `${Math.round(telemetry.totalTokens * 0.7)} tokens` : '0 tokens'}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    SML Specifications, Prompt Rules, Schema Constraints
                  </div>
                </div>
                <div className="w-full bg-slate-850 h-1 rounded overflow-hidden">
                  <div className="bg-indigo-500 h-full w-[70%]" />
                </div>
              </div>

              <div className="bg-slate-950 p-4 rounded border border-slate-800 flex flex-col gap-4">
                <div className="flex justify-between items-center">
                  <span className="text-[10px] text-emerald-400 font-bold uppercase tracking-wider">Outflow (Model Synthesis)</span>
                  <span className="text-[10px] text-slate-500 font-mono">Parsed Response</span>
                </div>
                <div className="flex justify-between items-end">
                  <div className="text-lg font-bold font-mono text-on-surface">
                    {telemetry ? `${Math.round(telemetry.totalTokens * 0.3)} tokens` : '0 tokens'}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    Structured JSON files, Compiled Source modules
                  </div>
                </div>
                <div className="w-full bg-slate-850 h-1 rounded overflow-hidden">
                  <div className="bg-emerald-500 h-full w-[30%]" />
                </div>
              </div>
            </div>

            {/* Right: Thought Processes */}
            <div className="bg-slate-950 rounded border border-slate-800 p-4 flex flex-col gap-3 h-[180px]">
              <div className="flex justify-between items-center border-b border-slate-900 pb-2">
                <span className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Thought Processes Log</span>
                <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse" />
              </div>
              <div className="flex-1 overflow-y-auto font-mono text-[10px] text-slate-400 flex flex-col gap-1.5 pr-2">
                {(() => {
                  const list: Array<{ stage: string; message: string }> = [];
                  for (const log of logsList) {
                    const logMsg = log.logs || '';
                    if (logMsg.trim().startsWith('{') && logMsg.includes('"telemetryType":"rich_step_log"')) {
                      try {
                        const parsed = JSON.parse(logMsg);
                        const stage = parsed.executionMemory?.stage || log.stage;
                        const attempt = parsed.orchestration?.attempt || 1;
                        const duration = parsed.orchestration?.durationMs || 0;
                        
                        list.push({
                          stage,
                          message: `Started execution attempt ${attempt}/3...`
                        });
                        if (parsed.orchestration?.errorMessage) {
                          list.push({
                            stage,
                            message: `Failed: ${parsed.orchestration.errorMessage}`
                          });
                        } else {
                          list.push({
                            stage,
                            message: `Completed successfully in ${duration}ms`
                          });
                        }
                        continue;
                      } catch (e) {}
                    }
                    
                    if (
                      logMsg.includes('started') ||
                      logMsg.includes('inference') ||
                      logMsg.includes('parse') ||
                      logMsg.includes('validation') ||
                      logMsg.includes('compilation') ||
                      logMsg.includes('reproduction')
                    ) {
                      list.push({
                        stage: log.stage,
                        message: logMsg
                      });
                    }
                  }

                  const sliced = list.slice(0, 10);
                  if (sliced.length === 0) {
                    return <div className="text-slate-650 text-center mt-8">No reasoning cycles recorded yet.</div>;
                  }
                  return sliced.map((item, idx) => (
                    <div key={idx} className="flex gap-2 items-start border-l border-slate-800 pl-2 py-0.5">
                      <span className="text-indigo-400 flex-shrink-0">[{item.stage}]</span>
                      <span className="text-slate-350">{item.message}</span>
                    </div>
                  ));
                })()}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Execution Log Table Panel */}
      <div className="flex-1 bg-slate-900 border border-slate-700 rounded-lg flex overflow-hidden min-h-[400px]">
        {/* Left: Logs List / Table */}
        <div className="flex-1 flex flex-col overflow-hidden h-full">
          {/* Table Toolbar */}
          {/* Table Toolbar */}
          <div className="p-3 border-b border-slate-700 flex flex-col gap-3 bg-slate-900/50">
            <div className="flex flex-col md:flex-row gap-4 justify-between items-start md:items-center">
              <div className="flex items-center gap-3">
                <ListFilter className="w-4 h-4 text-slate-400" />
                <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider">Execution Telemetry Logger</h3>
              </div>

              <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
                {/* Search */}
                <div className="relative w-full md:w-48">
                  <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-slate-500" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-xs rounded pl-8 pr-3 py-1 outline-none focus:border-electric-indigo"
                    placeholder="Search logs..."
                  />
                </div>

                {/* Status Filter buttons */}
                <div className="flex bg-slate-950 rounded border border-slate-700 p-0.5">
                  <button
                    onClick={() => setFilter('ALL')}
                    className={`px-2 py-1 text-[10px] font-bold rounded ${filter === 'ALL' ? 'bg-slate-800 text-on-surface' : 'text-slate-400'}`}
                  >
                    All Status
                  </button>
                  <button
                    onClick={() => setFilter('SUCCESS')}
                    className={`px-2 py-1 text-[10px] font-bold rounded ${filter === 'SUCCESS' ? 'bg-slate-800 text-on-surface' : 'text-slate-400'}`}
                  >
                    Success
                  </button>
                  <button
                    onClick={() => setFilter('FAILED')}
                    className={`px-2 py-1 text-[10px] font-bold rounded ${filter === 'FAILED' ? 'bg-slate-800 text-on-surface' : 'text-slate-400'}`}
                  >
                    Failed
                  </button>
                </div>

                {/* Sort By Select */}
                <select
                  value={sortBy}
                  onChange={(e: any) => setSortBy(e.target.value)}
                  className="bg-slate-950 border border-slate-700 text-[10px] text-slate-300 font-mono rounded px-2 py-1 outline-none focus:border-electric-indigo"
                >
                  <option value="TIME_DESC">Sort: Newest First</option>
                  <option value="TIME_ASC">Sort: Oldest First</option>
                  <option value="DURATION_DESC">Sort: Slowest First</option>
                  <option value="DURATION_ASC">Sort: Fastest First</option>
                </select>
              </div>
            </div>

            {/* Category Filter Tabs */}
            <div className="flex items-center gap-1 overflow-x-auto pb-1 border-t border-slate-800/80 pt-2 font-mono text-[10px]">
              {[
                { id: 'ALL', label: 'All Categories' },
                { id: 'LLM Specialist Inference', label: 'LLM Inference' },
                { id: 'Deterministic Engine', label: 'Deterministic Engine' },
                { id: 'Event-Triggered Recovery', label: 'Event Recovery' },
                { id: 'Security Scans', label: 'Security Scans' },
                { id: 'Context Optimization', label: 'Context Optimization' },
                { id: 'Quality & Gates', label: 'Gates & Approval' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setCategoryFilter(tab.id)}
                  className={`px-2.5 py-1 rounded-full whitespace-nowrap transition-colors border ${
                    categoryFilter === tab.id
                      ? 'bg-electric-indigo/20 border-electric-indigo text-on-surface font-bold'
                      : 'border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* Table Content */}
          <div className="flex-1 overflow-auto bg-slate-950/70">
            {!activeId ? (
              <div className="p-12 text-center text-xs text-slate-500">
                No active project selected. Choose a project from the switcher at the top to load its audit telemetry logs.
              </div>
            ) : loading ? (
              <div className="p-12 text-center text-xs text-slate-500 animate-pulse">
                Fetching pipeline execution log...
              </div>
            ) : filteredLogs.length === 0 ? (
              <div className="p-12 text-center text-xs text-slate-500">
                No log entries match the active category, search, or status filters.
              </div>
            ) : (
              <table className="w-full text-left border-collapse font-mono text-xs">
                <thead className="sticky top-0 bg-slate-950 z-10 text-[10px] text-slate-400 border-b border-slate-700">
                  <tr>
                    <th className="p-3 font-medium tracking-wider w-32">Time</th>
                    <th className="p-3 font-medium tracking-wider w-40">Category</th>
                    <th className="p-3 font-medium tracking-wider w-36">Stage / Agent</th>
                    <th className="p-3 font-medium tracking-wider">Telemetry Action Log</th>
                    <th className="p-3 font-medium tracking-wider w-24">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {filteredLogs.map((log) => {
                    const statusLower = (log.status || '').toLowerCase();
                    const isSuccess = ['success', 'completed', 'started', 'skipped'].includes(statusLower);
                    const isFailed = ['failed', 'error', 'rejected'].includes(statusLower);
                    const category = categorizeLog(log);
                    const isSelected = selectedLog && (selectedLog.executionMemory?.stage === log.stage || (selectedLog.thought === log.logs));
                    return (
                      <tr 
                        key={log.id} 
                        onClick={() => {
                          if (log.logs.trim().startsWith('{') && log.logs.includes('"telemetryType":"rich_step_log"')) {
                            try {
                              const parsed = JSON.parse(log.logs);
                              setSelectedLog(parsed);
                            } catch (e) {
                              setSelectedLog(null);
                            }
                          } else {
                            setSelectedLog({
                              telemetryType: 'rich_step_log',
                              executionMemory: { stage: log.stage, status: log.status },
                              thought: log.logs,
                              orchestration: { attempt: 1, durationMs: 0, model: 'System Event' }
                            });
                          }
                        }}
                        className={`hover:bg-slate-900/30 transition-colors cursor-pointer ${isSelected ? 'bg-indigo-950/20 border-l-2 border-l-indigo-500' : ''} ${isFailed ? 'bg-red-500/5' : ''}`}
                      >
                        <td className="p-3 text-slate-500 whitespace-nowrap">
                          {new Date(log.createdAt).toLocaleTimeString()}
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded text-[9px] font-bold border ${
                            category === 'Deterministic Engine'
                              ? 'bg-purple-500/10 border-purple-500/20 text-purple-400'
                              : category === 'Event-Triggered Recovery'
                              ? 'bg-rose-500/10 border-rose-500/20 text-rose-400'
                              : category === 'Security Scans'
                              ? 'bg-teal-500/10 border-teal-500/20 text-teal-400'
                              : category === 'Context Optimization'
                              ? 'bg-cyan-500/10 border-cyan-500/20 text-cyan-400'
                              : category === 'Quality & Gates'
                              ? 'bg-amber-500/10 border-amber-500/20 text-amber-400'
                              : 'bg-indigo-500/10 border-indigo-500/20 text-indigo-400'
                          }`}>
                            {category}
                          </span>
                        </td>
                        <td className="p-3">
                          <div className="flex items-center gap-2">
                            <span className={`w-1.5 h-1.5 rounded-full ${isFailed ? 'bg-red-500' : statusLower === 'started' ? 'bg-blue-400' : statusLower === 'skipped' ? 'bg-amber-400' : 'bg-electric-indigo'}`} />
                            <span className="text-on-surface font-semibold">{log.stage}</span>
                          </div>
                        </td>
                        <td className="p-3 max-w-md truncate">
                          <code className="text-slate-350 font-mono text-[10px]">
                            {(() => {
                              if (log.logs.trim().startsWith('{') && log.logs.includes('"telemetryType":"rich_step_log"')) {
                                try {
                                  const parsed = JSON.parse(log.logs);
                                  const attempt = parsed.orchestration?.attempt || 1;
                                  const duration = parsed.orchestration?.durationMs || 0;
                                  return `[Rich Telemetry Log] Attempt ${attempt}/3 completed in ${duration}ms. Click to inspect.`;
                                } catch (e) {}
                              }
                              return log.logs;
                            })()}
                          </code>
                        </td>
                        <td className="p-3">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] uppercase font-bold border ${
                            isFailed
                              ? 'bg-red-500/10 border-red-500/20 text-red-500'
                              : statusLower === 'started'
                              ? 'bg-blue-500/10 border-blue-500/20 text-blue-400'
                              : statusLower === 'skipped'
                              ? 'bg-amber-500/10 border-amber-500/20 text-amber-400'
                              : 'bg-emerald-500/10 border-emerald-500/20 text-emerald-500'
                          }`}>
                            {isFailed ? <XCircle className="w-3 h-3" /> : <CheckCircle className="w-3 h-3" />}
                            {log.status || 'Completed'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Right: Detailed Telemetry Inspector */}
        {selectedLog && (
          <div className="w-1/2 flex flex-col bg-slate-950 border-l border-slate-800 overflow-hidden h-full text-xs">
            {/* Inspector Header */}
            <div className="p-4 border-b border-slate-850 bg-slate-900/20 flex flex-col gap-1.5">
              <div className="flex justify-between items-center w-full">
                <h4 className="font-bold text-slate-100 flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${
                    ['success', 'completed', 'started', 'skipped'].includes((selectedLog.executionMemory?.status || selectedLog.status || 'completed').toLowerCase())
                      ? 'bg-emerald-400'
                      : 'bg-red-500'
                  }`} />
                  Stage: {selectedLog.executionMemory?.stage || 'Unknown'}
                </h4>
                <button 
                  onClick={() => setSelectedLog(null)}
                  className="text-[10px] text-slate-500 hover:text-slate-350 bg-slate-900 border border-slate-800 px-2 py-0.5 rounded"
                >
                  Close
                </button>
              </div>
              <div className="text-[10px] text-slate-500 flex flex-wrap gap-x-4 gap-y-1 font-mono">
                <div><strong>Model:</strong> {selectedLog.orchestration?.model || 'ollama/default'}</div>
                <div><strong>Duration:</strong> {selectedLog.orchestration?.durationMs || 0}ms</div>
                <div><strong>Attempt:</strong> {selectedLog.orchestration?.attempt || 1}/3</div>
              </div>
            </div>

            {/* Sub-tabs Navigation */}
            <div className="flex border-b border-slate-850 bg-slate-900/10 overflow-x-auto no-scrollbar">
              {([
                { id: 'inflow', label: 'Inflow' },
                { id: 'thought', label: 'Thought' },
                { id: 'outflow', label: 'Outflow' },
                { id: 'orchestration', label: 'Stats' },
                { id: 'schema', label: 'Schema' },
                { id: 'ledger', label: 'Ledger' },
                { id: 'memory', label: 'Memory' },
                { id: 'raid', label: 'RAID+' }
              ] as const).map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setTelemetrySubTab(tab.id)}
                  className={`px-3 py-2 text-[10px] font-bold font-mono tracking-wider transition-all border-b-2 ${
                    telemetrySubTab === tab.id
                      ? 'text-indigo-400 border-indigo-400 bg-slate-900/30'
                      : 'text-slate-500 border-transparent hover:text-slate-300 hover:bg-slate-900/10'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Sub-tab Content */}
            <div className="flex-1 overflow-y-auto p-4 bg-slate-950/40 font-mono text-[10px] text-slate-350">
              {telemetrySubTab === 'inflow' && (
                <div className="flex flex-col gap-4">
                  <div>
                    <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">System Instructions</div>
                    <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto max-h-60 whitespace-pre-wrap select-text">
                      {selectedLog.inflow?.systemInstructions || 'N/A'}
                    </pre>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">User Content Context</div>
                    <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto max-h-60 whitespace-pre-wrap select-text">
                      {selectedLog.inflow?.userContent || 'N/A'}
                    </pre>
                  </div>
                </div>
              )}

              {telemetrySubTab === 'thought' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">Raw Model Output</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto whitespace-pre-wrap select-text leading-relaxed text-slate-300">
                    {selectedLog.thought || 'N/A'}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'outflow' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">Parsed JSON Output</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto text-emerald-400 select-text">
                    {selectedLog.outflow ? JSON.stringify(selectedLog.outflow, null, 2) : 'N/A'}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'orchestration' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">Orchestration Stats</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto select-text">
                    {JSON.stringify(selectedLog.orchestration, null, 2)}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'schema' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">JSON Validation Schema</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto select-text">
                    {selectedLog.validationSchema ? JSON.stringify(selectedLog.validationSchema, null, 2) : 'N/A'}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'ledger' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">StageLedger Snapshot</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto select-text">
                    {selectedLog.ledgerState ? JSON.stringify(selectedLog.ledgerState, null, 2) : 'N/A'}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'memory' && (
                <div>
                  <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">Execution Context</div>
                  <pre className="p-3 bg-slate-900 border border-slate-800 rounded overflow-x-auto select-text">
                    {JSON.stringify(selectedLog.executionMemory, null, 2)}
                  </pre>
                </div>
              )}

              {telemetrySubTab === 'raid' && (
                <div className="space-y-4">
                  <div>
                    <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">
                      Prompt &amp; KV-Cache Stability ({telemetry?.raidPlus?.promptEvents?.length ?? 0})
                    </div>
                    {!telemetry?.raidPlus?.promptEvents?.length ? (
                      <div className="p-3 bg-slate-900 border border-slate-800 rounded text-slate-500">
                        No RAID_PROMPT_COMPOSED events recorded for this project yet.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {telemetry.raidPlus.promptEvents.slice(0, 12).map((ev) => (
                          <div key={ev.id} className="p-3 bg-slate-900 border border-slate-800 rounded space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-indigo-400 font-bold">{ev.agentName || ev.stageName}</span>
                              {ev.role && <span className="text-slate-300">({ev.role})</span>}
                              {ev.autonomyTier && (
                                <span className="px-1.5 py-0.5 rounded bg-purple-950/60 text-purple-300 border border-purple-800/40 text-[9px]">
                                  {ev.autonomyTier}{ev.modelTag ? ` · ${ev.modelTag}` : ''}
                                </span>
                              )}
                              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">{ev.mode || 'EXECUTION'}</span>
                              {ev.systemPromptHash && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-800/50">
                                  KV:{ev.systemPromptHash.slice(0, 10)}
                                </span>
                              )}
                              <span className={`px-1.5 py-0.5 rounded ${ev.cacheHit ? 'bg-emerald-900/50 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                                {ev.cacheHit ? 'CACHE HIT' : 'CACHE MISS'}
                              </span>
                              {ev.integrityStatus && (
                                <span className="px-1.5 py-0.5 rounded bg-sky-950/60 text-sky-300">
                                  Gate: {ev.integrityStatus} ({ev.integrityChecksPassed?.length ?? 0} checks)
                                </span>
                              )}
                              {ev.targetFile && <span className="text-amber-300">{ev.targetFile}</span>}
                            </div>

                            {ev.provenanceTags && ev.provenanceTags.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="text-[9px] text-slate-500 mr-1">Provenance:</span>
                                {ev.provenanceTags.map((tag) => (
                                  <span key={tag} className="px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-800/40 text-[9px]">
                                    {tag}
                                  </span>
                                ))}
                              </div>
                            )}

                            {ev.dataSections && ev.dataSections.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="text-[9px] text-slate-500 mr-1">D-Sections:</span>
                                {ev.dataSections.map((sec) => (
                                  <span key={sec} className="px-1.5 py-0.5 rounded bg-slate-800/80 text-slate-300 text-[9px]">
                                    {sec}
                                  </span>
                                ))}
                              </div>
                            )}

                            {(ev.rolePreview || ev.guardrailsPreview || ev.guidelinesPreview || ev.actionPreview || ev.dataPreview) && (
                              <details className="bg-slate-950/70 border border-slate-800/80 rounded p-2">
                                <summary className="cursor-pointer text-[9px] font-bold text-cyan-300 uppercase tracking-wider">
                                  Inspect Full RAID+ Prompt Layers (R · I · A · D · Integrity Gate)
                                </summary>
                                <div className="mt-2 space-y-2 text-[9px]">
                                  {ev.rolePreview && (
                                    <div>
                                      <div className="text-indigo-400 font-bold mb-0.5">R — Role</div>
                                      <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{ev.rolePreview}</pre>
                                    </div>
                                  )}
                                  {ev.guardrailsPreview && (
                                    <div>
                                      <div className="text-rose-400 font-bold mb-0.5">I — Mandatory Guardrails (Static KV Prefix)</div>
                                      <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{ev.guardrailsPreview}</pre>
                                    </div>
                                  )}
                                  {ev.guidelinesPreview && (
                                    <div>
                                      <div className="text-amber-300 font-bold mb-0.5">I — Core &amp; Task Guidelines</div>
                                      <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{ev.guidelinesPreview}</pre>
                                    </div>
                                  )}
                                  {ev.actionPreview && (
                                    <div>
                                      <div className="text-emerald-300 font-bold mb-0.5">A — Action</div>
                                      <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300">{ev.actionPreview}</pre>
                                    </div>
                                  )}
                                  {ev.dataPreview && (
                                    <div>
                                      <div className="text-cyan-300 font-bold mb-0.5">D — Provenance-Tagged Data Preview</div>
                                      <pre className="p-2 bg-slate-900 rounded whitespace-pre-wrap text-slate-300 max-h-48 overflow-y-auto">{ev.dataPreview}</pre>
                                    </div>
                                  )}
                                  {ev.integrityChecksPassed && ev.integrityChecksPassed.length > 0 && (
                                    <div>
                                      <div className="text-sky-300 font-bold mb-0.5">Integrity Gate Checks Passed</div>
                                      <div className="text-slate-400">{ev.integrityChecksPassed.join(' · ')}</div>
                                    </div>
                                  )}
                                </div>
                              </details>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">
                      Semi-Structured Acceptance ({telemetry?.raidPlus?.acceptanceEvents?.length ?? 0})
                    </div>
                    {!telemetry?.raidPlus?.acceptanceEvents?.length ? (
                      <div className="p-3 bg-slate-900 border border-slate-800 rounded text-slate-500">
                        No RAID_ACCEPTANCE_EVALUATED events recorded yet.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {telemetry.raidPlus.acceptanceEvents.slice(0, 12).map((ev) => (
                          <div key={ev.id} className="p-2.5 bg-slate-900 border border-slate-800 rounded space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-indigo-400 font-bold">{ev.stageName}</span>
                              <span className={`px-1.5 py-0.5 rounded font-bold ${
                                ev.status === 'ACCEPTED'
                                  ? 'bg-emerald-950/70 text-emerald-300'
                                  : ev.status === 'ACCEPTED_WITH_WARNINGS'
                                  ? 'bg-amber-950/70 text-amber-300'
                                  : 'bg-rose-950/70 text-rose-300'
                              }`}>
                                {ev.status || 'UNKNOWN'}
                              </span>
                              <span className="text-slate-400">
                                Assumptions: {ev.assumptionsCount ?? 0} · Unresolved: {ev.unresolvedQuestionsCount ?? 0} · Evidence Refs: {ev.evidenceRefsCount ?? 0}
                              </span>
                            </div>
                            {ev.assumptions && ev.assumptions.length > 0 && (
                              <div className="text-amber-300/90 text-[9px]">
                                Assumptions: {ev.assumptions.join(' | ')}
                              </div>
                            )}
                            {ev.unresolvedQuestions && ev.unresolvedQuestions.length > 0 && (
                              <div className="text-rose-300/90 text-[9px]">
                                Unresolved: {ev.unresolvedQuestions.join(' | ')}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="text-slate-400 font-bold mb-1.5 uppercase text-[9px] tracking-wider">
                      Controlled Scope Expansion ({telemetry?.raidPlus?.scopeGrants?.length ?? 0})
                    </div>
                    {!telemetry?.raidPlus?.scopeGrants?.length ? (
                      <div className="p-3 bg-slate-900 border border-slate-800 rounded text-slate-500">
                        No Tier A helper grants or Tier B escalations recorded for the latest run.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {telemetry.raidPlus.scopeGrants.map((g, i) => (
                          <div key={`${g.requestedPath}-${i}`} className="p-2.5 bg-slate-900 border border-slate-800 rounded">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className={`px-1.5 py-0.5 rounded font-bold ${
                                g.granted ? 'bg-emerald-950/70 text-emerald-300' : 'bg-rose-950/70 text-rose-300'
                              }`}>
                                {g.granted ? 'TIER A GRANTED' : g.escalationType || 'TIER B BLOCKED'}
                              </span>
                              <span className="text-slate-200">{g.requestedPath}</span>
                              {g.ownerModule && <span className="text-indigo-300">({g.ownerModule})</span>}
                            </div>
                            <div className="text-slate-400 mt-1 text-[9px]">{g.reason}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
