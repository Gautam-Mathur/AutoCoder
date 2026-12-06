'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useApp } from '@/context/AppContext';
import {
  Archive,
  AlertTriangle,
  CheckCircle2,
  Code2,
  FileCode2,
  GitBranch,
  Lock,
  MessageSquare,
  MessagesSquare,
  Plus,
  RefreshCw,
  Scale,
  Send,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';

interface RoomSummary {
  id: string;
  conversationId: string;
  title: string;
  objective: string;
  phase: string;
  status: 'ACTIVE' | 'ARCHIVED';
  updatedAt: string;
  conversation?: { id: string; title: string; status: string; currentStage: string };
  _count?: { messages: number; threads: number; decisions: number; participants: number };
}

interface ThreadItem {
  id: string;
  topic: string;
  title: string;
  category: string;
  status: string;
  createdBy: string;
  createdAt: string;
}

interface MessageItem {
  id: string;
  threadId: string | null;
  parentId: string | null;
  authorName: string;
  authorType: 'AGENT' | 'HUMAN' | 'SYSTEM';
  messageType: string;
  content: string;
  codeSnippet: string | null;
  codeLanguage: string | null;
  referencedFiles: string;
  mentions: string;
  isImportant: boolean;
  createdAt: string;
}

interface DecisionItem {
  id: string;
  threadId: string | null;
  title: string;
  context: string;
  problem: string;
  alternatives: string;
  participatingAgents: string;
  decision: string;
  supportingEvidence: string;
  associatedFiles: string;
  status: 'PROPOSED' | 'UNDER_DISCUSSION' | 'ACCEPTED' | 'REJECTED' | 'DEFERRED';
  proposedBy: string;
  createdAt: string;
  updatedAt: string;
}

interface AgentDirectoryItem {
  agentName: string;
  role: string;
  specialization: string;
  tools: string[];
}

function safeJsonArray(raw: string | undefined | null): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

export default function MeetingRoomPage() {
  const { activeId } = useApp();
  const [enabled, setEnabled] = useState(true);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [conversations, setConversations] = useState<any[]>([]);
  const [agentDirectory, setAgentDirectory] = useState<AgentDirectoryItem[]>([]);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [roomDetail, setRoomDetail] = useState<any>(null);
  const [workspaceCollab, setWorkspaceCollab] = useState<any>(null);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [governance, setGovernance] = useState<any>(null);
  const [activeTab, setActiveTab] = useState<'discussion' | 'workspace' | 'decisions' | 'governance'>('discussion');
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [selectedAgentDetail, setSelectedAgentDetail] = useState<AgentDirectoryItem | null>(null);

  // Composer state
  const [composerText, setComposerText] = useState('');
  const [messageType, setMessageType] = useState('DISCUSSION');
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [category, setCategory] = useState('architecture');
  const [referencedFile, setReferencedFile] = useState('');
  const [codeSnippet, setCodeSnippet] = useState('');
  const [showCodeInput, setShowCodeInput] = useState(false);
  const [sending, setSending] = useState(false);
  const [discussingInflow, setDiscussingInflow] = useState(false);
  const [createForConvId, setCreateForConvId] = useState('');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Decision modal/inline form
  const [showDecisionForm, setShowDecisionForm] = useState(false);
  const [decisionTitle, setDecisionTitle] = useState('');
  const [decisionProblem, setDecisionProblem] = useState('');
  const [decisionText, setDecisionText] = useState('');

  const sseRef = useRef<EventSource | null>(null);

  const fetchRoomsList = useCallback(async () => {
    try {
      const res = await fetch('/api/meeting-room');
      if (!res.ok) return;
      const data = await res.json();
      setEnabled(Boolean(data.enabled));
      setRooms(data.rooms || []);
      setConversations(data.conversations || []);
      setAgentDirectory(data.agentDirectory || []);

      if (!selectedRoomId && Array.isArray(data.rooms) && data.rooms.length > 0) {
        const matchByActive = activeId
          ? data.rooms.find((r: RoomSummary) => r.conversationId === activeId)
          : null;
        setSelectedRoomId((matchByActive || data.rooms[0]).id);
      }
      if (!createForConvId && Array.isArray(data.conversations) && data.conversations.length > 0) {
        setCreateForConvId(activeId || data.conversations[0].id);
      }
    } catch {
      // Ignore transient load error
    }
  }, [activeId, createForConvId, selectedRoomId]);

  const fetchRoomDetail = useCallback(async (roomId: string) => {
    try {
      const res = await fetch(`/api/meeting-room/${roomId}`);
      if (!res.ok) return;
      const data = await res.json();
      setRoomDetail(data.room || null);
      setWorkspaceCollab(data.workspaceCollab || null);
      setProjectFiles(data.files || []);
      setGovernance(data.governance || null);
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    fetchRoomsList();
  }, [fetchRoomsList]);

  useEffect(() => {
    if (!selectedRoomId) return;
    fetchRoomDetail(selectedRoomId);

    if (sseRef.current) {
      sseRef.current.close();
      sseRef.current = null;
    }

    const es = new EventSource(`/api/meeting-room/${selectedRoomId}/stream`);
    sseRef.current = es;
    es.onmessage = () => {
      fetchRoomDetail(selectedRoomId);
    };
    return () => {
      es.close();
    };
  }, [selectedRoomId, fetchRoomDetail]);

  const handleOpenRoomForProject = async () => {
    if (!createForConvId) return;
    setErrorBanner(null);
    const res = await fetch('/api/meeting-room', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: createForConvId }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErrorBanner(data.error || 'Unable to open Meeting Room');
      return;
    }
    await fetchRoomsList();
    if (data.room?.id) {
      setSelectedRoomId(data.room.id);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoomId || !composerText.trim()) return;
    setSending(true);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/meeting-room/${selectedRoomId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: composerText.trim(),
          messageType,
          threadId: selectedThreadId,
          newThreadTitle: !selectedThreadId && newThreadTitle.trim() ? newThreadTitle.trim() : undefined,
          category,
          referencedFiles: referencedFile ? [referencedFile] : [],
          codeSnippet: showCodeInput && codeSnippet.trim() ? codeSnippet : undefined,
          awaitResponses: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorBanner(data.error || 'Failed to send message');
      } else {
        setComposerText('');
        setNewThreadTitle('');
        setCodeSnippet('');
        setShowCodeInput(false);
        if (data.threadId) setSelectedThreadId(data.threadId);
        await fetchRoomDetail(selectedRoomId);
      }
    } finally {
      setSending(false);
    }
  };

  const handleProposeDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoomId || !decisionTitle.trim() || !decisionText.trim()) return;
    const res = await fetch(`/api/meeting-room/${selectedRoomId}/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: selectedThreadId,
        title: decisionTitle.trim(),
        problem: decisionProblem.trim() || decisionTitle.trim(),
        decision: decisionText.trim(),
        associatedFiles: referencedFile ? [referencedFile] : [],
      }),
    });
    if (res.ok) {
      setShowDecisionForm(false);
      setDecisionTitle('');
      setDecisionProblem('');
      setDecisionText('');
      await fetchRoomDetail(selectedRoomId);
    }
  };

  const handleUpdateDecisionStatus = async (decisionId: string, status: DecisionItem['status']) => {
    if (!selectedRoomId) return;
    await fetch(`/api/meeting-room/${selectedRoomId}/decisions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisionId, status }),
    });
    await fetchRoomDetail(selectedRoomId);
  };

  const handleRoomLifecycleAction = async (action: 'archive' | 'reopen') => {
    if (!selectedRoomId) return;
    await fetch(`/api/meeting-room/${selectedRoomId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    await Promise.all([fetchRoomsList(), fetchRoomDetail(selectedRoomId)]);
  };

  const handleDiscussInflow = async () => {
    if (!selectedRoomId || discussingInflow) return;
    setDiscussingInflow(true);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/meeting-room/${selectedRoomId}/discuss`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorBanner(data.error || 'Failed to discuss inflow');
      } else {
        await fetchRoomDetail(selectedRoomId);
      }
    } finally {
      setDiscussingInflow(false);
    }
  };

  const insertMention = (agentName: string) => {
    setComposerText((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}@${agentName} `);
  };

  const activeRooms = useMemo(() => rooms.filter((r) => r.status === 'ACTIVE'), [rooms]);
  const archivedRooms = useMemo(() => rooms.filter((r) => r.status === 'ARCHIVED'), [rooms]);

  const visibleMessages: MessageItem[] = useMemo(() => {
    const msgs: MessageItem[] = roomDetail?.messages || [];
    if (!selectedThreadId) return msgs;
    return msgs.filter((m) => m.threadId === selectedThreadId);
  }, [roomDetail, selectedThreadId]);

  if (!enabled) {
    return (
      <main className="flex-1 bg-slate-950 text-on-surface flex items-center justify-center p-8">
        <div className="max-w-lg border border-slate-800 bg-slate-900/90 rounded-lg p-6 text-center space-y-3">
          <ShieldAlert className="w-8 h-8 text-amber-400 mx-auto" />
          <h1 className="text-lg font-bold">Meeting Room Feature Disabled</h1>
          <p className="text-xs text-slate-400">
            Enable <code className="text-indigo-300">meetingRoomEnabled</code> in Settings or remove{' '}
            <code className="text-indigo-300">AUTOCODER_MEETING_ROOM=false</code> to activate collaborative discussions.
          </p>
          <Link href="/settings" className="inline-block text-xs font-semibold text-electric-indigo hover:underline">
            Go to Settings
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex-1 bg-slate-950 text-on-surface flex overflow-hidden h-full">
      {/* LEFT SIDEBAR: Rooms & Threads */}
      <aside className="w-72 border-r border-slate-800 bg-slate-900/60 flex flex-col overflow-hidden">
        <div className="p-3 border-b border-slate-800 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-300">
              <MessagesSquare className="w-4 h-4 text-electric-indigo" />
              <span>Meeting Rooms</span>
            </div>
            <button
              onClick={fetchRoomsList}
              title="Refresh rooms"
              className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex gap-1.5">
            <select
              value={createForConvId}
              onChange={(e) => setCreateForConvId(e.target.value)}
              className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200 truncate"
            >
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            <button
              onClick={handleOpenRoomForProject}
              className="px-2 py-1 bg-electric-indigo text-white rounded text-[11px] font-semibold hover:bg-indigo-500 flex items-center gap-1"
            >
              <Plus className="w-3 h-3" /> Open
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-4">
          <div>
            <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-emerald-400">
              Active Meetings ({activeRooms.length})
            </div>
            <div className="space-y-1">
              {activeRooms.map((r) => (
                <button
                  key={r.id}
                  onClick={() => {
                    setSelectedRoomId(r.id);
                    setSelectedThreadId(null);
                  }}
                  className={`w-full text-left p-2 rounded border transition-all ${
                    selectedRoomId === r.id
                      ? 'bg-slate-800 border-electric-indigo/60 text-white'
                      : 'bg-slate-900/40 border-slate-800/80 text-slate-300 hover:bg-slate-800/60'
                  }`}
                >
                  <div className="text-xs font-semibold truncate">{r.title}</div>
                  <div className="flex items-center justify-between mt-1 text-[10px] text-slate-400">
                    <span className="text-cyan-300">{r.phase}</span>
                    <span>{r._count?.messages || 0} msgs</span>
                  </div>
                </button>
              ))}
              {activeRooms.length === 0 && (
                <div className="text-[11px] text-slate-500 px-2 py-2">
                  No active rooms. Open one above or start a pipeline run.
                </div>
              )}
            </div>
          </div>

          {archivedRooms.length > 0 && (
            <div>
              <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Archived Meetings ({archivedRooms.length})
              </div>
              <div className="space-y-1">
                {archivedRooms.map((r) => (
                  <button
                    key={r.id}
                    onClick={() => {
                      setSelectedRoomId(r.id);
                      setSelectedThreadId(null);
                    }}
                    className={`w-full text-left p-2 rounded border transition-all ${
                      selectedRoomId === r.id
                        ? 'bg-slate-800 border-slate-600 text-white'
                        : 'bg-slate-950/50 border-slate-800/60 text-slate-400 hover:bg-slate-900'
                    }`}
                  >
                    <div className="text-xs font-medium truncate">{r.title}</div>
                    <div className="flex items-center justify-between mt-1 text-[10px] text-slate-500">
                      <span>Archived</span>
                      <span>{r._count?.decisions || 0} decisions</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {roomDetail?.threads?.length > 0 && (
            <div>
              <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                Discussion Threads
              </div>
              <div className="space-y-1">
                <button
                  onClick={() => setSelectedThreadId(null)}
                  className={`w-full text-left px-2 py-1.5 rounded text-[11px] ${
                    selectedThreadId === null ? 'bg-indigo-500/20 text-indigo-200 font-semibold' : 'text-slate-400 hover:bg-slate-800/60'
                  }`}
                >
                  All Topics ({roomDetail.messages?.length || 0})
                </button>
                {(roomDetail.threads as ThreadItem[]).map((t) => (
                  <button
                    key={t.id}
                    onClick={() => setSelectedThreadId(t.id)}
                    className={`w-full text-left px-2 py-1.5 rounded text-[11px] flex items-center justify-between gap-2 ${
                      selectedThreadId === t.id
                        ? 'bg-indigo-500/20 text-indigo-200 font-semibold'
                        : 'text-slate-400 hover:bg-slate-800/60'
                    }`}
                  >
                    <span className="truncate">{t.title}</span>
                    <span className="text-[9px] uppercase px-1 rounded bg-slate-800 text-slate-300">{t.category}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* MAIN PANEL: Live Discussion, Shared Workspace & Decisions */}
      <section className="flex-1 flex flex-col overflow-hidden bg-slate-950">
        {!roomDetail ? (
          <div className="flex-1 flex items-center justify-center text-slate-400 text-sm">
            Select or open an Engineering Meeting Room from the sidebar.
          </div>
        ) : (
          <>
            {/* Room Header */}
            <header className="px-5 py-3 border-b border-slate-800 bg-slate-900/50 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5">
                  <h1 className="text-sm font-bold text-white truncate">{roomDetail.title}</h1>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                      roomDetail.status === 'ACTIVE'
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'bg-slate-800 text-slate-400 border border-slate-700'
                    }`}
                  >
                    {roomDetail.status}
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/20">
                    {roomDetail.phase}
                  </span>
                </div>
                <p className="text-xs text-slate-400 truncate mt-0.5">{roomDetail.objective}</p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {roomDetail.status === 'ACTIVE' && (
                  <button
                    onClick={handleDiscussInflow}
                    disabled={discussingInflow}
                    className="px-2.5 py-1.5 rounded bg-indigo-500/20 border border-electric-indigo/50 text-xs font-semibold text-indigo-200 hover:bg-indigo-500/30 disabled:opacity-50 flex items-center gap-1"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {discussingInflow ? 'Discussing Inflow...' : 'Discuss Inflow'}
                  </button>
                )}
                <Link
                  href={`/workspace?id=${roomDetail.conversationId}`}
                  className="px-2.5 py-1.5 rounded border border-slate-700 bg-slate-900 text-xs text-slate-200 hover:border-electric-indigo"
                >
                  Open Pipeline Workspace
                </Link>
                {roomDetail.status === 'ACTIVE' ? (
                  <button
                    onClick={() => handleRoomLifecycleAction('archive')}
                    className="px-2.5 py-1.5 rounded border border-slate-700 bg-slate-900 text-xs text-slate-300 hover:text-white flex items-center gap-1"
                  >
                    <Archive className="w-3.5 h-3.5" /> Archive
                  </button>
                ) : (
                  <button
                    onClick={() => handleRoomLifecycleAction('reopen')}
                    className="px-2.5 py-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-xs text-emerald-300 hover:bg-emerald-500/20"
                  >
                    Reopen Room
                  </button>
                )}
              </div>
            </header>

            {/* Sub-Navigation Tabs */}
            <div className="px-5 border-b border-slate-800 bg-slate-900/30 flex items-center gap-4 text-xs">
              <button
                onClick={() => setActiveTab('discussion')}
                className={`py-2.5 border-b-2 font-semibold flex items-center gap-1.5 ${
                  activeTab === 'discussion'
                    ? 'border-electric-indigo text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5" /> Live Discussion ({visibleMessages.length})
              </button>
              <button
                onClick={() => setActiveTab('workspace')}
                className={`py-2.5 border-b-2 font-semibold flex items-center gap-1.5 ${
                  activeTab === 'workspace'
                    ? 'border-electric-indigo text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <GitBranch className="w-3.5 h-3.5" /> Shared Code Activity ({workspaceCollab?.recentActivities?.length || 0})
              </button>
              <button
                onClick={() => setActiveTab('decisions')}
                className={`py-2.5 border-b-2 font-semibold flex items-center gap-1.5 ${
                  activeTab === 'decisions'
                    ? 'border-electric-indigo text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Scale className="w-3.5 h-3.5" /> Decision Records ({roomDetail.decisions?.length || 0})
              </button>
              <button
                onClick={() => setActiveTab('governance')}
                className={`py-2.5 border-b-2 font-semibold flex items-center gap-1.5 ${
                  activeTab === 'governance'
                    ? 'border-electric-indigo text-white'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" /> Issues, Briefs & Outflows ({governance?.issues?.length || 0})
              </button>
            </div>

            {errorBanner && (
              <div className="mx-5 mt-3 p-2.5 rounded border border-red-500/40 bg-red-500/10 text-xs text-red-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{errorBanner}</span>
              </div>
            )}

            {/* TAB 1: LIVE DISCUSSION */}
            {activeTab === 'discussion' && (
              <div className="flex-1 flex flex-col overflow-hidden">
                <div className="flex-1 overflow-y-auto p-5 space-y-3">
                  {visibleMessages.length === 0 ? (
                    <div className="text-center py-12 text-xs text-slate-500">
                      No messages in this view yet. Mention an agent (e.g. <code className="text-indigo-300">@Architect</code> or <code className="text-indigo-300">@Security</code>) to start a focused technical discussion.
                    </div>
                  ) : (
                    visibleMessages.map((msg) => {
                      const refs = safeJsonArray(msg.referencedFiles);
                      const isHuman = msg.authorType === 'HUMAN';
                      const isChallenge = msg.messageType === 'CHALLENGE';
                      return (
                        <div
                          key={msg.id}
                          className={`rounded-lg border p-3.5 space-y-2 ${
                            isChallenge
                              ? 'border-amber-500/40 bg-amber-950/15'
                              : isHuman
                              ? 'border-indigo-500/40 bg-indigo-950/20'
                              : 'border-slate-800 bg-slate-900/60'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-2">
                              <span className={`font-bold ${isHuman ? 'text-indigo-300' : 'text-cyan-300'}`}>
                                {msg.authorName}
                              </span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 uppercase">
                                {msg.messageType}
                              </span>
                              {msg.isImportant && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold">
                                  IMPORTANT
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] text-slate-500">
                                {new Date(msg.createdAt).toLocaleTimeString()}
                              </span>
                              <button
                                onClick={() => {
                                  setDecisionTitle(`Decision from ${msg.authorName}`);
                                  setDecisionProblem(msg.content.slice(0, 180));
                                  setShowDecisionForm(true);
                                  setActiveTab('decisions');
                                }}
                                className="text-[10px] text-indigo-300 hover:underline"
                              >
                                Convert to Decision
                              </button>
                            </div>
                          </div>

                          <div className="text-xs text-slate-200 whitespace-pre-wrap leading-relaxed">
                            {msg.content}
                          </div>

                          {msg.codeSnippet && (
                            <pre className="p-3 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-cyan-100 overflow-x-auto">
                              <code>{msg.codeSnippet}</code>
                            </pre>
                          )}

                          {refs.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-1">
                              {refs.map((fp) => (
                                <Link
                                  key={fp}
                                  href={`/workspace?id=${roomDetail.conversationId}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-indigo-200 hover:border-indigo-400 border border-slate-700"
                                >
                                  <FileCode2 className="w-3 h-3" /> {fp}
                                </Link>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Human Participation Composer */}
                <form onSubmit={handleSendMessage} className="p-4 border-t border-slate-800 bg-slate-900/70 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <select
                      value={messageType}
                      onChange={(e) => setMessageType(e.target.value)}
                      className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
                    >
                      <option value="DISCUSSION">Discussion</option>
                      <option value="REVIEW_REQUEST">Request Review</option>
                      <option value="CHALLENGE">Challenge Decision</option>
                      <option value="ASSISTANCE_REQUEST">Ask Technical Question</option>
                      <option value="CODE_SHARE">Share Code Snippet</option>
                    </select>

                    {!selectedThreadId && (
                      <input
                        type="text"
                        value={newThreadTitle}
                        onChange={(e) => setNewThreadTitle(e.target.value)}
                        placeholder="Optional new topic title..."
                        className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200 w-48"
                      />
                    )}

                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200"
                    >
                      <option value="architecture">architecture</option>
                      <option value="database">database</option>
                      <option value="api">api</option>
                      <option value="security">security</option>
                      <option value="frontend">frontend</option>
                      <option value="testing">testing</option>
                      <option value="integration">integration</option>
                    </select>

                    <select
                      value={referencedFile}
                      onChange={(e) => setReferencedFile(e.target.value)}
                      className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200 max-w-[200px]"
                    >
                      <option value="">Reference file (optional)</option>
                      {projectFiles.map((fp) => (
                        <option key={fp} value={fp}>
                          {fp}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => setShowCodeInput((v) => !v)}
                      className="px-2 py-1 rounded border border-slate-700 text-slate-300 hover:text-white flex items-center gap-1"
                    >
                      <Code2 className="w-3 h-3" /> Snippet
                    </button>
                  </div>

                  {showCodeInput && (
                    <textarea
                      value={codeSnippet}
                      onChange={(e) => setCodeSnippet(e.target.value)}
                      rows={3}
                      placeholder="Paste code snippet or proposed patch excerpt..."
                      className="w-full bg-slate-950 border border-slate-700 rounded p-2 text-xs font-mono text-cyan-100"
                    />
                  )}

                  <div className="flex gap-2">
                    <textarea
                      value={composerText}
                      onChange={(e) => setComposerText(e.target.value)}
                      rows={2}
                      placeholder={
                        roomDetail.status === 'ACTIVE'
                          ? 'Contribute to the engineering meeting (use @Architect, @Security, @Coder, @Reviewer)...'
                          : 'Room is archived. Reopen to wake agents or add archival notes.'
                      }
                      className="flex-1 bg-slate-950 border border-slate-700 rounded p-2.5 text-xs text-white focus:outline-none focus:border-electric-indigo"
                    />
                    <button
                      type="submit"
                      disabled={sending || !composerText.trim()}
                      className="px-4 bg-electric-indigo hover:bg-indigo-500 disabled:opacity-50 text-white rounded font-semibold text-xs flex items-center gap-1.5"
                    >
                      <Send className="w-3.5 h-3.5" />
                      {sending ? 'Sending...' : 'Send'}
                    </button>
                  </div>
                </form>
              </div>
            )}

            {/* TAB 2: SHARED CODE COLLABORATION */}
            {activeTab === 'workspace' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
                  <div className="flex items-center justify-between mb-3">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-cyan-300 flex items-center gap-2">
                      <Lock className="w-3.5 h-3.5" /> Active File Locks ({workspaceCollab?.activeLocks?.length || 0})
                    </h2>
                    <span className="text-[11px] text-slate-400">
                      Fine-grained per-file locking enables safe parallel agent development
                    </span>
                  </div>
                  {workspaceCollab?.activeLocks?.length > 0 ? (
                    <div className="space-y-1.5">
                      {workspaceCollab.activeLocks.map((lk: any) => (
                        <div key={lk.id} className="flex items-center justify-between text-xs p-2 rounded bg-slate-950 border border-slate-800">
                          <span className="font-mono text-indigo-200">{lk.filePath}</span>
                          <span className="text-amber-300 font-semibold">Editing: {lk.lockedByAgent}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">No files currently locked.</p>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-indigo-300 flex items-center gap-2">
                    <GitBranch className="w-3.5 h-3.5" /> File Modification & Conflict Log
                  </h2>
                  {workspaceCollab?.recentActivities?.length > 0 ? (
                    <div className="space-y-2">
                      {workspaceCollab.recentActivities.map((act: any) => (
                        <div
                          key={act.id}
                          className={`p-2.5 rounded border text-xs flex items-center justify-between gap-3 ${
                            act.conflictDetected
                              ? 'border-red-500/40 bg-red-950/20'
                              : 'border-slate-800 bg-slate-950/70'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-cyan-300">{act.agentName}</span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                                {act.operation}
                              </span>
                              <span className="font-mono text-indigo-200 truncate">{act.filePath}</span>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              {act.conflictDetails || act.diffSummary}
                            </div>
                          </div>
                          <span className="text-[10px] text-slate-500 shrink-0">
                            {new Date(act.createdAt).toLocaleTimeString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">No file modifications recorded yet.</p>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: TECHNICAL DECISION RECORDS */}
            {activeTab === 'decisions' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="text-xs text-slate-400">
                    Structured architectural & engineering decisions. (Advisory only — existing pipeline verification gates remain authoritative.)
                  </div>
                  <button
                    onClick={() => setShowDecisionForm((v) => !v)}
                    className="px-3 py-1.5 rounded bg-electric-indigo text-white text-xs font-semibold flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" /> New Decision Record
                  </button>
                </div>

                {showDecisionForm && (
                  <form onSubmit={handleProposeDecision} className="p-4 rounded-lg border border-indigo-500/40 bg-slate-900 space-y-2.5">
                    <input
                      type="text"
                      value={decisionTitle}
                      onChange={(e) => setDecisionTitle(e.target.value)}
                      placeholder="Decision title..."
                      required
                      className="w-full bg-slate-950 border border-slate-700 rounded px-3 py-1.5 text-xs text-white"
                    />
                    <input
                      type="text"
                      value={decisionProblem}
                      onChange={(e) => setDecisionProblem(e.target.value)}
                      placeholder="Problem being discussed..."
                      className="w-full bg-slate-950 border border-slate-700 rounded px-3 py-1.5 text-xs text-white"
                    />
                    <textarea
                      value={decisionText}
                      onChange={(e) => setDecisionText(e.target.value)}
                      placeholder="Proposed or agreed decision..."
                      required
                      rows={2}
                      className="w-full bg-slate-950 border border-slate-700 rounded p-2 text-xs text-white"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowDecisionForm(false)}
                        className="px-3 py-1 text-xs text-slate-400 hover:text-white"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="px-3 py-1 rounded bg-electric-indigo text-white text-xs font-semibold"
                      >
                        Record Decision
                      </button>
                    </div>
                  </form>
                )}

                <div className="space-y-3">
                  {(roomDetail.decisions as DecisionItem[] || []).map((dec) => (
                    <div key={dec.id} className="p-4 rounded-lg border border-slate-800 bg-slate-900/60 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="w-4 h-4 text-electric-indigo" />
                          <h3 className="text-xs font-bold text-white">{dec.title}</h3>
                          <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-cyan-300 font-semibold">
                            {dec.status}
                          </span>
                        </div>
                        <select
                          value={dec.status}
                          onChange={(e) => handleUpdateDecisionStatus(dec.id, e.target.value as DecisionItem['status'])}
                          className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-200"
                        >
                          <option value="PROPOSED">PROPOSED</option>
                          <option value="UNDER_DISCUSSION">UNDER_DISCUSSION</option>
                          <option value="ACCEPTED">ACCEPTED</option>
                          <option value="REJECTED">REJECTED</option>
                          <option value="DEFERRED">DEFERRED</option>
                        </select>
                      </div>
                      <p className="text-xs text-slate-300">{dec.decision}</p>
                      <div className="text-[11px] text-slate-500">
                        Proposed by {dec.proposedBy} • Problem: {dec.problem}
                      </div>
                    </div>
                  ))}
                  {(!roomDetail.decisions || roomDetail.decisions.length === 0) && (
                    <p className="text-xs text-slate-500">No technical decisions recorded yet.</p>
                  )}
                </div>
              </div>
            )}

            {/* TAB 4: ORGANIC ISSUES, RESOLUTION BRIEFS, TRACEABILITY & EXPERT OUTFLOWS (Section 12) */}
            {activeTab === 'governance' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-amber-300">
                    Tracked Engineering Issues ({governance?.issues?.length || 0})
                  </h2>
                  {(governance?.issues || []).map((iss: any) => (
                    <div key={iss.id} className="p-3 rounded border border-slate-800 bg-slate-950/70 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-white">
                          {iss.issueCode}: {iss.title}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                            {iss.evidenceStatus}
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-semibold">
                            {iss.status}
                          </span>
                        </div>
                      </div>
                      <p className="text-slate-300">{iss.problem}</p>
                      {iss.decisionSummary && (
                        <p className="text-emerald-300/90">Queen Decision: {iss.decisionSummary}</p>
                      )}
                      <div className="text-[11px] text-slate-500">
                        Origin: {iss.originatingAgent} • Owner: {iss.responsibleOwner || 'Pending Assignment'}
                      </div>
                    </div>
                  ))}
                  {(!governance?.issues || governance.issues.length === 0) && (
                    <p className="text-xs text-slate-500">No structured issues logged yet.</p>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-cyan-300">
                    Expert Deliverables & Reviewer Assessments ({governance?.expertOutflows?.length || 0})
                  </h2>
                  {(governance?.expertOutflows || []).map((out: any) => (
                    <div key={out.id} className="p-3 rounded border border-slate-800 bg-slate-950/70 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-white">
                          {out.deliverableName} (v{out.deliverableVersion}) — Owner: {out.responsibleAgent}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-amber-300">
                            Reviewer: {out.reviewerStatus}
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-semibold">
                            {out.expertReadiness}
                          </span>
                        </div>
                      </div>
                      <p className="text-slate-300">{out.workCompleted}</p>
                      <div className="text-[11px] text-slate-500">
                        Next Handoff: {out.nextAgent || 'Next Stage'} • {out.readinessRationale}
                      </div>
                    </div>
                  ))}
                  {(!governance?.expertOutflows || governance.expertOutflows.length === 0) && (
                    <p className="text-xs text-slate-500">No expert outflows finalized yet.</p>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-indigo-300">
                    Requirement Traceability & Resolution Briefs ({governance?.requirements?.length || 0} reqs • {governance?.resolutionBriefs?.length || 0} briefs)
                  </h2>
                  {(governance?.requirements || []).map((req: any) => (
                    <div key={req.id} className="flex items-center justify-between text-xs p-2 rounded bg-slate-950 border border-slate-800 gap-3">
                      <span className="text-slate-200 truncate">
                        <strong className="text-indigo-300">{req.reqCode}</strong> [{req.category}]: {req.originalRequirement}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 shrink-0">
                        {req.status} ({req.responsibleAgent})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* RIGHT SIDEBAR: Agent Directory (from AGENT_DEFS), Context & Summary */}
      <aside className="w-80 border-l border-slate-800 bg-slate-900/60 flex flex-col overflow-y-auto p-4 space-y-5">
        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2 mb-2.5">
            <Users className="w-4 h-4 text-electric-indigo" />
            <span>Registered Agent Directory</span>
          </h2>
          <div className="space-y-1.5">
            {agentDirectory.map((agent) => {
              const participant = roomDetail?.participants?.find(
                (p: any) => p.agentName === agent.agentName
              );
              const isJoined = participant?.status === 'ACTIVE';
              return (
                <div
                  key={agent.agentName}
                  className="p-2 rounded border border-slate-800 bg-slate-950/60 hover:border-slate-700"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      onClick={() => setSelectedAgentDetail(agent)}
                      className="text-xs font-bold text-cyan-300 hover:underline text-left"
                    >
                      {agent.agentName}
                    </button>
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`text-[9px] px-1.5 py-0.5 rounded uppercase ${
                          isJoined ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-500'
                        }`}
                      >
                        {isJoined ? 'In Room' : 'Idle'}
                      </span>
                      <button
                        onClick={() => insertMention(agent.agentName)}
                        title={`Mention @${agent.agentName}`}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 hover:bg-indigo-500/30"
                      >
                        @
                      </button>
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-400 truncate mt-0.5">{agent.role}</div>
                </div>
              );
            })}
          </div>
        </div>

        {selectedAgentDetail && (
          <div className="p-3 rounded-lg border border-indigo-500/30 bg-slate-950 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-indigo-300">{selectedAgentDetail.agentName}</span>
              <button
                onClick={() => setSelectedAgentDetail(null)}
                className="text-[10px] text-slate-500 hover:text-white"
              >
                Close
              </button>
            </div>
            <div className="text-[11px] text-slate-300">{selectedAgentDetail.specialization}</div>
            <div className="text-[10px] text-slate-500">
              Tools: {selectedAgentDetail.tools.length > 0 ? selectedAgentDetail.tools.join(', ') : 'Spec / Reasoning'}
            </div>
          </div>
        )}

        {roomDetail && (
          <div className="space-y-2 border-t border-slate-800 pt-4">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
              <span>Workspace Context</span>
            </h3>
            <div className="text-[11px] text-slate-400 space-y-1">
              <div>Files in VFS: <span className="text-white font-semibold">{projectFiles.length}</span></div>
              <div>Open Threads: <span className="text-white font-semibold">{(roomDetail.threads || []).filter((t: any) => t.status === 'OPEN').length}</span></div>
              <div>Conflicts: <span className="text-white font-semibold">{workspaceCollab?.conflicts?.length || 0}</span></div>
            </div>
          </div>
        )}
      </aside>
    </main>
  );
}
