'use client';

/**
 * @fileoverview Interactive pan-and-zoom swimlane flowchart canvas (`LogicFlowchartCanvas`).
 * Visualizes the end-to-end architecture across 6 semantic lanes (Features, Architecture,
 * UI Screens, Backend APIs, Coder Logic, Database), supporting multi-hop dependency tracing,
 * live build tracking, search/kind filtering, minimap, and a node detail inspector drawer.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  ExternalLink,
  FileCode,
  GitBranch,
  Layers,
  Layout,
  Maximize2,
  Minimize2,
  Plug,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  LogicEdgeKind,
  LogicFlowEdge,
  LogicFlowGraph,
  LogicFlowNode,
  LogicNodeKind,
  LogicNodeStatus,
} from '@/lib/agents/ruflo/logic-flow-types';

/**
 * Props for `LogicFlowchartCanvas`.
 */
interface LogicFlowchartCanvasProps {
  graph: LogicFlowGraph | null;
  loading?: boolean;
  onRefresh?: () => void;
  onOpenFile?: (filePath: string) => void;
}

/**
 * Layout-computed coordinates and column index for a single `LogicFlowNode`.
 */
interface PositionedNode {
  node: LogicFlowNode;
  x: number;
  y: number;
  width: number;
  height: number;
  visualCol: number;
}

/** Standard node card width in canvas world pixels. */
const NODE_W = 256;
/** Standard node card height in canvas world pixels. */
const NODE_H = 128;
/** Horizontal spacing between swimlane columns. */
const COL_GAP = 96;
/** Vertical spacing between stacked cards in the same swimlane. */
const ROW_GAP = 26;
/** Horizontal canvas outer padding. */
const PAD_X = 48;
/** Vertical canvas top/bottom padding (accommodates lane header banners). */
const PAD_Y = 64;

/** Visual headers, agent badges, and accent styling for each of the 6 semantic swimlanes. */
const LANE_TITLES: Record<
  number,
  { title: string; badge: string; accent: string; columnBg: string; borderTop: string }
> = {
  0: {
    title: '1. Features & Flows',
    badge: 'Queen / Planner',
    accent: '#818cf8',
    columnBg: 'bg-indigo-950/15',
    borderTop: 'border-t-indigo-400',
  },
  1: {
    title: '2. Architecture & File Tree',
    badge: 'Architect',
    accent: '#a78bfa',
    columnBg: 'bg-violet-950/15',
    borderTop: 'border-t-violet-400',
  },
  2: {
    title: '3. UI Screens & Pages',
    badge: 'Designer / UI',
    accent: '#f472b6',
    columnBg: 'bg-fuchsia-950/15',
    borderTop: 'border-t-pink-400',
  },
  3: {
    title: '4. Backend & APIs',
    badge: 'System / Endpoints',
    accent: '#38bdf8',
    columnBg: 'bg-sky-950/15',
    borderTop: 'border-t-sky-400',
  },
  4: {
    title: '5. Coder Logic & Exports',
    badge: 'Blueprinter / Coder',
    accent: '#34d399',
    columnBg: 'bg-emerald-950/15',
    borderTop: 'border-t-emerald-400',
  },
  5: {
    title: '6. Data & Schema',
    badge: 'Database / Prisma',
    accent: '#fbbf24',
    columnBg: 'bg-amber-950/15',
    borderTop: 'border-t-amber-400',
  },
};

/** Styling tokens (tag label, card border/gradient, top stripe, port dot color) per node kind. */
const KIND_META: Record<
  LogicNodeKind,
  { tag: string; accent: string; border: string; bg: string; stripe: string; portColor: string }
> = {
  feature: {
    tag: 'FEATURE',
    accent: 'text-indigo-200',
    border: 'border-indigo-400/55',
    bg: 'bg-gradient-to-br from-indigo-950/75 via-slate-900/95 to-indigo-950/45',
    stripe: 'from-indigo-400 to-blue-500',
    portColor: '#818cf8',
  },
  module: {
    tag: 'ARCH MODULE',
    accent: 'text-violet-200',
    border: 'border-violet-400/55',
    bg: 'bg-gradient-to-br from-violet-950/75 via-slate-900/95 to-purple-950/45',
    stripe: 'from-violet-400 to-purple-500',
    portColor: '#a78bfa',
  },
  ui: {
    tag: 'UI SCREEN',
    accent: 'text-pink-200',
    border: 'border-pink-400/55',
    bg: 'bg-gradient-to-br from-fuchsia-950/70 via-slate-900/95 to-pink-950/45',
    stripe: 'from-pink-400 to-rose-500',
    portColor: '#f472b6',
  },
  api: {
    tag: 'BACKEND API',
    accent: 'text-sky-200',
    border: 'border-sky-400/60',
    bg: 'bg-gradient-to-br from-sky-950/75 via-slate-900/95 to-cyan-950/45',
    stripe: 'from-sky-400 to-cyan-400',
    portColor: '#38bdf8',
  },
  logic: {
    tag: 'CODER LOGIC',
    accent: 'text-emerald-200',
    border: 'border-emerald-400/60',
    bg: 'bg-gradient-to-br from-emerald-950/75 via-slate-900/95 to-teal-950/45',
    stripe: 'from-emerald-400 to-teal-400',
    portColor: '#34d399',
  },
  entity: {
    tag: 'DATABASE',
    accent: 'text-amber-200',
    border: 'border-amber-400/60',
    bg: 'bg-gradient-to-br from-amber-950/70 via-slate-900/95 to-orange-950/40',
    stripe: 'from-amber-400 to-orange-500',
    portColor: '#fbbf24',
  },
};

/** Tailwind badge styling keyed by authoring agent name. */
const AGENT_CHIP_STYLES: Record<string, string> = {
  Queen: 'bg-amber-500/15 text-amber-200 border-amber-400/40',
  Planner: 'bg-indigo-500/15 text-indigo-200 border-indigo-400/40',
  Architect: 'bg-violet-500/15 text-violet-200 border-violet-400/40',
  System: 'bg-sky-500/15 text-sky-200 border-sky-400/40',
  Designer: 'bg-pink-500/15 text-pink-200 border-pink-400/40',
  Blueprinter: 'bg-cyan-500/15 text-cyan-200 border-cyan-400/40',
  Coder: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50',
  Tester: 'bg-lime-500/15 text-lime-200 border-lime-400/40',
  Security: 'bg-rose-500/15 text-rose-200 border-rose-400/40',
  Reviewer: 'bg-purple-500/15 text-purple-200 border-purple-400/40',
  Debugger: 'bg-orange-500/15 text-orange-200 border-orange-400/40',
};

/** Human-readable status labels and badge styles for node lifecycle states. */
const STATUS_META: Record<LogicNodeStatus, { label: string; badgeClass: string }> = {
  verified: {
    label: 'VERIFIED',
    badgeClass: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50',
  },
  implemented: {
    label: 'BUILT',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  },
  implementing: {
    label: 'CODING LIVE',
    badgeClass: 'bg-indigo-500/30 text-indigo-100 border-indigo-400 animate-pulse',
  },
  specifying: {
    label: 'SPECIFIED',
    badgeClass: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/40',
  },
  planned: {
    label: 'PLANNED',
    badgeClass: 'bg-slate-800 text-slate-300 border-slate-600',
  },
  issue: {
    label: 'ISSUE',
    badgeClass: 'bg-rose-500/25 text-rose-200 border-rose-400/60',
  },
};

/** Stroke and arrowhead hex colors keyed by semantic edge kind. */
const EDGE_COLORS: Record<LogicEdgeKind, string> = {
  calls_api: '#38bdf8',
  imports: '#34d399',
  depends_on: '#2dd4bf',
  implements: '#818cf8',
  navigates: '#c084fc',
  data_access: '#fbbf24',
};

/** Returns the Lucide icon corresponding to a `LogicNodeKind`. */
function renderKindIcon(kind: LogicNodeKind) {
  switch (kind) {
    case 'feature':
      return <Sparkles className="w-3.5 h-3.5 text-indigo-300 shrink-0" aria-hidden="true" />;
    case 'ui':
      return <Layout className="w-3.5 h-3.5 text-purple-300 shrink-0" aria-hidden="true" />;
    case 'api':
      return <Plug className="w-3.5 h-3.5 text-sky-300 shrink-0" aria-hidden="true" />;
    case 'module':
      return <Layers className="w-3.5 h-3.5 text-teal-300 shrink-0" aria-hidden="true" />;
    case 'logic':
      return <Cpu className="w-3.5 h-3.5 text-emerald-300 shrink-0" aria-hidden="true" />;
    case 'entity':
      return <Database className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />;
  }
}

/** Returns a small status glyph icon for verified, built, live-coding, or issue nodes. */
function renderStatusIcon(status: LogicNodeStatus) {
  if (status === 'issue') return <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />;
  if (status === 'verified' || status === 'implemented') {
    return <CheckCircle2 className="w-2.5 h-2.5" aria-hidden="true" />;
  }
  if (status === 'implementing') return <Radio className="w-2.5 h-2.5" aria-hidden="true" />;
  return null;
}

/**
 * Deterministic barycenter swimlane layout keeping connected features/screens/APIs/modules/DBs aligned.
 */
function computeLogicLayout(nodes: LogicFlowNode[], edges: LogicFlowEdge[]) {
  if (nodes.length === 0) {
    return {
      positioned: [] as PositionedNode[],
      posById: new Map<string, PositionedNode>(),
      lanesUsed: [] as Array<{ lane: number; visualCol: number; x: number }>,
      canvasWidth: 900,
      canvasHeight: 500,
    };
  }

  const occupiedLanes = Array.from(new Set(nodes.map((n) => n.lane))).sort((a, b) => a - b);
  const laneToCol = new Map<number, number>();
  occupiedLanes.forEach((lane, idx) => laneToCol.set(lane, idx));

  const incomingByNode = new Map<string, string[]>();
  const degreeByNode = new Map<string, number>();
  for (const e of edges) {
    incomingByNode.set(e.target, [...(incomingByNode.get(e.target) || []), e.source]);
    degreeByNode.set(e.source, (degreeByNode.get(e.source) || 0) + 1);
    degreeByNode.set(e.target, (degreeByNode.get(e.target) || 0) + 1);
  }

  const positioned: PositionedNode[] = [];
  const posById = new Map<string, PositionedNode>();
  let maxBottom = 420;

  for (const lane of occupiedLanes) {
    const colIdx = laneToCol.get(lane)!;
    const x = PAD_X + colIdx * (NODE_W + COL_GAP);
    const laneNodes = nodes.filter((n) => n.lane === lane);

    // Order nodes in lane by average Y of already-positioned incoming parents, falling back to connectivity degree
    laneNodes.sort((a, b) => {
      const parentsA = (incomingByNode.get(a.id) || []).map((pid) => posById.get(pid)).filter(Boolean) as PositionedNode[];
      const parentsB = (incomingByNode.get(b.id) || []).map((pid) => posById.get(pid)).filter(Boolean) as PositionedNode[];
      const baryA = parentsA.length > 0 ? parentsA.reduce((s, p) => s + p.y, 0) / parentsA.length : -1;
      const baryB = parentsB.length > 0 ? parentsB.reduce((s, p) => s + p.y, 0) / parentsB.length : -1;
      if (baryA >= 0 && baryB >= 0 && Math.abs(baryA - baryB) > 1) return baryA - baryB;
      if (baryA >= 0 && baryB < 0) return -1;
      if (baryB >= 0 && baryA < 0) return 1;
      return (degreeByNode.get(b.id) || 0) - (degreeByNode.get(a.id) || 0);
    });

    laneNodes.forEach((node, rowIdx) => {
      const y = PAD_Y + rowIdx * (NODE_H + ROW_GAP);
      const item: PositionedNode = {
        node,
        x,
        y,
        width: NODE_W,
        height: NODE_H,
        visualCol: colIdx,
      };
      positioned.push(item);
      posById.set(node.id, item);
      maxBottom = Math.max(maxBottom, y + NODE_H + PAD_Y);
    });
  }

  const lanesUsed = occupiedLanes.map((lane) => {
    const col = laneToCol.get(lane)!;
    return { lane, visualCol: col, x: PAD_X + col * (NODE_W + COL_GAP) };
  });

  const canvasWidth = PAD_X * 2 + occupiedLanes.length * NODE_W + Math.max(0, occupiedLanes.length - 1) * COL_GAP;
  return {
    positioned,
    posById,
    lanesUsed,
    canvasWidth: Math.max(canvasWidth, 680),
    canvasHeight: maxBottom,
  };
}

/**
 * Interactive pan/zoom canvas rendering `LogicFlowGraph` nodes, cubic Bezier edges,
 * live streaming animations, minimap, and a node detail inspector sidebar.
 */
export function LogicFlowchartCanvas({
  graph,
  loading = false,
  onRefresh,
  onOpenFile,
}: LogicFlowchartCanvasProps) {
  const markerUid = useId().replace(/:/g, '');
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const [scale, setScale] = useState<number>(0.88);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 20, y: 16 });
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<LogicNodeKind | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [followLive, setFollowLive] = useState(true);
  const [fullChainTrace, setFullChainTrace] = useState(true);
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef<{ active: boolean; pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    origPanX: 0,
    origPanY: 0,
  });

  const filteredData = useMemo(() => {
    const allNodes = graph?.nodes || [];
    const allEdges = graph?.edges || [];

    const nodes =
      kindFilter === 'all' ? allNodes : allNodes.filter((n) => n.kind === kindFilter);
    const allowedIds = new Set(nodes.map((n) => n.id));
    const edges = allEdges.filter((e) => allowedIds.has(e.source) && allowedIds.has(e.target));
    return { nodes, edges };
  }, [graph, kindFilter]);

  const layout = useMemo(
    () => computeLogicLayout(filteredData.nodes, filteredData.edges),
    [filteredData.nodes, filteredData.edges]
  );

  const searchLower = searchQuery.trim().toLowerCase();
  const matchedNodeIds = useMemo(() => {
    if (!searchLower) return null;
    const set = new Set<string>();
    for (const p of layout.positioned) {
      const hay = `${p.node.label} ${p.node.subtitle || ''} ${p.node.detail} ${p.node.files.join(' ')} ${p.node.symbols.join(' ')} ${p.node.agentOwner}`.toLowerCase();
      if (hay.includes(searchLower)) {
        set.add(p.node.id);
      }
    }
    return set;
  }, [layout.positioned, searchLower]);

  const focusNodeId = selectedNodeId || hoveredNodeId;

  const { connectedToFocusIds, connectedToFocusEdgeIds } = useMemo(() => {
    if (!focusNodeId) {
      return { connectedToFocusIds: null as Set<string> | null, connectedToFocusEdgeIds: null as Set<string> | null };
    }
    const nodeIds = new Set<string>([focusNodeId]);
    const edgeIds = new Set<string>();

    if (!fullChainTrace) {
      for (const e of filteredData.edges) {
        if (e.source === focusNodeId || e.target === focusNodeId) {
          edgeIds.add(e.id);
          nodeIds.add(e.source);
          nodeIds.add(e.target);
        }
      }
      return { connectedToFocusIds: nodeIds, connectedToFocusEdgeIds: edgeIds };
    }

    // Full upstream ancestors + downstream descendants BFS trace
    const outgoing = new Map<string, LogicFlowEdge[]>();
    const incoming = new Map<string, LogicFlowEdge[]>();
    for (const e of filteredData.edges) {
      outgoing.set(e.source, [...(outgoing.get(e.source) || []), e]);
      incoming.set(e.target, [...(incoming.get(e.target) || []), e]);
    }

    const walk = (adj: Map<string, LogicFlowEdge[]>, dir: 'fwd' | 'rev') => {
      const visited = new Set<string>([focusNodeId]);
      const queue = [focusNodeId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const e of adj.get(cur) || []) {
          edgeIds.add(e.id);
          const next = dir === 'fwd' ? e.target : e.source;
          if (!visited.has(next)) {
            visited.add(next);
            nodeIds.add(next);
            queue.push(next);
          }
        }
      }
    };

    walk(outgoing, 'fwd');
    walk(incoming, 'rev');
    return { connectedToFocusIds: nodeIds, connectedToFocusEdgeIds: edgeIds };
  }, [focusNodeId, filteredData.edges, fullChainTrace]);

  /** Scales and centers the entire flowchart graph within the current viewport bounds. */
  const fitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el || layout.positioned.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const scaleX = (rect.width - 48) / layout.canvasWidth;
    const scaleY = (rect.height - 48) / layout.canvasHeight;
    const nextScale = Math.min(1.05, Math.max(0.32, Math.min(scaleX, scaleY)));
    const nextX = Math.max(16, (rect.width - layout.canvasWidth * nextScale) / 2);
    const nextY = Math.max(12, (rect.height - layout.canvasHeight * nextScale) / 2);
    setScale(Number(nextScale.toFixed(2)));
    setPan({ x: Math.round(nextX), y: Math.round(nextY) });
  }, [layout.canvasWidth, layout.canvasHeight, layout.positioned.length]);

  const didAutoFitRef = useRef(false);
  useEffect(() => {
    if (!didAutoFitRef.current && layout.positioned.length > 0) {
      didAutoFitRef.current = true;
      const raf = requestAnimationFrame(() => fitView());
      return () => cancelAnimationFrame(raf);
    }
  }, [layout.positioned.length, fitView]);

  // Smoothly auto-pan toward live compiling node if "Follow Live" is active
  const lastLiveNodeId = useMemo(() => {
    const liveNode = layout.positioned.find((p) => p.node.status === 'implementing');
    return liveNode?.node.id || null;
  }, [layout.positioned]);

  const viewStateRef = useRef({ scale, pan });
  useEffect(() => {
    viewStateRef.current = { scale, pan };
  }, [scale, pan]);
  const lastFollowedNodeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!followLive || !lastLiveNodeId || !viewportRef.current) return;
    if (lastFollowedNodeRef.current === lastLiveNodeId) return;
    lastFollowedNodeRef.current = lastLiveNodeId;

    const target = layout.posById.get(lastLiveNodeId);
    if (!target) return;
    const raf = requestAnimationFrame(() => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const { scale: curScale, pan: curPan } = viewStateRef.current;
      const nodeScreenX = target.x * curScale + curPan.x;
      const nodeScreenY = target.y * curScale + curPan.y;
      const inView =
        nodeScreenX >= 24 &&
        nodeScreenY >= 24 &&
        nodeScreenX + target.width * curScale <= rect.width - 24 &&
        nodeScreenY + target.height * curScale <= rect.height - 24;
      if (!inView) {
        setPan({
          x: Math.round(rect.width / 2 - (target.x + target.width / 2) * curScale),
          y: Math.round(rect.height / 2 - (target.y + target.height / 2) * curScale),
        });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [followLive, lastLiveNodeId, layout.posById]);

  /** Zooms by `delta`, preserving the world coordinates under `(clientX, clientY)` when provided. */
  const adjustZoom = useCallback((delta: number, clientX?: number, clientY?: number) => {
    setScale((prevScale) => {
      const nextScale = Math.min(2.2, Math.max(0.25, Number((prevScale + delta).toFixed(2))));
      if (nextScale === prevScale) return prevScale;

      if (clientX !== undefined && clientY !== undefined && viewportRef.current) {
        const rect = viewportRef.current.getBoundingClientRect();
        const cursorX = clientX - rect.left;
        const cursorY = clientY - rect.top;
        setPan((prevPan) => {
          const worldX = (cursorX - prevPan.x) / prevScale;
          const worldY = (cursorY - prevPan.y) / prevScale;
          return {
            x: Math.round(cursorX - worldX * nextScale),
            y: Math.round(cursorY - worldY * nextScale),
          };
        });
      }
      return nextScale;
    });
  }, []);

  // Attach non-passive wheel listener for smooth zoom-to-pointer without page scroll bleed
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        const step = e.deltaY < 0 ? 0.1 : -0.1;
        adjustZoom(step, e.clientX, e.clientY);
      } else {
        setPan((prev) => ({
          x: Math.round(prev.x - e.deltaX),
          y: Math.round(prev.y - e.deltaY),
        }));
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [adjustZoom]);

  /** Begins canvas background panning on primary pointer down outside cards/toolbar UI. */
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-node-card="true"], [data-canvas-ui="true"]')) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: pan.x,
      origPanY: pan.y,
    };
    setIsDragging(true);
  };

  /** Updates viewport pan offset while dragging the canvas background. */
  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || dragRef.current.pointerId !== e.pointerId) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan({
      x: Math.round(dragRef.current.origPanX + dx),
      y: Math.round(dragRef.current.origPanY + dy),
    });
  };

  /** Completes active canvas drag panning on pointer release or cancellation. */
  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current.active && dragRef.current.pointerId === e.pointerId) {
      dragRef.current.active = false;
      setIsDragging(false);
    }
  };

  /** Keyboard shortcuts for canvas navigation (`+`/`-` zoom, `0` fit view, `Escape` deselect). */
  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      adjustZoom(0.15);
    } else if (e.key === '-') {
      e.preventDefault();
      adjustZoom(-0.15);
    } else if (e.key === '0') {
      e.preventDefault();
      fitView();
    } else if (e.key === 'Escape') {
      setSelectedNodeId(null);
    }
  };

  const selectedNode = useMemo(
    () => (selectedNodeId ? filteredData.nodes.find((n) => n.id === selectedNodeId) || null : null),
    [selectedNodeId, filteredData.nodes]
  );

  const selectedLinks = useMemo(() => {
    if (!selectedNode) return { incoming: [], outgoing: [] };
    const nodeMap = new Map(filteredData.nodes.map((n) => [n.id, n]));
    const incoming = filteredData.edges
      .filter((e) => e.target === selectedNode.id)
      .map((e) => ({ edge: e, peer: nodeMap.get(e.source) }))
      .filter((item): item is { edge: LogicFlowEdge; peer: LogicFlowNode } => Boolean(item.peer));
    const outgoing = filteredData.edges
      .filter((e) => e.source === selectedNode.id)
      .map((e) => ({ edge: e, peer: nodeMap.get(e.target) }))
      .filter((item): item is { edge: LogicFlowEdge; peer: LogicFlowNode } => Boolean(item.peer));
    return { incoming, outgoing };
  }, [selectedNode, filteredData.edges, filteredData.nodes]);

  const edgeOffsetById = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const e of filteredData.edges) {
      const pairKey = e.source < e.target ? `${e.source}||${e.target}` : `${e.target}||${e.source}`;
      const arr = groups.get(pairKey) || [];
      arr.push(e.id);
      groups.set(pairKey, arr);
    }
    const offsets = new Map<string, number>();
    for (const ids of groups.values()) {
      if (ids.length <= 1) continue;
      ids.forEach((id, idx) => {
        offsets.set(id, (idx - (ids.length - 1) / 2) * 18);
      });
    }
    return offsets;
  }, [filteredData.edges]);

  /** Selects a linked peer node and centers the viewport on it (accounting for inspector drawer). */
  const jumpToNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    const pos = layout.posById.get(nodeId);
    const el = viewportRef.current;
    if (!pos || !el) return;
    const rect = el.getBoundingClientRect();
    setPan({
      x: Math.round(rect.width / 2 - (pos.x + pos.width / 2) * scale - 140),
      y: Math.round(rect.height / 2 - (pos.y + pos.height / 2) * scale),
    });
  };

  return (
    <div className="w-full h-full flex flex-col bg-slate-950 relative overflow-hidden">
      {/* Top Toolbar */}
      <div
        data-canvas-ui="true"
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-900/95 border-b border-slate-800 z-20"
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 pointer-events-none" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter auth, login, API, file..."
              aria-label="Filter logic flowchart nodes"
              className="pl-7 pr-6 py-1 bg-slate-950 border border-slate-700 rounded text-[11px] font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 w-48"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear filter"
                className="absolute right-1.5 text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 text-[10px] font-mono">
            {(
              [
                ['all', 'All'],
                ['feature', 'Features'],
                ['module', 'Architect'],
                ['ui', 'UI'],
                ['api', 'Backend'],
                ['logic', 'Coder'],
                ['entity', 'DB'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setKindFilter(key)}
                aria-pressed={kindFilter === key}
                className={`px-2 py-1 rounded border transition-colors cursor-pointer ${
                  kindFilter === key
                    ? 'bg-indigo-600/30 border-indigo-400 text-indigo-100 font-bold'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-600'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Zoom & Canvas Controls */}
        <div className="flex items-center gap-1.5 text-[11px] font-mono">
          {graph?.stats && (
            <span className="hidden xl:inline-flex items-center gap-1.5 px-2 py-1 bg-slate-950 border border-slate-800 rounded text-[10px] text-slate-300">
              <GitBranch className="w-3 h-3 text-indigo-400" aria-hidden="true" />
              {graph.stats.totalNodes} nodes · {graph.stats.totalEdges} links
            </span>
          )}

          <button
            type="button"
            onClick={() => setFullChainTrace((v) => !v)}
            aria-pressed={fullChainTrace}
            title="Trace full multi-hop Feature ➔ Architect ➔ Backend ➔ Coder ➔ DB chain when hovering/selecting"
            className={`px-2 py-1 rounded border flex items-center gap-1 cursor-pointer transition-colors ${
              fullChainTrace
                ? 'bg-violet-500/20 border-violet-400/60 text-violet-100'
                : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
            }`}
          >
            <GitBranch className="w-3 h-3" aria-hidden="true" />
            <span>{fullChainTrace ? 'Full Trace' : '1-Hop'}</span>
          </button>

          <button
            type="button"
            onClick={() => setFollowLive((v) => !v)}
            aria-pressed={followLive}
            title="Auto-center viewport on the node currently being built"
            className={`px-2 py-1 rounded border flex items-center gap-1 cursor-pointer transition-colors ${
              followLive
                ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-200'
                : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
            }`}
          >
            <Radio className="w-3 h-3" aria-hidden="true" />
            <span>Follow</span>
          </button>

          <div className="flex items-center bg-slate-950 border border-slate-700 rounded overflow-hidden">
            <button
              type="button"
              onClick={() => adjustZoom(-0.15)}
              aria-label="Zoom out"
              title="Zoom Out (-)"
              className="p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setScale(1);
                fitView();
              }}
              title="Reset zoom / Fit view"
              className="px-2 py-1 text-[10px] font-bold text-slate-200 hover:bg-slate-800 border-x border-slate-800 min-w-[46px] text-center cursor-pointer"
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(0.15)}
              aria-label="Zoom in"
              title="Zoom In (+)"
              className="p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={fitView}
            aria-label="Fit flowchart to view"
            title="Fit View (0)"
            className="p-1.5 rounded bg-slate-950 border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>

          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh logic flowchart"
              title="Rebuild Live Graph"
              className="p-1.5 rounded bg-slate-950 border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-indigo-400' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {/* Interactive Pan/Zoom Canvas */}
      <div
        ref={viewportRef}
        tabIndex={0}
        role="region"
        aria-label="Interactive Zoomable Logic Flowchart Canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={handleCanvasKeyDown}
        style={{
          backgroundImage:
            'radial-gradient(circle, rgba(148, 163, 184, 0.16) 1px, transparent 1px)',
          backgroundSize: `${Math.max(12, Math.round(24 * scale))}px ${Math.max(12, Math.round(24 * scale))}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
        className={`flex-1 relative overflow-hidden select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        {layout.positioned.length === 0 ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-slate-400 p-6 text-center pointer-events-none">
            <GitBranch className="w-10 h-10 text-slate-700" aria-hidden="true" />
            <div className="text-sm font-semibold text-slate-200">
              Waiting for first features, architecture, or code artifacts...
            </div>
            <p className="text-xs text-slate-400 max-w-md">
              As Queen, Planner, Architect, System, Designer, Blueprinter, and Coder run, every feature, screen, API route, module, and database link appears here live.
            </p>
          </div>
        ) : (
          <div
            style={{
              width: layout.canvasWidth,
              height: layout.canvasHeight,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
              transformOrigin: '0 0',
            }}
            className="absolute top-0 left-0 will-change-transform"
          >
            {/* Colored Swimlane Backdrops + Headers */}
            {layout.lanesUsed.map(({ lane, x }) => {
              const info = LANE_TITLES[lane] || {
                title: `Layer ${lane + 1}`,
                badge: 'Runtime',
                accent: '#94a3b8',
                columnBg: 'bg-slate-900/20',
                borderTop: 'border-t-slate-500',
              };
              return (
                <React.Fragment key={lane}>
                  <div
                    style={{ left: x - 10, top: 8, width: NODE_W + 20, height: layout.canvasHeight - 16 }}
                    className={`absolute rounded-2xl border border-white/[0.04] pointer-events-none ${info.columnBg}`}
                  />
                  <div
                    style={{ left: x, top: 14, width: NODE_W }}
                    className={`absolute flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-900/95 border border-slate-700/80 border-t-2 ${info.borderTop} text-[10px] font-mono pointer-events-none shadow-md`}
                  >
                    <span className="font-bold text-slate-100">{info.title}</span>
                    <span style={{ color: info.accent }} className="text-[9px] font-semibold">
                      {info.badge}
                    </span>
                  </div>
                </React.Fragment>
              );
            })}

            {/* Edges SVG Layer */}
            <svg
              width={layout.canvasWidth}
              height={layout.canvasHeight}
              aria-hidden="true"
              className="absolute inset-0 pointer-events-none overflow-visible"
            >
              <defs>
                {(Object.keys(EDGE_COLORS) as LogicEdgeKind[]).map((kind) => (
                  <React.Fragment key={kind}>
                    <marker
                      id={`${markerUid}-arrow-${kind}`}
                      markerWidth="8"
                      markerHeight="8"
                      refX="7"
                      refY="4"
                      orient="auto"
                    >
                      <path d="M 0 1 L 7 4 L 0 7 z" fill={EDGE_COLORS[kind]} />
                    </marker>
                    <marker
                      id={`${markerUid}-arrow-start-${kind}`}
                      markerWidth="8"
                      markerHeight="8"
                      refX="1"
                      refY="4"
                      orient="auto"
                    >
                      <path d="M 7 1 L 0 4 L 7 7 z" fill={EDGE_COLORS[kind]} />
                    </marker>
                  </React.Fragment>
                ))}
              </defs>

              {filteredData.edges.map((edge) => {
                const src = layout.posById.get(edge.source);
                const tgt = layout.posById.get(edge.target);
                if (!src || !tgt) return null;

                const laneOffset = edgeOffsetById.get(edge.id) || 0;
                const forward = src.x <= tgt.x;
                const x1 = forward ? src.x + src.width : src.x;
                const y1 = src.y + src.height / 2 + laneOffset;
                const x2 = forward ? tgt.x : tgt.x + tgt.width;
                const y2 = tgt.y + tgt.height / 2 + laneOffset;

                const dx = Math.max(54, Math.abs(x2 - x1) * 0.45);
                const c1x = src.visualCol === tgt.visualCol ? x1 + 72 : forward ? x1 + dx : x1 - dx;
                const c2x = src.visualCol === tgt.visualCol ? x2 + 72 : forward ? x2 - dx : x2 + dx;
                const pathD = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;

                const midX = (x1 + x2) / 2 + (src.visualCol === tgt.visualCol ? 48 : 0);
                const midY = (y1 + y2) / 2;

                const isInFocusedChain =
                  connectedToFocusEdgeIds !== null && connectedToFocusEdgeIds.has(edge.id);
                const isFocused =
                  hoveredEdgeId === edge.id ||
                  focusNodeId === edge.source ||
                  focusNodeId === edge.target ||
                  isInFocusedChain;
                const dimmedBySearch =
                  matchedNodeIds !== null &&
                  !matchedNodeIds.has(edge.source) &&
                  !matchedNodeIds.has(edge.target);
                const dimmedByFocus =
                  focusNodeId !== null && !isFocused;

                const strokeColor = EDGE_COLORS[edge.kind] || '#94a3b8';
                const opacity = dimmedBySearch ? 0.12 : dimmedByFocus ? 0.14 : isFocused || edge.live ? 1 : 0.7;
                const showLabel =
                  isFocused ||
                  edge.live ||
                  (filteredData.edges.length <= 18 && !dimmedBySearch && !dimmedByFocus);

                return (
                  <g
                    key={edge.id}
                    className="pointer-events-auto cursor-pointer"
                    onMouseEnter={() => setHoveredEdgeId(edge.id)}
                    onMouseLeave={() => setHoveredEdgeId(null)}
                  >
                    <path d={pathD} fill="none" stroke="transparent" strokeWidth="14" />
                    {(isFocused || edge.live) && (
                      <path
                        d={pathD}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={5}
                        strokeOpacity={0.18}
                      />
                    )}
                    <path
                      d={pathD}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={isFocused || edge.live ? 2.6 : 1.75}
                      strokeOpacity={opacity}
                      strokeDasharray={edge.live || isInFocusedChain ? '7 5' : undefined}
                      markerStart={
                        edge.bidirectional ? `url(#${markerUid}-arrow-start-${edge.kind})` : undefined
                      }
                      markerEnd={`url(#${markerUid}-arrow-${edge.kind})`}
                    >
                      {(edge.live || isInFocusedChain) && (
                        <animate
                          attributeName="stroke-dashoffset"
                          from="24"
                          to="0"
                          dur={edge.live ? '0.65s' : '1.4s'}
                          repeatCount="indefinite"
                        />
                      )}
                    </path>

                    {edge.live && (
                      <circle r="3.5" fill={strokeColor}>
                        <animateMotion dur="1.1s" repeatCount="indefinite" path={pathD} />
                      </circle>
                    )}

                    {showLabel && edge.label && (
                      <g transform={`translate(${midX}, ${midY})`}>
                        <rect
                          x={-Math.min(125, edge.label.length * 3.6 + 10)}
                          y={-9}
                          width={Math.min(250, edge.label.length * 7.2 + 20)}
                          height={18}
                          rx={5}
                          fill="#020617"
                          fillOpacity={0.95}
                          stroke={strokeColor}
                          strokeOpacity={isFocused ? 0.95 : 0.55}
                          strokeWidth={1}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill="#f1f5f9"
                          fontSize="9.5"
                          fontFamily="monospace"
                        >
                          {edge.label.length > 34 ? `${edge.label.slice(0, 33)}…` : edge.label}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Interactive Node Cards */}
            {layout.positioned.map(({ node, x, y, width, height }) => {
              const kindStyle = KIND_META[node.kind];
              const statusStyle = STATUS_META[node.status];
              const agentChip = AGENT_CHIP_STYLES[node.agentOwner] || 'bg-slate-800 text-slate-200 border-slate-600';
              const isSelected = selectedNodeId === node.id;
              const isHighlighted =
                (matchedNodeIds !== null && matchedNodeIds.has(node.id)) ||
                (connectedToFocusIds !== null && connectedToFocusIds.has(node.id));
              const isDimmed =
                (matchedNodeIds !== null && !matchedNodeIds.has(node.id)) ||
                (connectedToFocusIds !== null && !connectedToFocusIds.has(node.id));

              return (
                <button
                  key={node.id}
                  type="button"
                  data-node-card="true"
                  aria-pressed={isSelected}
                  aria-label={`${kindStyle.tag} node ${node.label}, status ${statusStyle.label}`}
                  onClick={() => setSelectedNodeId((prev) => (prev === node.id ? null : node.id))}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                  style={{ left: x, top: y, width, height }}
                  className={`group absolute text-left rounded-xl p-2.5 pt-3 border transition-all flex flex-col justify-between gap-1 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 shadow-lg ${
                    kindStyle.bg
                  } ${
                    isSelected
                      ? 'border-white ring-2 ring-indigo-400 shadow-[0_0_28px_rgba(99,102,241,0.55)] z-10'
                      : node.status === 'implementing'
                      ? 'border-indigo-300 shadow-[0_0_24px_rgba(99,102,241,0.45)]'
                      : isHighlighted
                      ? `${kindStyle.border} shadow-[0_0_20px_rgba(56,189,248,0.28)]`
                      : `${kindStyle.border} hover:border-slate-200 hover:-translate-y-0.5`
                  } ${isDimmed ? 'opacity-20' : 'opacity-100'}`}
                >
                  {/* Top Gradient Accent Stripe */}
                  <span
                    aria-hidden="true"
                    className={`absolute top-0 left-0 right-0 h-1 rounded-t-xl bg-gradient-to-r ${kindStyle.stripe}`}
                  />

                  {/* Input & Output Port Dots */}
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: kindStyle.portColor }}
                    className="w-2 h-2 rounded-full border border-slate-950 absolute -left-1 top-1/2 -translate-y-1/2 opacity-80 group-hover:opacity-100"
                  />
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: kindStyle.portColor }}
                    className="w-2 h-2 rounded-full border border-slate-950 absolute -right-1 top-1/2 -translate-y-1/2 opacity-80 group-hover:opacity-100"
                  />

                  {/* Top Row: Kind + Status */}
                  <div className="flex items-center justify-between gap-1 w-full">
                    <span className={`inline-flex items-center gap-1 text-[9px] font-mono font-bold ${kindStyle.accent}`}>
                      {renderKindIcon(node.kind)}
                      <span>{kindStyle.tag}</span>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[8.5px] font-mono font-bold ${statusStyle.badgeClass}`}
                    >
                      {renderStatusIcon(node.status)}
                      <span>{statusStyle.label}</span>
                    </span>
                  </div>

                  {/* Middle: Label + Subtitle */}
                  <div className="min-w-0">
                    <div className="text-[12px] font-bold text-white truncate">{node.label}</div>
                    <div className="text-[9.5px] font-mono text-slate-300/85 truncate">
                      {node.subtitle || node.detail}
                    </div>
                  </div>

                  {/* Bottom: Agent Owner Chip + Exports/Imports/Tokens */}
                  <div className="flex items-center justify-between gap-1 pt-1 border-t border-white/10 text-[9px] font-mono w-full">
                    <span className={`px-1.5 py-0.2 rounded border text-[8.5px] font-semibold truncate ${agentChip}`}>
                      {node.agentOwner}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {node.imports && node.imports.length > 0 && (
                        <span
                          title={`Imports ${node.imports.length} local module(s)`}
                          className="px-1 py-0.2 rounded bg-sky-950/90 border border-sky-700/60 text-sky-200 text-[8.5px]"
                        >
                          ←{node.imports.length}
                        </span>
                      )}
                      {node.streamingTokens !== undefined && node.status === 'implementing' ? (
                        <span className="text-indigo-200 font-bold">{node.streamingTokens}t</span>
                      ) : node.symbols.length > 0 ? (
                        <span className="px-1.5 py-0.2 rounded bg-slate-950/90 border border-emerald-500/40 text-emerald-200 max-w-[105px] truncate">
                          {node.symbols[0]}
                          {node.symbols.length > 1 ? ` +${node.symbols.length - 1}` : ''}
                        </span>
                      ) : node.lineCount ? (
                        <span className="text-slate-300">{node.lineCount}L</span>
                      ) : null}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Legend Pill (Bottom-Left) */}
        <div
          data-canvas-ui="true"
          className="absolute bottom-3 left-3 bg-slate-900/90 border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-[9.5px] font-mono text-slate-300 hidden md:flex items-center gap-3 z-10 backdrop-blur-sm"
        >
          <span className="inline-flex items-center gap-1"><span className="w-2 h-0.5 bg-purple-400 inline-block" /> Navigates</span>
          <span className="inline-flex items-center gap-1"><span className="w-2 h-0.5 bg-sky-400 inline-block" /> Calls API</span>
          <span className="inline-flex items-center gap-1 text-emerald-300"><span aria-hidden="true">⇄</span> Imports / Exports</span>
          <span className="inline-flex items-center gap-1"><span className="w-2 h-0.5 bg-amber-400 inline-block" /> Data/DB</span>
          <span className="text-slate-500">Scroll = Zoom · Drag = Pan</span>
        </div>

        {/* Minimap (Bottom-Right) */}
        {layout.positioned.length > 0 && !selectedNode && (
          <div
            data-canvas-ui="true"
            className="hidden sm:block absolute bottom-3 right-3 w-40 h-24 bg-slate-900/90 border border-slate-700 rounded-lg p-1.5 z-10 shadow-lg"
            aria-label="Flowchart Minimap"
          >
            <svg
              viewBox={`0 0 ${layout.canvasWidth} ${layout.canvasHeight}`}
              className="w-full h-full"
            >
              {layout.positioned.map(({ node, x, y, width, height }) => (
                <rect
                  key={node.id}
                  x={x}
                  y={y}
                  width={width}
                  height={height}
                  rx={14}
                  fill={
                    node.status === 'implementing'
                      ? '#6366f1'
                      : node.status === 'issue'
                      ? '#f43f5e'
                      : node.kind === 'api'
                      ? '#38bdf8'
                      : node.kind === 'entity'
                      ? '#fbbf24'
                      : '#34d399'
                  }
                  fillOpacity={0.7}
                />
              ))}
            </svg>
          </div>
        )}

        {/* Selected Node Detail Inspector Drawer */}
        {selectedNode && (
          <aside
            data-canvas-ui="true"
            aria-label={`Details for ${selectedNode.label}`}
            className="absolute top-3 right-3 bottom-3 w-80 max-w-[calc(100%-24px)] bg-slate-900/95 border border-slate-600 rounded-xl shadow-2xl z-20 flex flex-col overflow-hidden backdrop-blur-md"
          >
            <div className="flex items-start justify-between gap-2 p-3 border-b border-slate-800 bg-slate-950/60">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[10px] font-mono">
                  {renderKindIcon(selectedNode.kind)}
                  <span className="font-bold text-slate-200">{KIND_META[selectedNode.kind].tag}</span>
                  <span className={`px-1.5 py-0.2 rounded border text-[9px] font-bold ${STATUS_META[selectedNode.status].badgeClass}`}>
                    {STATUS_META[selectedNode.status].label}
                  </span>
                </div>
                <h5 className="text-sm font-bold text-white mt-1 break-words">{selectedNode.label}</h5>
                {selectedNode.subtitle && (
                  <div className="text-[10px] font-mono text-slate-400 break-all">{selectedNode.subtitle}</div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                aria-label="Close inspector"
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer shrink-0"
              >
                <Minimize2 className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3 text-xs">
              <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-2.5 text-[11px] text-slate-200 leading-relaxed">
                {selectedNode.detail}
              </div>

              <div className="flex items-center justify-between text-[10px] font-mono bg-slate-950/50 px-2.5 py-1.5 rounded border border-slate-800">
                <span className="text-slate-400">Authoring Agent:</span>
                <span className="font-bold text-indigo-300">{selectedNode.agentOwner}</span>
              </div>

              {selectedNode.files.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">Linked Files</div>
                  <div className="flex flex-col gap-1">
                    {selectedNode.files.map((fp) => (
                      <button
                        key={fp}
                        type="button"
                        onClick={() => onOpenFile?.(fp)}
                        className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-slate-950 border border-slate-800 hover:border-indigo-400 text-[10.5px] font-mono text-sky-300 cursor-pointer text-left"
                      >
                        <span className="flex items-center gap-1.5 truncate">
                          <FileCode className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{fp}</span>
                        </span>
                        {onOpenFile && <ExternalLink className="w-3 h-3 shrink-0 text-slate-400" aria-hidden="true" />}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {selectedNode.exportDetails && selectedNode.exportDetails.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">Exports &amp; Signatures</div>
                  <div className="flex flex-col gap-1">
                    {selectedNode.exportDetails.slice(0, 10).map((exp, idx) => (
                      <div
                        key={`${exp.name}-${idx}`}
                        className="px-2 py-1 rounded bg-slate-950 border border-emerald-500/30 text-[10px] font-mono"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-emerald-300 font-bold">{exp.name}</span>
                          <span className="text-[9px] text-slate-500">{exp.kind}</span>
                        </div>
                        {exp.signature && (
                          <div className="text-[9px] text-slate-400 truncate mt-0.5">{exp.signature}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : selectedNode.symbols.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">Exports / Symbols / Fields</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedNode.symbols.map((sym) => (
                      <code
                        key={sym}
                        className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-[10px] font-mono text-emerald-300"
                      >
                        {sym}
                      </code>
                    ))}
                  </div>
                </div>
              ) : null}

              {selectedNode.imports && selectedNode.imports.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">Local Imports</div>
                  <div className="flex flex-col gap-1">
                    {selectedNode.imports.map((imp) => (
                      <div
                        key={imp.path}
                        className="px-2 py-1 rounded bg-slate-950 border border-sky-700/40 text-[10px] font-mono"
                      >
                        <div className="text-sky-300 truncate">{imp.path}</div>
                        {imp.names.length > 0 && (
                          <div className="text-[9px] text-slate-400 mt-0.5">
                            {`{ ${imp.names.join(', ')} }`}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {selectedNode.packages && selectedNode.packages.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">Packages Used</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedNode.packages.map((pkg) => (
                      <code
                        key={pkg}
                        className="px-1.5 py-0.5 rounded bg-violet-950/60 border border-violet-500/40 text-[10px] font-mono text-violet-200"
                      >
                        {pkg}
                      </code>
                    ))}
                  </div>
                </div>
              )}

              {selectedLinks.incoming.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">
                    Triggered / Used By ({selectedLinks.incoming.length})
                  </div>
                  {selectedLinks.incoming.map(({ edge, peer }) => (
                    <button
                      key={edge.id}
                      type="button"
                      onClick={() => jumpToNode(peer.id)}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-950 border border-slate-800 hover:border-slate-500 text-[10px] font-mono text-left cursor-pointer"
                    >
                      <span className="text-slate-200 truncate">{peer.label}</span>
                      <span className="text-sky-400 shrink-0">
                        {edge.bidirectional
                          ? edge.reverseLabel
                            ? `⇄ ${edge.reverseLabel}`
                            : edge.label.includes('⇄')
                            ? edge.label
                            : `⇄ ${edge.label}`
                          : edge.label}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {selectedLinks.outgoing.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-slate-400 uppercase">
                    Calls / Depends On ({selectedLinks.outgoing.length})
                  </div>
                  {selectedLinks.outgoing.map(({ edge, peer }) => (
                    <button
                      key={edge.id}
                      type="button"
                      onClick={() => jumpToNode(peer.id)}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-950 border border-slate-800 hover:border-slate-500 text-[10px] font-mono text-left cursor-pointer"
                    >
                      <span className="text-emerald-300 shrink-0">
                        {edge.bidirectional && !edge.label.includes('⇄') ? `⇄ ${edge.label}` : edge.label}
                      </span>
                      <span className="text-slate-200 truncate">{peer.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {selectedNode.findings && selectedNode.findings.length > 0 && (
                <div className="flex flex-col gap-1">
                  <div className="text-[10px] font-mono font-bold text-amber-300 uppercase">QA &amp; Security Findings</div>
                  {selectedNode.findings.map((f, i) => (
                    <div key={i} className="p-2 rounded bg-amber-950/30 border border-amber-700/40 text-[10px] text-amber-200">
                      {f}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
