/**
 * @fileoverview Shared TypeScript types and client-safe SSE live-stream overlay merger
 * for the Ruflo Logic Flow visualization graph (`LogicFlowGraph`).
 */

/** Architectural layer classification of a node in the 6-lane Logic Flow graph. */
export type LogicNodeKind = 'feature' | 'ui' | 'api' | 'module' | 'logic' | 'entity';

/** Lifecycle readiness status displayed on Logic Flow nodes. */
export type LogicNodeStatus =
  | 'planned'
  | 'specifying'
  | 'implementing'
  | 'implemented'
  | 'verified'
  | 'issue';

/** Semantic relationship classification for edges connecting Logic Flow nodes. */
export type LogicEdgeKind =
  | 'implements'
  | 'depends_on'
  | 'imports'
  | 'calls_api'
  | 'navigates'
  | 'data_access';

/** Resolved file import metadata displayed in Logic Flow node inspection panels. */
export interface LogicImportDetail {
  /** Resolved workspace-relative path of the imported module. */
  path: string;
  /** Imported symbol names (up to 6 previewed). */
  names: string[];
}

/** Exported symbol metadata attached to Logic Flow code nodes. */
export interface LogicExportDetail {
  /** Exported identifier or local fallback name for default exports. */
  name: string;
  /** Declaration kind (function, class, const, type, etc.). */
  kind: string;
  /** Optional concise TypeScript signature preview. */
  signature?: string;
}

/** Single node in the 6-lane Logic Flow graph. */
export interface LogicFlowNode {
  /** Deterministic unique node identifier. */
  id: string;
  /** Human-readable node heading. */
  label: string;
  /** Secondary subtitle (typically route or file path). */
  subtitle?: string;
  /** Semantic category of the node. */
  kind: LogicNodeKind;
  /** Lane index left-to-right: 0=Feature, 1=Architecture/Modules, 2=UI, 3=Backend/API, 4=Core Logic, 5=Data/Schema */
  lane: number;
  /** Current implementation/verification status. */
  status: LogicNodeStatus;
  /** Responsible Ruflo stage agent (e.g., `Queen`, `Architect`, `Coder`). */
  agentOwner: string;
  /** Concise description of responsibility or purpose. */
  detail: string;
  /** Associated workspace file paths. */
  files: string[];
  /** Exported symbols or schema field previews. */
  symbols: string[];
  /** Linked feature names. */
  features: string[];
  /** Resolved internal file imports. */
  imports?: LogicImportDetail[];
  /** Detailed exported symbols and signatures. */
  exportDetails?: LogicExportDetail[];
  /** External NPM packages referenced by this node's files. */
  packages?: string[];
  /** Associated HTTP route paths or endpoints. */
  endpoints?: string[];
  /** Active verification/security findings linked to this node. */
  findings?: string[];
  /** Source line count when implemented. */
  lineCount?: number;
  /** Active LLM streaming token count during live generation. */
  streamingTokens?: number;
}

/** Directed or consolidated bidirectional edge in the Logic Flow graph. */
export interface LogicFlowEdge {
  /** Deterministic edge identifier. */
  id: string;
  /** Source node ID. */
  source: string;
  /** Target node ID. */
  target: string;
  /** Semantic relationship type. */
  kind: LogicEdgeKind;
  /** Primary forward edge label. */
  label: string;
  /** Optional reverse label when reciprocal edges are consolidated. */
  reverseLabel?: string;
  /** Optional tooltip detail (imported symbol list or endpoint pair). */
  detail?: string;
  /** True when the edge represents a bidirectional import/export or HTML/script exchange. */
  bidirectional?: boolean;
  /** True when either endpoint is actively streaming or newly synthesized from live tokens. */
  live?: boolean;
}

/** Aggregate node/edge counts surfaced in the Logic Flow summary header. */
export interface LogicFlowStats {
  totalNodes: number;
  totalEdges: number;
  implementedFiles: number;
  plannedFiles: number;
  featuresCount: number;
  apisCount: number;
  entitiesCount: number;
}

/** Normalized snapshot input consumed by `buildLogicFlowFromSnapshot`. */
export interface LogicFlowSnapshotInput {
  conversationId: string;
  projectTitle: string;
  currentStage: string;
  pipelineStatus: string;
  originalPrompt?: string;
  specs: Record<string, string>;
  sourceFiles: Map<string, string>;
  requirements?: Array<{
    reqCode: string;
    originalRequirement: string;
    interpretation: string;
    status: string;
    responsibleAgent: string;
  }>;
  findings?: Array<{
    stageName: string;
    title: string;
    content: string;
    sourceId?: string;
    stale?: boolean;
  }>;
  verificationSuccess?: boolean | null;
  verificationFailures?: string[];
  stageAgentsCompleted?: string[];
}

/** Complete compiled Logic Flow graph payload returned to UI clients. */
export interface LogicFlowGraph {
  conversationId: string;
  projectTitle: string;
  currentStage: string;
  pipelineStatus: string;
  nodes: LogicFlowNode[];
  edges: LogicFlowEdge[];
  stats: LogicFlowStats;
  generatedAt: string;
}

/** Real-time SSE progress overlay merged onto a persisted `LogicFlowGraph`. */
export interface LiveStreamOverlayInput {
  currentStage: string;
  pipelineStatus: string;
  activeStreamingFile?: string | null;
  coderCurrentFile?: string;
  completedFiles?: string[];
  streamProgress?: {
    agent?: string;
    targetFile?: string;
    tokenCount?: number;
    latestText?: string;
    files?: string[];
    entities?: string[];
    apis?: Array<{ method?: string; route?: string }>;
  } | null;
}

/**
 * Normalizes a file path string for case-insensitive matching against graph file lists.
 *
 * @param value - Raw file path.
 * @returns Trimmed POSIX-slash path without leading `./` or `/`.
 */
function normPath(value: string): string {
  return String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Adds a speculative node and inferred `fetch()` / `import` edges when the LLM is
 * actively streaming a source file not yet present in the persisted base graph.
 *
 * @param nodes - Mutable array of graph nodes to extend.
 * @param edges - Mutable array of graph edges to extend.
 * @param overlay - Active SSE stream progress metadata.
 */
function addSpeculativeStreamNodes(
  nodes: LogicFlowNode[],
  edges: LogicFlowEdge[],
  overlay: LiveStreamOverlayInput
): void {
  const latestText = overlay.streamProgress?.latestText || '';
  const targetFile = normPath(
    overlay.streamProgress?.targetFile || overlay.coderCurrentFile || overlay.activeStreamingFile || ''
  );

  // If streaming a file not yet on any node, add a temporary live node so progress is visible right away
  if (targetFile && !targetFile.endsWith('.md')) {
    const exists = nodes.some((n) => n.files.some((f) => normPath(f).toLowerCase() === targetFile.toLowerCase()));
    if (!exists) {
      const lower = targetFile.toLowerCase();
      const isApi = lower.includes('/api/') || lower.includes('route.') || lower.includes('server');
      const isEntity = lower.includes('schema.prisma') || lower.includes('/models/');
      const isUi =
        lower.endsWith('.html') ||
        lower.endsWith('.css') ||
        lower.includes('/components/') ||
        lower.endsWith('page.tsx') ||
        lower.endsWith('page.jsx');
      const kind: LogicNodeKind = isEntity ? 'entity' : isApi ? 'api' : isUi ? 'ui' : 'logic';
      const lane = kind === 'ui' ? 2 : kind === 'api' ? 3 : kind === 'entity' ? 5 : 4;
      const base = targetFile.split('/').pop() || targetFile;

      const liveId = `live-file:${targetFile.toLowerCase()}`;
      nodes.push({
        id: liveId,
        label: base,
        subtitle: targetFile,
        kind,
        lane,
        status: 'implementing',
        agentOwner: overlay.currentStage || 'Coder',
        detail: `Actively streaming implementation (${overlay.streamProgress?.tokenCount || 0} tokens)`,
        files: [targetFile],
        symbols: Array.from(latestText.matchAll(/export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z0-9_]+)/g))
          .map((m) => m[1])
          .slice(0, 6),
        features: [],
        streamingTokens: overlay.streamProgress?.tokenCount,
      });

      // Infer speculative fetch('/api/...') links from live buffer
      for (const m of latestText.matchAll(/fetch\s*\(\s*[`'"'](\/api\/[a-zA-Z0-9_\-\/]+)/g)) {
        const route = m[1];
        const apiNode = nodes.find(
          (n) => n.kind === 'api' && (n.label.includes(route) || n.endpoints?.some((ep) => ep.includes(route)))
        );
        if (apiNode) {
          edges.push({
            id: `live-call:${liveId}->${apiNode.id}`,
            source: liveId,
            target: apiNode.id,
            kind: 'calls_api',
            label: `calls ${route}`,
            live: true,
          });
        }
      }

      // Infer speculative import links from live buffer
      for (const m of latestText.matchAll(/import\s+(?:\{([^}]+)\}|([A-Za-z0-9_]+))\s+from\s+['"]([^'"]+)['"]/g)) {
        const names = (m[1] || m[2] || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 3);
        const spec = m[3].replace(/^[@~]\//, '').replace(/^\.+\//, '').toLowerCase();
        if (!spec || spec.startsWith('react') || spec.startsWith('next')) continue;
        const targetNode = nodes.find((n) =>
          n.files.some((f) => f.toLowerCase().includes(spec))
        );
        if (targetNode && targetNode.id !== liveId) {
          const hasTwoWayExchange =
            names.length > 0 ||
            targetNode.symbols.length > 0 ||
            (targetNode.exportDetails?.length || 0) > 0;
          const preview = names.length > 0 ? names.join(', ') : targetNode.symbols.slice(0, 2).join(', ');
          edges.push({
            id: `live-imp:${liveId}->${targetNode.id}`,
            source: liveId,
            target: targetNode.id,
            kind: 'imports',
            label: hasTwoWayExchange
              ? names.length > 0
                ? `imports ${names.join(', ')} ⇄ exports`
                : preview
                ? `imports ⇄ exports ${preview}`
                : 'imports ⇄ exports'
              : 'imports',
            reverseLabel: hasTwoWayExchange ? (preview ? `exports ${preview}` : 'exports') : undefined,
            bidirectional: hasTwoWayExchange,
            live: true,
          });
        }
      }
    }
  }
}

/**
 * Pure client-safe merge combining persisted backend LogicFlowGraph with real-time SSE stream activity.
 *
 * @param baseGraph - Persisted backend graph snapshot (or `null` before initial load).
 * @param overlay - Live SSE progress state for the active pipeline run.
 * @returns Updated graph with live statuses, edge highlights, and speculative stream nodes.
 */
export function mergeLiveStreamIntoLogicFlow(
  baseGraph: LogicFlowGraph | null,
  overlay: LiveStreamOverlayInput
): LogicFlowGraph | null {
  if (!baseGraph) return null;

  const isActive = overlay.pipelineStatus === 'Active';
  const activeFile = normPath(
    overlay.streamProgress?.targetFile || overlay.coderCurrentFile || overlay.activeStreamingFile || ''
  ).toLowerCase();
  const completedSet = new Set((overlay.completedFiles || []).map((f) => normPath(f).toLowerCase()));

  const nodes: LogicFlowNode[] = baseGraph.nodes.map((node) => {
    const matchingActiveFile =
      isActive && activeFile && node.files.some((f) => normPath(f).toLowerCase() === activeFile);

    let nextStatus = node.status;
    let streamingTokens = node.streamingTokens;

    if (matchingActiveFile) {
      nextStatus = 'implementing';
      streamingTokens = overlay.streamProgress?.tokenCount ?? streamingTokens;
    } else if (
      node.files.length > 0 &&
      node.files.every((f) => completedSet.has(normPath(f).toLowerCase())) &&
      (nextStatus === 'planned' || nextStatus === 'specifying' || nextStatus === 'implementing')
    ) {
      nextStatus = 'implemented';
    } else if (
      isActive &&
      node.agentOwner === overlay.currentStage &&
      nextStatus === 'planned'
    ) {
      nextStatus = 'specifying';
      streamingTokens = overlay.streamProgress?.tokenCount ?? streamingTokens;
    }

    return {
      ...node,
      status: nextStatus,
      streamingTokens,
    };
  });

  const activeNodeIds = new Set(
    nodes.filter((n) => n.status === 'implementing' || n.status === 'specifying').map((n) => n.id)
  );

  const edges: LogicFlowEdge[] = baseGraph.edges.map((edge) => ({
    ...edge,
    live: edge.live || activeNodeIds.has(edge.source) || activeNodeIds.has(edge.target),
  }));

  if (isActive) {
    addSpeculativeStreamNodes(nodes, edges, overlay);
  }

  return {
    ...baseGraph,
    currentStage: overlay.currentStage || baseGraph.currentStage,
    pipelineStatus: overlay.pipelineStatus || baseGraph.pipelineStatus,
    nodes,
    edges,
    stats: {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      implementedFiles: nodes.filter((n) => n.status === 'implemented' || n.status === 'verified').length,
      plannedFiles: nodes.filter((n) => n.status === 'planned' || n.status === 'specifying').length,
      featuresCount: nodes.filter((n) => n.kind === 'feature').length,
      apisCount: nodes.filter((n) => n.kind === 'api').length,
      entitiesCount: nodes.filter((n) => n.kind === 'entity').length,
    },
  };
}
