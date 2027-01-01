'use client';

/**
 * @fileoverview Live status banners displayed above the workspace console log feed.
 * Shows model residency transitions (loading/loaded/unloading), inflow reading strips
 * (files + tools), outflow synthesis progress, and live LLM token streaming previews.
 */

import React from 'react';
import {
  CoderFileProgress,
  type InflowToolActivity,
  type ModelResidencyStatus,
  STAGE_OUTPUT_FILES,
} from './workspace-helpers';

/**
 * Props for `StageStatusBanners`.
 */
interface StageStatusBannersProps {
  pipelineStatus: string;
  agentActivityState: 'idle' | 'reading_inflow' | 'synthesizing_outflow';
  currentStage: string;
  coderFileProgress: CoderFileProgress;
  activeStreamingFile: string | null;
  inflowDetail: string;
  inflowFiles: string[];
  inflowTools: InflowToolActivity[];
  modelResidencyStatus: ModelResidencyStatus | null;
  streamingFileContent: string;
  streamProgress: any;
}

/**
 * Renders stacked contextual banners tracking active model residency, inflow ingestion,
 * outflow synthesis, and live token generation inside the left workspace pane.
 */
export function StageStatusBanners({
  pipelineStatus,
  agentActivityState,
  currentStage,
  coderFileProgress,
  activeStreamingFile,
  inflowDetail,
  inflowFiles,
  inflowTools,
  modelResidencyStatus,
  streamingFileContent,
  streamProgress,
}: StageStatusBannersProps) {
  const activeInflowToolItems = inflowTools.filter((t) => t.isInflow);
  const showInflowStrip =
    pipelineStatus === 'Active' && (inflowFiles.length > 0 || activeInflowToolItems.length > 0);

  return (
    <>
      {pipelineStatus === 'Active' && modelResidencyStatus && (
        <div
          className={`border-b px-3 py-1.5 flex items-center justify-between text-[10px] font-mono select-none ${
            modelResidencyStatus.phase === 'unloading' || modelResidencyStatus.phase === 'evict_failed'
              ? 'bg-rose-950/60 border-rose-800/70 text-rose-200'
              : modelResidencyStatus.phase === 'loading'
              ? 'bg-sky-950/70 border-sky-700/70 text-sky-200'
              : modelResidencyStatus.phase === 'unloaded'
              ? 'bg-amber-950/50 border-amber-800/70 text-amber-200'
              : 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2 truncate">
            {(modelResidencyStatus.phase === 'loading' || modelResidencyStatus.phase === 'unloading') && (
              <span
                className={`w-2 h-2 rounded-full animate-ping flex-shrink-0 ${
                  modelResidencyStatus.phase === 'unloading' ? 'bg-rose-400' : 'bg-sky-400'
                }`}
              />
            )}
            <span className="font-bold">
              {modelResidencyStatus.phase === 'unloading'
                ? `🔄 Unloading Model: ${modelResidencyStatus.model}`
                : modelResidencyStatus.phase === 'unloaded'
                ? `💤 Unloaded: ${modelResidencyStatus.model}${modelResidencyStatus.targetModel ? ` → ${modelResidencyStatus.targetModel}` : ''}`
                : modelResidencyStatus.phase === 'evict_failed'
                ? `⚠️ Unload Failed: ${modelResidencyStatus.model}`
                : modelResidencyStatus.phase === 'loading'
                ? `⏳ Loading Model: ${modelResidencyStatus.model}`
                : `✅ Model Loaded: ${modelResidencyStatus.model}`}
            </span>
            {modelResidencyStatus.agentName && (
              <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-900/70 border border-slate-700/60 text-slate-300">
                Agent: {modelResidencyStatus.agentName}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 text-[9px] text-slate-300 flex-shrink-0">
            {modelResidencyStatus.phase === 'loaded' && (modelResidencyStatus.durationMs ?? 0) >= 200 && (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                {(modelResidencyStatus.durationMs! / 1000).toFixed(1)}s load
              </span>
            )}
            {modelResidencyStatus.phase === 'loaded' && (modelResidencyStatus.durationMs ?? 0) < 200 && (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                resident
              </span>
            )}
            {modelResidencyStatus.residentModels && modelResidencyStatus.residentModels.length > 0 && (
              <span className="hidden sm:inline text-slate-400 truncate max-w-[220px]">
                RAM: {modelResidencyStatus.residentModels.join(', ')}
              </span>
            )}
          </div>
        </div>
      )}

      {pipelineStatus === 'Active' && agentActivityState === 'reading_inflow' && (
        <div className="bg-sky-950/70 border-b border-sky-800/80 px-3 py-2 flex flex-col gap-1 text-[10px] font-mono select-none">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sky-300">
              <span className="w-2 h-2 rounded-full bg-sky-400 animate-ping" />
              <span className="font-bold">
                📥 {currentStage} Reading Inflow
                {currentStage === 'Coder' && (coderFileProgress.currentFile || activeStreamingFile)
                  ? ` for "${coderFileProgress.currentFile || activeStreamingFile}"${coderFileProgress.fileIndex && coderFileProgress.totalFiles ? ` (${coderFileProgress.fileIndex} of ${coderFileProgress.totalFiles})` : ''}:`
                  : ':'}
              </span>
            </div>
            <span className="text-[9px] bg-sky-900/60 border border-sky-700/50 text-sky-200 px-1.5 py-0.5 rounded font-mono">
              {currentStage === 'Coder' && (coderFileProgress.currentFile || activeStreamingFile)
                ? `File: ${coderFileProgress.currentFile || activeStreamingFile}`
                : 'Context Ingestion'}
            </span>
          </div>
          <div className="text-slate-300 bg-slate-900/80 border border-sky-900/50 rounded p-1.5 text-[9.5px] leading-relaxed break-words font-mono">
            {inflowDetail || 'Ingesting upstream stage specification artifacts and user constraints'}
          </div>
        </div>
      )}

      {showInflowStrip && (
        <div className="bg-sky-950/35 border-b border-sky-800/50 px-3 py-1.5 flex flex-wrap items-center gap-1.5 text-[9.5px] font-mono select-none">
          <span className="text-sky-300 font-bold uppercase tracking-wide flex items-center gap-1 mr-1">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
            Inflowing:
          </span>
          {inflowFiles.map((f) => (
            <span
              key={`inflow-file-${f}`}
              className="px-1.5 py-0.5 rounded bg-sky-400/15 border border-sky-400/35 text-sky-100 shadow-sm shadow-sky-500/10"
              title={`Inflowing file: ${f}`}
            >
              📄 {f}
            </span>
          ))}
          {activeInflowToolItems.map((t, idx) => (
            <span
              key={`inflow-tool-${t.toolName}-${t.targetPath || idx}`}
              className={`px-1.5 py-0.5 rounded border flex items-center gap-1 ${
                t.status === 'running'
                  ? 'bg-sky-400/20 border-sky-300/60 text-sky-100 animate-pulse shadow-sm shadow-sky-400/20'
                  : t.status === 'failed'
                  ? 'bg-rose-500/15 border-rose-400/40 text-rose-200'
                  : 'bg-sky-500/12 border-sky-400/30 text-sky-200'
              }`}
              title={t.targetPath ? `${t.toolName}(${t.targetPath})` : t.toolName}
            >
              <span>{t.status === 'running' ? '⚡' : '🔧'}</span>
              <span className="font-semibold">{t.toolName}</span>
              {t.targetPath && <span className="text-sky-300/90 max-w-[140px] truncate">({t.targetPath})</span>}
            </span>
          ))}
        </div>
      )}

      {pipelineStatus === 'Active' && agentActivityState === 'synthesizing_outflow' && (
        <div className="bg-amber-950/70 border-b border-amber-800/80 px-3 py-2 flex flex-col gap-1 text-[10px] font-mono select-none">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-amber-300">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
              <span className="font-bold">📤 {currentStage} Synthesizing Outflow:</span>
            </div>
            <span className="text-[9px] bg-amber-900/60 border border-amber-700/50 text-amber-200 px-1.5 py-0.5 rounded font-mono">
              {currentStage === 'Coder' && (coderFileProgress.currentFile || activeStreamingFile)
                ? `File ${coderFileProgress.fileIndex || 1} of ${coderFileProgress.totalFiles || 1}: ${coderFileProgress.currentFile || activeStreamingFile}`
                : `Target: ${activeStreamingFile || (currentStage && STAGE_OUTPUT_FILES[currentStage]) || 'Outflow Artifact'}`}
            </span>
          </div>
          <div className="text-amber-200/90 bg-slate-900/80 border border-amber-900/50 rounded p-1.5 text-[9.5px] leading-relaxed break-words font-mono flex items-center justify-between">
            <span>
              {currentStage === 'Coder' ? '💻 Coder Building: ' : 'Streaming live tokens into '}
              <strong className="text-amber-400 font-bold">
                {activeStreamingFile || coderFileProgress.currentFile || (currentStage && STAGE_OUTPUT_FILES[currentStage])}
              </strong>
              {currentStage === 'Coder' && coderFileProgress.fileIndex && coderFileProgress.totalFiles && (
                <span className="text-amber-300 font-semibold ml-1.5">
                  ({coderFileProgress.fileIndex} of {coderFileProgress.totalFiles})
                </span>
              )}
            </span>
            {streamingFileContent && <span className="text-[9px] text-slate-400 font-normal">{streamingFileContent.length.toLocaleString()} bytes</span>}
          </div>
        </div>
      )}

      {streamProgress && (
        <div className="bg-slate-950 border-b border-slate-800 px-3 py-2 flex flex-col gap-1.5 select-none transition-all">
          <div className="flex justify-between items-center text-[9px] font-mono text-slate-400">
            <span className="text-electric-indigo font-bold flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-electric-indigo animate-ping" />
              🧠 {currentStage} Agent Thinking &amp; Generating...
            </span>
            <span className="bg-slate-900 border border-slate-700 px-1.5 py-0.5 rounded text-slate-300 font-mono font-bold">
              {streamProgress.tokenCount} / {streamProgress.maxTokens} tkn
            </span>
          </div>
          <div className="w-full bg-slate-900 rounded-full h-1.5 overflow-hidden border border-slate-800">
            <div
              className="bg-gradient-to-r from-electric-indigo via-purple-500 to-emerald-400 h-full transition-all duration-300"
              style={{ width: `${Math.min(100, (streamProgress.tokenCount / (streamProgress.maxTokens || 1)) * 100)}%` }}
            />
          </div>
          {streamProgress.latestText && (
            <div className="mt-1 bg-slate-900/90 border border-indigo-500/30 rounded p-2.5 text-[10px] font-mono text-slate-300 max-h-36 overflow-y-auto whitespace-pre-wrap scrollbar-thin shadow-inner">
              <div className="flex justify-between items-center text-[8px] uppercase tracking-wider mb-1.5 text-indigo-400 font-bold border-b border-slate-800 pb-1">
                <span>⚡ LIVE REASONING &amp; TOKEN FEED {streamProgress.targetFile ? `(Target: ${streamProgress.targetFile})` : `(${currentStage})`}</span>
                <span className="text-slate-500 font-normal">{(streamProgress.latestText || '').length} bytes</span>
              </div>
              <div className="text-slate-200 leading-relaxed font-mono">
                {streamProgress.latestText.slice(-800)}
                <span className="inline-block w-1.5 h-3 bg-electric-indigo ml-0.5 animate-pulse" />
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
