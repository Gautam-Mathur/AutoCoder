'use client';

/**
 * @fileoverview Workspace Flowchart tab component.
 * Provides a top 11-stage status ribbon and switches between the interactive
 * zoomable Logic & Feature Flow canvas (`LogicFlowchartCanvas`) and the classic
 * 11-Agent Inflow/Outflow grid + live token HUD.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Compass, Cpu, Database, FileCode, GitBranch, Layers, Terminal as TerminalIcon } from 'lucide-react';
import type { LogMessage } from '@/context/AppContext';
import {
  mergeLiveStreamIntoLogicFlow,
  type LogicFlowGraph,
} from '@/lib/agents/ruflo/logic-flow-types';
import { LogicFlowchartCanvas } from './LogicFlowchartCanvas';
import {
  CoderFileProgress,
  extractStageMetrics,
  getFileBasename,
} from './workspace-helpers';

/**
 * Props for `FlowchartTab`.
 */
interface FlowchartTabProps {
  conversationId?: string | null;
  agentOutputs: Record<string, unknown>;
  logs: LogMessage[];
  currentStage: string;
  pipelineStatus: string;
  promptText: string;
  files: string[];
  modules: Array<{ name?: string; responsibility?: string; ownedFiles?: string[]; dependsOn?: string | string[]; supportsFeatures?: string | string[] }>;
  entities: Array<{ name: string; fields?: Array<{ name: string; type: string }> }>;
  streamProgress: {
    agent?: string;
    targetFile?: string;
    tokenCount?: number;
    maxTokens?: number;
    latestText?: string;
    files?: string[];
    entities?: string[];
    apis?: Array<{ method?: string; route?: string }>;
  } | null;
  coderFileProgress?: CoderFileProgress;
  activeStreamingFile?: string | null;
  onOpenFileInCodeExplorer?: (filePath: string) => void;
}

/** Ordered list of the 11 RuFlo pipeline stages. */
const STAGE_ORDER = [
  'Queen',
  'Planner',
  'Architect',
  'System',
  'Designer',
  'Blueprinter',
  'Coder',
  'Tester',
  'Debugger',
  'Security',
  'Reviewer',
];
/** Stages that may execute iteratively across multiple files or repair cycles. */
const DYNAMIC_STAGES = new Set(['Coder', 'Tester', 'Debugger']);
/** Emoji icons displayed on stage pills and pipeline grid cards. */
const STAGE_ICONS: Record<string, string> = {
  Queen: '👑',
  Planner: '📋',
  Architect: '📐',
  System: '⚙️',
  Designer: '🎨',
  Blueprinter: '🗺️',
  Coder: '💻',
  Tester: '🧪',
  Debugger: '🛠️',
  Security: '🛡️',
  Reviewer: '🔍',
};

/**
 * Constructs a minimal client-side `LogicFlowGraph` from prompt, modules, and entities
 * before the server `/logic-flow` endpoint returns a full AST/spec graph.
 */
function buildClientFallbackGraph(props: FlowchartTabProps): LogicFlowGraph {
  const nodes: LogicFlowGraph['nodes'] = [];
  const edges: LogicFlowGraph['edges'] = [];

  if (props.promptText?.trim()) {
    nodes.push({
      id: 'feature:objective',
      label: 'Application Goal',
      subtitle: props.currentStage ? `Stage: ${props.currentStage}` : 'Initialized',
      kind: 'feature',
      lane: 0,
      status: props.pipelineStatus === 'Active' ? 'specifying' : 'planned',
      agentOwner: 'Queen',
      detail: props.promptText.trim().slice(0, 220),
      files: [],
      symbols: [],
      features: ['Core Application'],
    });
  }

  for (const mod of props.modules) {
    if (!mod?.name) continue;
    const id = `module:${mod.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    nodes.push({
      id,
      label: mod.name,
      subtitle: `${Array.isArray(mod.ownedFiles) ? mod.ownedFiles.length : 0} owned files`,
      kind: 'module',
      lane: 1,
      status: 'planned',
      agentOwner: 'Architect',
      detail: mod.responsibility || 'Architecture module',
      files: Array.isArray(mod.ownedFiles) ? mod.ownedFiles : [],
      symbols: [],
      features: [],
    });
    if (nodes[0]?.id === 'feature:objective') {
      edges.push({
        id: `fallback:obj->${id}`,
        source: 'feature:objective',
        target: id,
        kind: 'implements',
        label: 'architected in',
      });
    }
  }

  for (const ent of props.entities) {
    if (!ent?.name) continue;
    nodes.push({
      id: `entity:${ent.name.toLowerCase()}`,
      label: `Model: ${ent.name}`,
      subtitle: `${ent.fields?.length || 0} fields`,
      kind: 'entity',
      lane: 5,
      status: 'planned',
      agentOwner: 'System',
      detail: `Database entity ${ent.name}`,
      files: [],
      symbols: (ent.fields || []).slice(0, 6).map((f) => `${f.name}: ${f.type}`),
      features: [],
    });
  }

  return {
    conversationId: props.conversationId || 'local',
    projectTitle: 'Live Project',
    currentStage: props.currentStage,
    pipelineStatus: props.pipelineStatus,
    nodes,
    edges,
    stats: {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      implementedFiles: nodes.filter((n) => n.status === 'implemented').length,
      plannedFiles: nodes.filter((n) => n.status !== 'implemented').length,
      featuresCount: nodes.filter((n) => n.kind === 'feature').length,
      apisCount: nodes.filter((n) => n.kind === 'api').length,
      entitiesCount: nodes.filter((n) => n.kind === 'entity').length,
    },
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Flowchart tab component combining live logic-flow visualization and the 11-stage
 * inflow/outflow summary view.
 */
export function FlowchartTab(props: FlowchartTabProps) {
  const {
    conversationId,
    agentOutputs,
    logs,
    currentStage,
    pipelineStatus,
    promptText,
    files,
    modules,
    entities,
    streamProgress,
    coderFileProgress,
    activeStreamingFile,
    onOpenFileInCodeExplorer,
  } = props;

  const [viewMode, setViewMode] = useState<'logic' | 'pipeline'>('logic');
  const [serverGraph, setServerGraph] = useState<LogicFlowGraph | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);

  const outputsCount = Object.keys(agentOutputs || {}).length;
  const completedCoderCount = coderFileProgress?.completedFiles?.length || 0;

  /** Manually re-fetches the compiled logic-flow graph from the backend API. */
  const handleManualRefresh = useCallback(async () => {
    if (!conversationId) return;
    setGraphLoading(true);
    try {
      const res = await fetch(`/api/conversations/${conversationId}/logic-flow`);
      if (res.ok) {
        const data = (await res.json()) as { graph?: LogicFlowGraph };
        if (data?.graph) {
          setServerGraph(data.graph);
        }
      }
    } catch {
      // Keep previous graph smoothly during transient network errors
    } finally {
      setGraphLoading(false);
    }
  }, [conversationId]);

  // Fetch updated logic-flow graph whenever outputs, files, stage, or completed Coder files change
  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    fetch(`/api/conversations/${conversationId}/logic-flow`, { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<{ graph?: LogicFlowGraph }>) : null))
      .then((data) => {
        if (data?.graph) setServerGraph(data.graph);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [conversationId, outputsCount, files.length, currentStage, completedCoderCount]);

  // Poll `/logic-flow` every 3s while the pipeline is actively compiling
  useEffect(() => {
    if (!conversationId || pipelineStatus !== 'Active') return;
    const timer = setInterval(() => {
      fetch(`/api/conversations/${conversationId}/logic-flow`)
        .then((res) => (res.ok ? (res.json() as Promise<{ graph?: LogicFlowGraph }>) : null))
        .then((data) => {
          if (data?.graph) setServerGraph(data.graph);
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [conversationId, pipelineStatus]);

  // Overlay live streaming Coder progress onto either the server graph or client fallback graph
  const effectiveGraph = useMemo(() => {
    const base =
      serverGraph ||
      buildClientFallbackGraph({
        conversationId,
        agentOutputs,
        logs,
        currentStage,
        pipelineStatus,
        promptText,
        files,
        modules,
        entities,
        streamProgress,
      });
    return mergeLiveStreamIntoLogicFlow(base, {
      currentStage,
      pipelineStatus,
      activeStreamingFile,
      coderCurrentFile: coderFileProgress?.currentFile,
      completedFiles: coderFileProgress?.completedFiles,
      streamProgress,
    });
  }, [
    serverGraph,
    conversationId,
    agentOutputs,
    logs,
    currentStage,
    pipelineStatus,
    promptText,
    files,
    modules,
    entities,
    activeStreamingFile,
    coderFileProgress?.currentFile,
    coderFileProgress?.completedFiles,
    streamProgress,
  ]);

  const specStagesOnly = STAGE_ORDER.filter((s) => !DYNAMIC_STAGES.has(s));
  const highestCompletedSpecIndex = Math.max(
    -1,
    ...specStagesOnly.map((s) =>
      agentOutputs[s] || logs.some((l) => l.agent === s && l.type === 'AGENT_COMPLETE')
        ? STAGE_ORDER.indexOf(s)
        : -1
    )
  );

  /**
   * Computes completion and active execution state for a given pipeline stage pill/card.
   */
  const getStageState = (stage: string, stageIdx: number) => {
    const outputData = agentOutputs[stage];
    const isDynamic = DYNAMIC_STAGES.has(stage);
    const isCompleted =
      Boolean(outputData) ||
      logs.some((l) => l.agent === stage && l.type === 'AGENT_COMPLETE') ||
      (!isDynamic && highestCompletedSpecIndex >= stageIdx && highestCompletedSpecIndex !== -1);
    const isActive = currentStage === stage && pipelineStatus === 'Active' && (!isCompleted || isDynamic);
    return { outputData, isCompleted, isActive };
  };

  /**
   * Renders the live token streaming HUD (with speculative API/entity/file extraction)
   * or an idle/waiting placeholder when no stream tokens are active.
   */
  const renderLiveHudOrEmpty = () => {
    const latestText = streamProgress?.latestText || '';
    const speculativeApis =
      streamProgress?.apis && streamProgress.apis.length > 0
        ? streamProgress.apis
        : Array.from(latestText.matchAll(/(GET|POST|PUT|DELETE|PATCH)\s+(\/[a-zA-Z0-9_\-\/]+)/gi)).map((m) => ({
            method: m[1].toUpperCase(),
            route: m[2],
          }));

    const speculativeEntities =
      streamProgress?.entities && streamProgress.entities.length > 0
        ? streamProgress.entities
        : Array.from(
            new Set(
              Array.from(latestText.matchAll(/(?:model|entity|table|struct)\s+([A-Z][a-zA-Z0-9]+)/gi)).map((m) => m[1])
            )
          );

    const speculativeFiles =
      streamProgress?.files && streamProgress.files.length > 0
        ? streamProgress.files
        : Array.from(
            new Set(
              Array.from(
                latestText.matchAll(/(?:File:|Path:|`)([a-zA-Z0-9_\-\/]+\.(?:html|css|js|ts|jsx|tsx|json|md))/gi)
              ).map((m) => m[1])
            )
          );

    if (streamProgress) {
      return (
        <div className="w-full max-w-4xl bg-slate-900/60 border border-slate-700/80 rounded-xl p-6 flex flex-col gap-6 shadow-[0_4px_30px_rgba(0,0,0,0.3)] backdrop-blur-md relative overflow-hidden">
          <div className="flex justify-between items-center border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-electric-indigo animate-ping" />
              <span className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                Live Spec Compiler HUD ({currentStage})
              </span>
            </div>
            <div className="text-[10px] text-indigo-400 font-mono">
              {streamProgress.tokenCount || 0} / {streamProgress.maxTokens || 4096} tokens
            </div>
          </div>

          <div className="w-full bg-slate-950 rounded-full h-1.5 overflow-hidden border border-slate-800">
            <div
              className="bg-gradient-to-r from-electric-indigo to-purple-500 h-full transition-all duration-300 ease-out"
              style={{
                width: `${Math.min(100, ((streamProgress.tokenCount || 0) / (streamProgress.maxTokens || 4096)) * 100)}%`,
              }}
            />
          </div>

          <div className="flex flex-col gap-4">
            {speculativeApis.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                  <TerminalIcon className="w-3.5 h-3.5 text-electric-indigo" /> Speculatively Mapped API Routes
                </div>
                <div className="flex flex-col gap-1.5 max-h-40 overflow-y-auto">
                  {speculativeApis.map((api, idx) => (
                    <div
                      key={idx}
                      className="flex gap-2 items-center bg-slate-950/80 border border-slate-800 p-2 rounded-lg font-mono text-[10px]"
                    >
                      <span
                        className={`px-1.5 py-0.5 rounded text-[8px] font-bold ${
                          api.method === 'GET'
                            ? 'bg-blue-950 text-blue-300 border border-blue-800'
                            : 'bg-green-950 text-green-300 border border-green-800'
                        }`}
                      >
                        {api.method}
                      </span>
                      <span className="text-slate-300">{api.route}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {speculativeEntities.length > 0 && (
              <div className="flex flex-col gap-2 mt-2">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                  <Database className="w-3.5 h-3.5 text-cyan-400" /> Speculatively Designed DB Entities
                </div>
                <div className="grid grid-cols-3 gap-2 max-h-40 overflow-y-auto">
                  {speculativeEntities.map((name, idx) => (
                    <div
                      key={idx}
                      className="bg-slate-950 border border-slate-800 p-2 rounded-lg text-[10px] text-center font-bold text-cyan-300"
                    >
                      {name}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {speculativeFiles.length > 0 && (
              <div className="flex flex-col gap-2 mt-2">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-emerald-400" /> Speculatively Planned Files
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">
                  {speculativeFiles.map((file, idx) => (
                    <code
                      key={idx}
                      className="px-1.5 py-0.5 bg-slate-950 border border-slate-800 rounded text-[9px] text-emerald-300 font-mono"
                    >
                      {getFileBasename(file)}
                    </code>
                  ))}
                </div>
              </div>
            )}
          </div>

          {latestText && (
            <div className="flex flex-col gap-2 mt-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 font-mono">
                  <FileCode className="w-3.5 h-3.5 text-electric-indigo" />
                  Compiling Live Code {streamProgress.targetFile ? `➔ ${streamProgress.targetFile}` : `(${currentStage})`}
                </span>
                <span className="text-[9px] text-indigo-400 font-mono font-bold">
                  {latestText.length} bytes compiled live
                </span>
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 font-mono text-[11px] text-slate-200 overflow-y-auto max-h-80 select-text relative shadow-inner leading-relaxed">
                <div className="whitespace-pre-wrap">
                  {latestText}
                  <span className="inline-block w-2 h-3.5 bg-electric-indigo animate-pulse ml-0.5 align-middle" />
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    if (pipelineStatus === 'Active') {
      return (
        <div className="w-full max-w-4xl bg-slate-900/60 border border-slate-700/80 rounded-xl p-6 flex flex-col gap-4 text-center">
          <div className="flex items-center justify-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-electric-indigo animate-ping" />
            <span className="text-xs font-bold text-slate-200 uppercase tracking-wider">Live Spec Compiler Active</span>
          </div>
          <div className="text-sm font-semibold text-indigo-300">
            Executing Stage: <span className="font-mono text-purple-400">{currentStage || 'Initializing...'}</span>
          </div>
        </div>
      );
    }

    if (modules.length === 0 && files.length === 0) {
      return (
        <div className="text-xs text-slate-500 py-12 flex flex-col items-center gap-2 justify-center h-full">
          <Database className="w-12 h-12 text-slate-800" />
          <span>Architecture flowchart will load here after the Architect stage compiles.</span>
        </div>
      );
    }

    return null;
  };

  return (
    <div className="w-full h-full flex flex-col overflow-hidden bg-slate-950">
      {/* Compact Header Strip: Live Pipeline Progress Ribbon + Mode Switcher */}
      <div className="border-b border-slate-800 bg-slate-900/90 px-3 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0">
        {/* Compact 11-Stage Pill Strip */}
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar max-w-full">
          {STAGE_ORDER.map((stage, idx) => {
            const { isCompleted, isActive } = getStageState(stage, idx);
            return (
              <span
                key={stage}
                title={`${stage}: ${isActive ? 'Running' : isCompleted ? 'Completed' : 'Waiting'}`}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9.5px] font-mono shrink-0 ${
                  isActive
                    ? 'bg-indigo-600/25 border-indigo-400 text-indigo-100 font-bold animate-pulse'
                    : isCompleted
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-slate-950 border-slate-800 text-slate-500'
                }`}
              >
                <span aria-hidden="true">{STAGE_ICONS[stage]}</span>
                <span>{stage}</span>
                {isActive && streamProgress?.tokenCount ? (
                  <span className="text-[8.5px] text-indigo-200">({streamProgress.tokenCount}t)</span>
                ) : null}
              </span>
            );
          })}
        </div>

        {/* View Mode Switcher */}
        <div className="flex items-center gap-1 bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-[10px] font-mono shrink-0">
          <button
            type="button"
            onClick={() => setViewMode('logic')}
            aria-pressed={viewMode === 'logic'}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 cursor-pointer transition-colors ${
              viewMode === 'logic'
                ? 'bg-indigo-600 text-white font-bold'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <GitBranch className="w-3 h-3" aria-hidden="true" />
            <span>Logic &amp; Feature Flow</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('pipeline')}
            aria-pressed={viewMode === 'pipeline'}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 cursor-pointer transition-colors ${
              viewMode === 'pipeline'
                ? 'bg-indigo-600 text-white font-bold'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <Layers className="w-3 h-3" aria-hidden="true" />
            <span>11-Agent Inflow/Outflow</span>
          </button>
        </div>
      </div>

      {/* Mode 1: Interactive Zoomable Live Logic Flowchart (Default) */}
      {viewMode === 'logic' ? (
        <div className="flex-1 min-h-0">
          <LogicFlowchartCanvas
            graph={effectiveGraph}
            loading={graphLoading}
            onRefresh={handleManualRefresh}
            onOpenFile={onOpenFileInCodeExplorer}
          />
        </div>
      ) : (
        /* Mode 2: Classic 11-Stage Inflow -> Outflow Grid + HUD */
        <div className="flex-1 overflow-y-auto p-6 flex flex-col gap-6 items-center justify-start">
          <div className="w-full max-w-4xl bg-slate-900/80 border border-electric-indigo/40 rounded-xl p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Compass className="w-5 h-5 text-electric-indigo" />
                <h4 className="text-sm font-bold text-slate-100 uppercase tracking-wider">
                  RuFlo Multi-Agent Live Data Flow (Inflow ➔ Outflow Map)
                </h4>
              </div>
              <span className="bg-electric-indigo/10 border border-electric-indigo/30 text-electric-indigo text-[10px] px-2.5 py-0.5 rounded font-mono font-bold">
                11-Stage Pipeline
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {STAGE_ORDER.map((stage, stageIdx) => {
                const { outputData, isCompleted, isActive } = getStageState(stage, stageIdx);
                const icon = STAGE_ICONS[stage] || '🤖';
                const metrics = extractStageMetrics(stage, outputData, promptText, files);

                return (
                  <div
                    key={stage}
                    className={`p-3 rounded-lg border flex flex-col gap-2 transition-all ${
                      isActive
                        ? 'bg-indigo-950/40 border-electric-indigo animate-pulse'
                        : isCompleted
                        ? 'bg-slate-950/80 border-slate-800'
                        : 'bg-slate-950/40 border-slate-900 opacity-60'
                    }`}
                  >
                    <div className="flex justify-between items-center text-xs font-bold">
                      <span className="flex items-center gap-1.5">
                        <span>{icon}</span>
                        <span className="text-slate-200">{stage}</span>
                      </span>
                      <span
                        className={`text-[9px] px-1.5 py-0.5 rounded font-mono font-bold ${
                          isActive
                            ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'
                            : isCompleted
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-slate-900 text-slate-500'
                        }`}
                      >
                        {isActive ? 'COMPILING...' : isCompleted ? 'DONE' : 'WAITING'}
                      </span>
                    </div>

                    <div className="text-[10px] bg-slate-900/60 p-2 rounded border border-slate-800 flex flex-col gap-1">
                      <span className="text-[9px] font-bold text-indigo-400 uppercase tracking-wider">📥 Inflow</span>
                      <span className="text-slate-400 truncate">
                        {metrics
                          ? metrics.inflow
                          : stage === 'Queen'
                          ? promptText
                            ? `Prompt (${promptText.length} chars)`
                            : 'Natural User Prompt'
                          : 'Upstream Context'}
                      </span>
                    </div>

                    <div className="text-[10px] bg-slate-900/60 p-2 rounded border border-slate-800 flex flex-col gap-1">
                      <span className="text-[9px] font-bold text-emerald-400 uppercase tracking-wider">📤 Outflow</span>
                      <span className="text-slate-300 truncate">
                        {!outputData && streamProgress && streamProgress.agent === stage
                          ? `Streaming tokens (${streamProgress.tokenCount || 0})...`
                          : !outputData
                          ? 'Pending execution...'
                          : metrics
                          ? metrics.outflow
                          : 'Output synthesized successfully'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {renderLiveHudOrEmpty()}

          {entities.length > 0 && (
            <div className="w-full max-w-4xl bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col gap-3">
              <h5 className="text-xs font-bold text-slate-300 border-b border-slate-800 pb-2 flex items-center gap-2">
                <Database className="w-4 h-4 text-cyan-400" /> Database Entities Schema
              </h5>
              <div className="grid grid-cols-3 gap-2">
                {entities.map((entity) => (
                  <div key={entity.name} className="bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[10px]">
                    <div className="font-bold text-cyan-300 mb-1">{entity.name}</div>
                    <div className="flex flex-col text-slate-400 gap-0.5 font-mono">
                      {entity.fields?.map((f) => (
                        <div key={f.name}>
                          {f.name}: {f.type}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
