'use client';

/**
 * @fileoverview Workspace Code Explorer tab component.
 * Combines a hierarchical VFS file tree (highlighting live inflow/outflow/completed files)
 * with a read-only Monaco Editor displaying live streaming cursor decorations.
 */

import React, { useEffect, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import { ChevronDown, ChevronRight, Database, Download, FileCode, Folder, FolderOpen, Settings } from 'lucide-react';
import {
  buildFileTree,
  CoderFileProgress,
  FileNode,
  getEditorLanguage,
  type InflowToolActivity,
  normalizeFilePath,
  STAGE_INFLOW_FILES,
} from './workspace-helpers';

/**
 * Props for `CodeExplorerTab`.
 */
interface CodeExplorerTabProps {
  conversationId: string | null;
  activeTitle: string;
  files: string[];
  selectedFile: string | null;
  fileContent: string;
  expandedDirs: Record<string, boolean>;
  toggleDir: (dirPath: string) => void;
  onSelectFile: (filepath: any) => void;
  activeStreamingFile: string | null;
  agentActivityState: 'idle' | 'reading_inflow' | 'synthesizing_outflow';
  pipelineStatus: string;
  currentStage: string;
  coderFileProgress: CoderFileProgress;
  inflowDetail: string;
  inflowFiles: string[];
  inflowTools: InflowToolActivity[];
}

/**
 * Returns a color-coded file icon matching the given filename extension.
 */
function getFileIcon(fileName: string) {
  const ext = fileName.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return <FileCode className="w-3.5 h-3.5 text-blue-400 flex-shrink-0" />;
    case 'js':
    case 'jsx':
      return <FileCode className="w-3.5 h-3.5 text-yellow-500 flex-shrink-0" />;
    case 'json':
      return <Settings className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />;
    case 'html':
      return <FileCode className="w-3.5 h-3.5 text-orange-500 flex-shrink-0" />;
    case 'css':
      return <FileCode className="w-3.5 h-3.5 text-pink-400 flex-shrink-0" />;
    default:
      return <FileCode className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />;
  }
}

/**
 * Diffs `prevText` and `nextText` by shared prefix/suffix lines to locate the exact
 * 1-based line and column where streaming tokens are currently inserting code.
 */
function computeLiveEditCursor(
  prevText: string,
  nextText: string
): { lineNumber: number; column: number } | null {
  const nextLines = nextText.split('\n');
  if (!prevText) {
    let idx = nextLines.length - 1;
    while (idx > 0 && nextLines[idx].length === 0) idx--;
    return { lineNumber: idx + 1, column: nextLines[idx].length + 1 };
  }

  const prevLines = prevText.split('\n');
  let prevEnd = prevLines.length;
  while (prevEnd > 0 && prevLines[prevEnd - 1].trim() === '') prevEnd--;
  let nextEnd = nextLines.length;
  while (nextEnd > 0 && nextLines[nextEnd - 1].trim() === '') nextEnd--;

  let prefixCount = 0;
  const minLen = Math.min(prevEnd, nextEnd);
  while (prefixCount < minLen && prevLines[prefixCount] === nextLines[prefixCount]) {
    prefixCount++;
  }

  let suffixCount = 0;
  while (
    suffixCount < minLen - prefixCount &&
    prevLines[prevEnd - 1 - suffixCount] === nextLines[nextEnd - 1 - suffixCount]
  ) {
    suffixCount++;
  }

  if (prefixCount === nextEnd && prevEnd === nextEnd) {
    return null;
  }

  const lastChangedIdx = Math.min(
    Math.max(0, nextEnd - 1),
    Math.max(prefixCount, nextEnd - 1 - suffixCount)
  );
  const nextLine = nextLines[lastChangedIdx] ?? '';

  if (prevEnd === nextEnd && lastChangedIdx === prefixCount) {
    const prevLine = prevLines[lastChangedIdx] ?? '';
    let charSuffix = 0;
    const minChars = Math.min(prevLine.length, nextLine.length);
    while (
      charSuffix < minChars &&
      prevLine[prevLine.length - 1 - charSuffix] === nextLine[nextLine.length - 1 - charSuffix]
    ) {
      charSuffix++;
    }
    return {
      lineNumber: lastChangedIdx + 1,
      column: Math.max(1, nextLine.length - charSuffix + 1),
    };
  }

  return {
    lineNumber: lastChangedIdx + 1,
    column: nextLine.length + 1,
  };
}

/**
 * Renders the file tree sidebar, project ZIP export button, inflow tool strip,
 * and Monaco Editor with live streaming line/cursor decorations.
 */
export function CodeExplorerTab({
  conversationId,
  activeTitle,
  files,
  selectedFile,
  fileContent,
  expandedDirs,
  toggleDir,
  onSelectFile,
  activeStreamingFile,
  agentActivityState,
  pipelineStatus,
  currentStage,
  coderFileProgress,
  inflowDetail,
  inflowFiles,
  inflowTools,
}: CodeExplorerTabProps) {
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const monacoRef = useRef<Parameters<OnMount>[1] | null>(null);
  const decorationsRef = useRef<ReturnType<Parameters<OnMount>[0]['createDecorationsCollection']> | null>(null);
  const prevStreamingFileRef = useRef<string | null>(null);
  const prevStreamingContentRef = useRef<string>('');
  const [editorReady, setEditorReady] = useState(false);
  const [liveCursorPos, setLiveCursorPos] = useState<{ lineNumber: number; column: number } | null>(null);

  /** Captures Monaco editor/instance references and initializes the live cursor decoration collection. */
  const handleEditorMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    decorationsRef.current = editor.createDecorationsCollection([]);
    setEditorReady(true);
  };

  // Update Monaco live-edit line highlight and blinking cursor while the selected file streams
  useEffect(() => {
    const isLiveStreamingSelected =
      Boolean(selectedFile) &&
      activeStreamingFile === selectedFile &&
      agentActivityState === 'synthesizing_outflow' &&
      fileContent.length > 0;

    if (!isLiveStreamingSelected) {
      decorationsRef.current?.clear();
      prevStreamingFileRef.current = selectedFile || null;
      prevStreamingContentRef.current = selectedFile ? fileContent : '';
      setLiveCursorPos(null);
      return;
    }

    if (!editorReady) return;
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const decorations = decorationsRef.current;
    const model = editor?.getModel();
    if (!editor || !monaco || !decorations || !model) return;

    const prevText =
      prevStreamingFileRef.current === selectedFile ? prevStreamingContentRef.current : '';
    const computed = computeLiveEditCursor(prevText, fileContent);
    prevStreamingFileRef.current = selectedFile;
    prevStreamingContentRef.current = fileContent;

    const pos = computed ?? liveCursorPos;
    if (!pos) return;
    if (computed) {
      setLiveCursorPos(computed);
    }

    const lineNumber = Math.min(Math.max(1, pos.lineNumber), model.getLineCount());
    const column = Math.min(Math.max(1, pos.column), model.getLineMaxColumn(lineNumber));

    decorations.set([
      {
        range: new monaco.Range(lineNumber, 1, lineNumber, 1),
        options: {
          isWholeLine: true,
          className: 'autocoder-live-line',
        },
      },
      {
        range: new monaco.Range(lineNumber, column, lineNumber, column),
        options: {
          beforeContentClassName: 'autocoder-live-cursor',
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      },
    ]);

    editor.revealLineInCenterIfOutsideViewport(lineNumber, monaco.editor.ScrollType.Smooth);
  }, [fileContent, selectedFile, activeStreamingFile, agentActivityState, editorReady]);

  /**
   * Recursively renders a directory or file node in the file explorer tree with
   * live INFLOW / TARGET / OUTFLOW / DONE status badges.
   */
  const renderFileNode = (node: FileNode, depth = 0): React.ReactNode => {
    if (node.isDirectory) {
      const isExpanded = !!expandedDirs[node.path];
      return (
        <div key={node.path} className="flex flex-col">
          <button
            onClick={() => toggleDir(node.path)}
            style={{ paddingLeft: `${depth * 12 + 8}px` }}
            className="w-full py-1 pr-3 flex items-center gap-1.5 text-[11px] font-mono text-slate-350 hover:bg-slate-800/60 transition-colors text-left group select-none cursor-pointer"
          >
            {isExpanded ? (
              <ChevronDown className="w-3 h-3 text-slate-500 group-hover:text-slate-300 transition-colors" />
            ) : (
              <ChevronRight className="w-3 h-3 text-slate-500 group-hover:text-slate-300 transition-colors" />
            )}
            {isExpanded ? (
              <FolderOpen className="w-3.5 h-3.5 text-blue-400/80 flex-shrink-0" />
            ) : (
              <Folder className="w-3.5 h-3.5 text-blue-400/80 flex-shrink-0" />
            )}
            <span className="truncate group-hover:text-white transition-colors">{node.name}</span>
          </button>
          {isExpanded && node.children && (
            <div className="flex flex-col">{node.children.map((child) => renderFileNode(child, depth + 1))}</div>
          )}
        </div>
      );
    }

    const isSelected = selectedFile === node.path;
    const isOutflow = activeStreamingFile === node.path && agentActivityState === 'synthesizing_outflow';
    const isInflow =
      pipelineStatus === 'Active' &&
      (agentActivityState === 'reading_inflow' || agentActivityState === 'synthesizing_outflow') &&
      !isOutflow &&
      (inflowFiles.includes(node.path) || (STAGE_INFLOW_FILES[currentStage] || []).includes(node.path));
    const isTargetPreparing = activeStreamingFile === node.path && agentActivityState === 'reading_inflow';
    const isCoderDone = (coderFileProgress.completedFiles || []).some(
      (cf) => cf === node.path || normalizeFilePath(cf) === node.path
    );

    return (
      <button
        key={node.path}
        onClick={() => onSelectFile(node.path)}
        style={{ paddingLeft: `${depth * 12 + 20}px` }}
        className={`w-full py-1 pr-3 flex items-center justify-between text-[11px] font-mono hover:bg-slate-800/60 transition-colors text-left group cursor-pointer ${
          isSelected
            ? 'bg-slate-800 text-electric-indigo font-semibold border-r-2 border-electric-indigo'
            : isInflow
            ? 'bg-sky-500/12 border-l-2 border-sky-400/75 text-sky-100'
            : 'text-slate-400'
        }`}
      >
        <div className="flex items-center gap-1.5 truncate">
          {getFileIcon(node.name)}
          <span className={`truncate group-hover:text-slate-200 transition-colors ${isSelected ? 'text-electric-indigo' : ''}`}>
            {node.name}
          </span>
        </div>
        {isOutflow && (
          <span className="flex items-center gap-1 text-[9px] font-bold text-amber-400 bg-amber-500/10 border border-amber-500/30 px-1 py-0.2 rounded animate-pulse">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping"></span>
            {currentStage === 'Coder' && coderFileProgress.fileIndex && coderFileProgress.totalFiles
              ? `CODING (${coderFileProgress.fileIndex}/${coderFileProgress.totalFiles})`
              : 'OUTFLOW'}
          </span>
        )}
        {!isOutflow && isTargetPreparing && (
          <span className="flex items-center gap-1 text-[9px] font-bold text-indigo-400 bg-indigo-500/10 border border-indigo-500/30 px-1 py-0.2 rounded">
            <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse"></span>
            {currentStage === 'Coder' && coderFileProgress.fileIndex && coderFileProgress.totalFiles
              ? `TARGET (${coderFileProgress.fileIndex}/${coderFileProgress.totalFiles})`
              : 'TARGET'}
          </span>
        )}
        {!isOutflow && !isTargetPreparing && isCoderDone && (
          <span className="flex items-center gap-1 text-[9px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-1 py-0.2 rounded">
            <span>✓</span>
            DONE
          </span>
        )}
        {isInflow && (
          <span className="flex items-center gap-1 text-[9px] font-bold text-sky-400 bg-sky-500/10 border border-sky-500/30 px-1 py-0.2 rounded animate-pulse">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-ping"></span>
            INFLOW
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="w-full h-full flex overflow-hidden">
      <div className="w-48 bg-slate-900 border-r border-slate-700 flex flex-col overflow-y-auto flex-shrink-0">
        <div className="p-2 border-b border-slate-805 text-[10px] font-mono font-bold text-slate-400 flex justify-between items-center select-none">
          <span>FILE EXPLORER</span>
          {files.length > 0 && conversationId && (
            <a
              href={`/api/conversations/${conversationId}/download`}
              download
              className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors flex items-center justify-center cursor-pointer"
              title="Download Project ZIP"
            >
              <Download className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
        {files.length === 0 ? (
          <div className="p-4 text-[10px] text-slate-500">No files generated yet.</div>
        ) : (
          <div className="py-2 flex flex-col gap-0.5">
            <div className="px-3 py-1.5 text-[10px] font-mono font-bold text-slate-400 flex items-center gap-1.5 uppercase tracking-wide border-b border-slate-800 mb-1 select-none">
              <Database className="w-3 h-3 text-electric-indigo" />
              <span className="truncate">{activeTitle || 'project-root'}</span>
            </div>
            {buildFileTree(files).children?.map((child) => renderFileNode(child, 0))}
            {pipelineStatus === 'Active' && inflowTools.some((t) => t.isInflow) && (
              <div className="mt-2 mx-2 p-2 rounded bg-sky-950/40 border border-sky-500/25 flex flex-col gap-1">
                <span className="text-[9px] font-mono font-bold text-sky-300 uppercase tracking-wide flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                  Inflow Tools
                </span>
                <div className="flex flex-wrap gap-1">
                  {inflowTools
                    .filter((t) => t.isInflow)
                    .map((t, idx) => (
                      <span
                        key={`${t.toolName}-${idx}`}
                        className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                          t.status === 'running'
                            ? 'bg-sky-400/20 border-sky-300/60 text-sky-100 animate-pulse'
                            : 'bg-sky-500/12 border-sky-400/30 text-sky-200'
                        }`}
                        title={t.targetPath ? `${t.toolName}(${t.targetPath})` : t.toolName}
                      >
                        {t.toolName}
                      </span>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 h-full overflow-hidden flex flex-col bg-slate-950">
        {selectedFile && (
          <div className="p-2 border-b border-slate-800 text-[11px] font-mono text-slate-400 bg-slate-950 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-slate-500">Active:</span>
              <span className="text-slate-200 font-semibold">{selectedFile}</span>
              {currentStage === 'Coder' && (selectedFile === coderFileProgress.currentFile || selectedFile === activeStreamingFile) && (
                <span className="px-1.5 py-0.5 bg-emerald-500/10 border border-emerald-500/30 rounded text-[9.5px] text-emerald-400 font-bold flex items-center gap-1">
                  💻 Current Coder Target
                  {coderFileProgress.fileIndex && coderFileProgress.totalFiles && (
                    <span className="text-emerald-300">
                      ({coderFileProgress.fileIndex} of {coderFileProgress.totalFiles})
                    </span>
                  )}
                </span>
              )}
            </div>
            {activeStreamingFile === selectedFile && agentActivityState === 'synthesizing_outflow' ? (
              <div className="flex items-center gap-1.5 text-[10px] font-bold text-amber-400 bg-amber-500/10 border border-amber-500/30 px-2 py-0.5 rounded animate-pulse">
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
                <span>{currentStage === 'Coder' ? '💻 CODER LIVE STREAMING...' : 'LIVE OUTFLOW GENERATING...'}</span>
                {liveCursorPos && (
                  <span className="ml-1 font-mono text-[9.5px] text-emerald-300 bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.2 rounded">
                    Ln {liveCursorPos.lineNumber}, Col {liveCursorPos.column}
                  </span>
                )}
              </div>
            ) : activeStreamingFile && activeStreamingFile !== selectedFile && agentActivityState === 'synthesizing_outflow' ? (
              <button
                onClick={() => onSelectFile(activeStreamingFile)}
                className="flex items-center gap-1.5 text-[10px] font-bold text-amber-400 bg-amber-500/15 border border-amber-500/40 hover:bg-amber-500/25 px-2 py-0.5 rounded cursor-pointer animate-pulse transition-colors"
                title="Click to view live generated file"
              >
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
                <span>⚡ View Live Outflow ({activeStreamingFile})</span>
              </button>
            ) : (
              pipelineStatus === 'Active' &&
              agentActivityState === 'reading_inflow' && (
                <div className="flex items-center gap-1.5 text-[10px] font-mono text-sky-400 bg-sky-500/10 border border-sky-500/30 px-2 py-0.5 rounded">
                  <span className="w-2 h-2 rounded-full bg-sky-400 animate-pulse"></span>
                  <span className="font-bold">{currentStage} READING INFLOW:</span>
                  <span className="text-slate-300 font-normal truncate max-w-[300px]">{inflowDetail}</span>
                </div>
              )
            )}
          </div>
        )}
        <div className="flex-1 w-full h-full overflow-hidden">
          <Editor
            height="100%"
            theme="vs-dark"
            language={selectedFile ? getEditorLanguage(selectedFile) : 'typescript'}
            value={fileContent}
            onMount={handleEditorMount}
            options={{
              readOnly: true,
              minimap: { enabled: false },
              fontSize: 12,
              fontFamily: 'JetBrains Mono',
              domReadOnly: true,
              wordWrap: 'on',
              scrollBeyondLastLine: false,
            }}
          />
        </div>
      </div>
    </div>
  );
}
