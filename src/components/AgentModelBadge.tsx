'use client';

/**
 * @fileoverview Reusable UI components for displaying per-agent LLM model assignments
 * and the 11-agent routing matrix with optional Ollama model download triggers.
 */

import React from 'react';
import { AgentModelAssignment } from '@/context/AppContext';

/**
 * Compact badge displaying an agent's assigned model tag, parameter tier (7B/14B/30B),
 * installation status, or deterministic-only execution mode.
 *
 * @param props.assignment - Resolved model assignment metadata for an agent.
 * @param props.compact - When true, renders smaller padding and font sizing for inline headers.
 */
export function AgentModelBadge({
  assignment,
  compact = false,
}: {
  assignment?: AgentModelAssignment;
  compact?: boolean;
}) {
  if (!assignment) return null;

  // Deterministic stages (e.g., Blueprinter, Tester) do not invoke an LLM
  if (assignment.deterministicOnly) {
    return (
      <span
        title={`${assignment.agentName} executes deterministically without an LLM`}
        className={`inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 font-mono text-emerald-300 ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-2 py-0.5 text-[10px]'
        }`}
      >
        deterministic
      </span>
    );
  }

  // Color-code badge border and text by parameter tier
  const tierStyle =
    assignment.modelTier === '30B'
      ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
      : assignment.modelTier === '14B'
      ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
      : 'border-indigo-500/40 bg-indigo-500/10 text-indigo-300';

  return (
    <span
      title={`${assignment.agentName} -> ${assignment.provider}:${assignment.modelTag} (${assignment.modelTier || '14B'} tier, temp=${assignment.temperature}, ${assignment.isInstalled ? 'installed' : 'auto-pulls on run'})`}
      className={`inline-flex items-center gap-1 rounded border font-mono ${tierStyle} ${
        compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-2 py-0.5 text-[10px]'
      }`}
    >
      <span className="truncate max-w-[140px]">{assignment.modelTag}</span>
      {assignment.modelTier && (
        <span className="opacity-75 text-[8px] uppercase">{assignment.modelTier}</span>
      )}
      {!assignment.isInstalled && (
        <span className="text-[8px] text-amber-400" title="Will auto-download on run">
          ↓
        </span>
      )}
    </span>
  );
}

/**
 * Renders a full routing table listing all registered agents, their assigned tier,
 * provider/model tag, temperature/token limits, and local installation status.
 *
 * @param props.agentModels - Map of agent names to their `AgentModelAssignment`.
 * @param props.title - Optional table heading override.
 * @param props.onPullModel - Optional callback to trigger downloading a missing Ollama model.
 * @param props.pullingModel - Tag of the model currently being downloaded, if any.
 * @param props.pullStatus - Live progress text from the model pull stream.
 */
export function AgentModelRoutingTable({
  agentModels,
  title = 'Agent-to-Model Routing Matrix (11 Agents)',
  onPullModel,
  pullingModel,
  pullStatus,
}: {
  agentModels: Record<string, AgentModelAssignment>;
  title?: string;
  onPullModel?: (modelTag: string) => void;
  pullingModel?: string | null;
  pullStatus?: string;
}) {
  const rows = Object.values(agentModels || {});
  if (rows.length === 0) return null;

  return (
    <div className="bg-slate-900 border border-slate-700 rounded-lg p-5 flex flex-col gap-3">
      <div className="flex items-center justify-between border-b border-slate-800 pb-2.5 gap-2 flex-wrap">
        <h3 className="text-xs font-bold text-on-surface uppercase tracking-wider">{title}</h3>
        <div className="flex items-center gap-3">
          {pullStatus && (
            <span className="text-[10px] font-mono text-amber-300">{pullStatus}</span>
          )}
          <span className="text-[10px] font-mono text-slate-400">{rows.length} registered agents</span>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left font-mono text-[11px] border-collapse">
          <thead>
            <tr className="border-b border-slate-800 text-[10px] text-slate-500 uppercase">
              <th className="py-1.5 pr-3">Agent</th>
              <th className="py-1.5 px-3">Tier</th>
              <th className="py-1.5 px-3">Assigned Model</th>
              <th className="py-1.5 px-3">Temp / Max</th>
              <th className="py-1.5 pl-3 text-right">Availability</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.agentName} className="border-b border-slate-800/60 last:border-none hover:bg-slate-950/40">
                <td className="py-2 pr-3 font-bold text-slate-200">{a.agentName}</td>
                <td className="py-2 px-3">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] uppercase ${
                      a.deterministicOnly
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : a.modelTier === '30B'
                        ? 'bg-amber-500/15 text-amber-300'
                        : a.modelTier === '14B'
                        ? 'bg-cyan-500/15 text-cyan-300'
                        : 'bg-indigo-500/15 text-indigo-300'
                    }`}
                  >
                    {a.deterministicOnly ? 'NONE' : a.modelTier || '14B'}
                  </span>
                </td>
                <td className="py-2 px-3 text-cyan-300">
                  {a.deterministicOnly ? 'deterministic (no LLM)' : `${a.provider}:${a.modelTag}`}
                </td>
                <td className="py-2 px-3 text-slate-400">
                  {a.deterministicOnly ? '—' : `${a.temperature} / ${a.maxTokens}`}
                </td>
                <td className="py-2 pl-3 text-right">
                  {a.deterministicOnly ? (
                    <span className="text-emerald-400 text-[10px]">Local Runtime</span>
                  ) : a.isInstalled ? (
                    <span className="text-emerald-400 text-[10px]">Installed</span>
                  ) : onPullModel ? (
                    <button
                      type="button"
                      disabled={Boolean(pullingModel)}
                      onClick={() => onPullModel(a.modelTag)}
                      className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 text-[10px] disabled:opacity-50"
                    >
                      {pullingModel === a.modelTag ? 'Pulling...' : 'Pull Model'}
                    </button>
                  ) : (
                    <span className="text-amber-400 text-[10px]">Auto-pull on run</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
