/**
 * @fileoverview Compiler transforming a `LogicFlowSnapshotInput` into a 6-lane
 * `LogicFlowGraph` connecting Features, Architecture Modules, UI Screens, API
 * Endpoints, Core Logic files, Data Entities, and verification findings.
 */

import { parseArchitectureModulesSection, ParsedArchitectureModule } from './architecture-parser';
import { parseBlueprintFiles, BlueprintFileSection } from './blueprint-graph';
import {
  analyzeSourceFileInsights,
  classifySourceFile,
  extractBackendEndpointLinks,
  extractFeaturesFromSpecs,
  extractUiItemsFromSpec,
  nextRoutePathFromFile,
  normalizePathKey,
  scoreOverlap,
  type SourceCodeInsights,
} from './logic-flow-ast';
import { loadLogicFlowSnapshotInput } from './logic-flow-loader';
import type {
  LogicEdgeKind,
  LogicFlowEdge,
  LogicFlowGraph,
  LogicFlowNode,
  LogicFlowSnapshotInput,
  LogicNodeStatus,
} from './logic-flow-types';
import { parseTsConfigOptions } from './module-resolver';
import { extractProjectContract } from './spec-contract';
import { isControlPlaneArtifact, normalizeProjectPath } from './workspace-policy';

export type { LogicFlowSnapshotInput } from './logic-flow-types';

/**
 * Merges matching reciprocal `(A->B, B->A)` edges of the same kind into a single
 * bidirectional edge so the graph remains readable without overlapping arrows.
 *
 * @param rawEdges - Unconsolidated directed edge list.
 * @returns Edge list with reciprocal pairs collapsed into `bidirectional: true` edges.
 */
function consolidateReciprocalEdges(rawEdges: LogicFlowEdge[]): LogicFlowEdge[] {
  const out: LogicFlowEdge[] = [];
  const consumed = new Set<number>();
  const indexByReverse = new Map<string, number[]>();

  rawEdges.forEach((edge, idx) => {
    const key = `${edge.source}=>${edge.target}:${edge.kind}`;
    const list = indexByReverse.get(key) || [];
    list.push(idx);
    indexByReverse.set(key, list);
  });

  rawEdges.forEach((edge, idx) => {
    if (consumed.has(idx)) return;
    consumed.add(idx);

    const reverseKey = `${edge.target}=>${edge.source}:${edge.kind}`;
    const revIdx = indexByReverse.get(reverseKey)?.find((c) => !consumed.has(c));

    if (revIdx === undefined) {
      out.push(edge);
      return;
    }

    consumed.add(revIdx);
    const rev = rawEdges[revIdx];
    const stripExchangeSuffix = (text: string) => text.replace(/\s*⇄.*$/, '').trim();
    const fwdPart = stripExchangeSuffix(edge.label);
    const revPart = stripExchangeSuffix(rev.label);

    out.push({
      ...edge,
      label: fwdPart === revPart ? `${fwdPart} ⇄` : `${fwdPart} ⇄ ${revPart}`,
      reverseLabel: revPart,
      detail: [edge.detail, rev.detail].filter(Boolean).join(' | ') || undefined,
      bidirectional: true,
      live: edge.live || rev.live || undefined,
    });
  });

  return out;
}

/**
 * Pure snapshot-to-LogicFlowGraph compiler used both by the backend API and deterministic unit tests.
 *
 * @param input - Pre-loaded specs, workspace source files, requirements, findings, and verification state.
 * @returns Compiled 6-lane `LogicFlowGraph` with consolidated edges and aggregate stats.
 */
export function buildLogicFlowFromSnapshot(input: LogicFlowSnapshotInput): LogicFlowGraph {
  const nodes: LogicFlowNode[] = [];
  const edges: LogicFlowEdge[] = [];
  const nodeById = new Map<string, LogicFlowNode>();
  const edgeKeys = new Set<string>();
  const fileToNodeId = new Map<string, string>();
  const completedStages = new Set(input.stageAgentsCompleted || []);

  /** Upserts a node by ID, merging file ownership, symbols, imports, and status across passes. */
  const addNode = (node: LogicFlowNode): LogicFlowNode => {
    const existing = nodeById.get(node.id);
    if (existing) {
      existing.files = Array.from(new Set([...existing.files, ...node.files]));
      // Keep module nodes from claiming primary file-to-node lookup so concrete file nodes win
      if (existing.kind !== 'module') {
        for (const f of node.files) fileToNodeId.set(normalizePathKey(f), existing.id);
      }
      existing.symbols = Array.from(new Set([...existing.symbols, ...node.symbols]));
      existing.features = Array.from(new Set([...existing.features, ...node.features]));
      if (node.imports?.length) existing.imports = [...(existing.imports || []), ...node.imports];
      if (node.exportDetails?.length) existing.exportDetails = [...(existing.exportDetails || []), ...node.exportDetails];
      if (node.packages?.length) existing.packages = Array.from(new Set([...(existing.packages || []), ...node.packages]));
      if (node.endpoints) existing.endpoints = Array.from(new Set([...(existing.endpoints || []), ...node.endpoints]));
      if (node.lineCount) existing.lineCount = node.lineCount;
      if (node.status === 'implemented' || node.status === 'verified') existing.status = node.status;
      return existing;
    }
    nodeById.set(node.id, node);
    nodes.push(node);
    if (node.kind !== 'module') {
      for (const f of node.files) fileToNodeId.set(normalizePathKey(f), node.id);
    }
    return node;
  };

  /** Appends a deduplicated edge only when both endpoints exist and are distinct. */
  const addEdge = (
    source: string,
    target: string,
    kind: LogicEdgeKind,
    label: string,
    detail?: string,
    options?: { bidirectional?: boolean; reverseLabel?: string }
  ) => {
    if (!source || !target || source === target) return;
    if (!nodeById.has(source) || !nodeById.has(target)) return;
    const dedupKey = `${source}=>${target}:${kind}:${label}`;
    if (edgeKeys.has(dedupKey)) return;
    edgeKeys.add(dedupKey);
    edges.push({
      id: `edge:${edgeKeys.size}:${source}:${target}`,
      source,
      target,
      kind,
      label,
      ...(options?.reverseLabel ? { reverseLabel: options.reverseLabel } : {}),
      detail,
      ...(options?.bidirectional ? { bidirectional: true } : {}),
    });
  };

  const contract = extractProjectContract(input.specs);
  const archModules = input.specs['architecture.md']
    ? parseArchitectureModulesSection(input.specs['architecture.md']).modules
    : [];
  const blueprintSections = input.specs['blueprint.md'] ? parseBlueprintFiles(input.specs['blueprint.md']) : [];

  const blueprintByFile = new Map<string, BlueprintFileSection>();
  for (const bp of blueprintSections) {
    blueprintByFile.set(normalizePathKey(bp.file), bp);
  }

  const allSourcePaths = Array.from(input.sourceFiles.keys()).filter((p) => !isControlPlaneArtifact(p));
  const allKnownPaths = Array.from(
    new Set([
      ...allSourcePaths,
      ...blueprintSections.map((b) => normalizeProjectPath(b.file)),
      ...archModules.flatMap((m) => m.ownedFiles.map((f) => normalizeProjectPath(f))),
    ])
  ).filter((p) => p && !isControlPlaneArtifact(p));

  const tsConfigOpts = parseTsConfigOptions(input.sourceFiles.get('tsconfig.json') || '');

  // 1. LANE 0: Features (Planner / Queen / Requirements)
  const extractedFeatures = extractFeaturesFromSpecs(input.specs, input.requirements, input.originalPrompt);
  const featureNodeIds: string[] = [];
  for (const feat of extractedFeatures) {
    const id = `feature:${feat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`;
    addNode({
      id,
      label: feat.name,
      subtitle: 'Feature Flow',
      kind: 'feature',
      lane: 0,
      status: completedStages.has('Coder') ? 'implemented' : 'planned',
      agentOwner: feat.agentOwner,
      detail: feat.detail,
      files: [],
      symbols: [],
      features: [feat.name],
    });
    featureNodeIds.push(id);
  }

  const workflowOrder = [
    'register', 'signup', 'auth', 'login', 'session', 'profile', 'browse',
    'catalog', 'search', 'cart', 'purchase', 'checkout', 'payment', 'board', 'task', 'dashboard',
  ];
  const orderedFeatureNodes = [...featureNodeIds]
    .map((id) => ({ id, node: nodeById.get(id)! }))
    .filter((entry) => {
      const labelLower = entry.node.label.toLowerCase();
      if (/^r-\d+:/i.test(labelLower) || labelLower.startsWith('administrator')) return false;
      const text = `${labelLower} ${entry.node.detail}`.toLowerCase();
      return workflowOrder.some((kw) => text.includes(kw));
    })
    .sort((a, b) => {
      const ia = workflowOrder.findIndex((kw) => `${a.node.label} ${a.node.detail}`.toLowerCase().includes(kw));
      const ib = workflowOrder.findIndex((kw) => `${b.node.label} ${b.node.detail}`.toLowerCase().includes(kw));
      return ia - ib;
    });
  for (let i = 0; i < orderedFeatureNodes.length - 1; i++) {
    addEdge(orderedFeatureNodes[i].id, orderedFeatureNodes[i + 1].id, 'navigates', 'flows to');
  }

  // 2. LANE 1: Architectural Modules from architecture.md
  const moduleNameToId = new Map<string, string>();
  const fileOwnerModule = new Map<string, ParsedArchitectureModule>();
  for (const mod of archModules) {
    const modId = `module:${mod.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    moduleNameToId.set(mod.name.toLowerCase(), modId);
    for (const f of mod.ownedFiles) fileOwnerModule.set(normalizePathKey(f), mod);

    const ownedNorm = mod.ownedFiles.map((f) => normalizeProjectPath(f));
    const implementedOwned = ownedNorm.filter((f) =>
      allSourcePaths.some((sf) => normalizePathKey(sf) === f.toLowerCase())
    );
    const modStatus: LogicNodeStatus =
      ownedNorm.length > 0 && implementedOwned.length === ownedNorm.length
        ? 'implemented'
        : implementedOwned.length > 0 || completedStages.has('Blueprinter')
        ? 'specifying'
        : 'planned';

    addNode({
      id: modId,
      label: mod.name,
      subtitle: mod.isLogicalModule ? 'Logical Module' : `${ownedNorm.length} owned file(s)`,
      kind: 'module',
      lane: 1,
      status: modStatus,
      agentOwner: mod.responsibleAgent || 'Architect',
      detail: mod.responsibility || 'Architectural module defined by Architect',
      files: ownedNorm,
      symbols: mod.outputs || [],
      features: mod.supportsFeatures || [],
    });
  }

  for (const mod of archModules) {
    const srcId = moduleNameToId.get(mod.name.toLowerCase());
    if (!srcId) continue;
    for (const dep of mod.dependsOn || []) {
      const targetId = moduleNameToId.get(dep.trim().toLowerCase());
      if (targetId && targetId !== srcId) addEdge(srcId, targetId, 'depends_on', 'depends on');
    }
  }

  // 3. LANE 5: Database Models / Entities
  const entityByLowerName = new Map<string, string>();
  for (const model of contract.models) {
    const entityId = `entity:${model.name.toLowerCase()}`;
    entityByLowerName.set(model.name.toLowerCase(), entityId);
    const fieldEntries = Object.entries(model.fields || {});
    addNode({
      id: entityId,
      label: `Model: ${model.name}`,
      subtitle: `${fieldEntries.length} fields`,
      kind: 'entity',
      lane: 5,
      status: input.sourceFiles.has('prisma/schema.prisma') ? 'implemented' : 'planned',
      agentOwner: 'System',
      detail: `Database schema entity with fields: ${fieldEntries.slice(0, 6).map(([k]) => k).join(', ') || 'defined'}`,
      files: input.sourceFiles.has('prisma/schema.prisma') ? ['prisma/schema.prisma'] : ['backend_spec.md'],
      symbols: fieldEntries.slice(0, 8).map(([k, v]) => `${k}: ${v}`),
      features: [],
    });
  }

  for (const model of contract.models) {
    const srcId = entityByLowerName.get(model.name.toLowerCase());
    if (!srcId) continue;
    for (const [fieldName, fieldType] of Object.entries(model.fields || {})) {
      const cleanType = fieldType.replace(/[\[\]?]/g, '').trim().toLowerCase();
      const targetId = entityByLowerName.get(cleanType);
      if (targetId && targetId !== srcId) addEdge(srcId, targetId, 'data_access', `relates (${fieldName})`);
    }
  }

  // 4. LANE 3: Backend API Endpoints
  const apiRouteToNodeId = new Map<string, string>();
  const backendEpMeta = extractBackendEndpointLinks(
    input.specs['backend_spec.md'] || '',
    contract.models.map((m) => m.name)
  );
  for (const ep of contract.apiEndpoints.slice(0, 20)) {
    const epKey = `${ep.method} ${ep.path}`;
    const apiId = `api:${epKey.toLowerCase().replace(/[^a-z0-9\/]+/g, '-')}`;
    apiRouteToNodeId.set(ep.path.toLowerCase(), apiId);
    const meta = backendEpMeta.get(epKey.toLowerCase());
    addNode({
      id: apiId,
      label: epKey,
      subtitle: ep.authRequired ? 'Protected API' : 'Public API',
      kind: 'api',
      lane: 3,
      status: 'planned',
      agentOwner: 'System',
      detail: meta?.detail || `${ep.authRequired ? 'Authenticated' : 'Public'} API contract (${ep.source})`,
      files: meta?.fileHint ? [meta.fileHint] : [],
      symbols: [ep.method],
      features: ep.authRequired ? ['Authentication'] : [],
      endpoints: [epKey],
    });

    if (meta) {
      for (const mName of meta.models) {
        const entityId = entityByLowerName.get(mName.toLowerCase());
        if (entityId) addEdge(apiId, entityId, 'data_access', `uses ${mName}`);
      }
    }

    for (const mod of archModules) {
      const modId = moduleNameToId.get(mod.name.toLowerCase());
      if (!modId) continue;
      const ownsHintFile = meta?.fileHint && mod.ownedFiles.some((f) => normalizePathKey(f) === normalizePathKey(meta.fileHint!));
      const semanticModMatch = scoreOverlap(`${mod.name} ${mod.responsibility} ${mod.ownedFiles.join(' ')}`, ep.path) >= 1;
      if (ownsHintFile || semanticModMatch) addEdge(modId, apiId, 'implements', 'exposes API');
    }
  }

  for (const [epPath, apiId] of apiRouteToNodeId.entries()) {
    for (const [modelLower, entityId] of entityByLowerName.entries()) {
      if (scoreOverlap(epPath, modelLower) >= 1) addEdge(apiId, entityId, 'data_access', `manages ${modelLower}`);
    }
  }

  // 5. LANE 2: Designer UI Screens & Components
  const uiSpecs = extractUiItemsFromSpec(input.specs['ui_spec.md'] || '');
  const uiRouteToNodeId = new Map<string, string>();
  for (const item of uiSpecs) {
    const implementedFile = item.file && allSourcePaths.find((f) => normalizePathKey(f) === item.file!.toLowerCase());
    const id = implementedFile ? `file:${normalizePathKey(implementedFile)}` : item.id;
    addNode({
      id,
      label: item.label,
      subtitle: item.route || item.file || 'UI Component',
      kind: 'ui',
      lane: 2,
      status: implementedFile ? 'implemented' : 'planned',
      agentOwner: implementedFile ? 'Coder' : 'Designer',
      detail: item.detail,
      files: item.file ? [item.file] : [],
      symbols: [],
      features: [],
      endpoints: item.route ? [item.route] : undefined,
    });
    if (item.route) uiRouteToNodeId.set(item.route.toLowerCase(), id);

    if (item.file) {
      const ownerMod = fileOwnerModule.get(normalizePathKey(item.file));
      if (ownerMod) {
        const modId = moduleNameToId.get(ownerMod.name.toLowerCase());
        if (modId && modId !== id) addEdge(modId, id, 'implements', 'owns UI');
      }
    }
  }

  // 6. Inspect ALL Blueprint & Source Files -> create/promote UI, API, and Logic nodes
  const codeInsightsByPath = new Map<string, SourceCodeInsights>();
  for (const filePath of allKnownPaths.slice(0, 55)) {
    const normKey = normalizePathKey(filePath);
    if (normKey === 'package.json' || normKey === 'tsconfig.json' || normKey.endsWith('.md')) continue;

    const code = input.sourceFiles.get(filePath);
    const bp = blueprintByFile.get(normKey);
    const ownerMod = fileOwnerModule.get(normKey);
    const classification = classifySourceFile(filePath);

    let insights: SourceCodeInsights | null = null;
    if (code !== undefined) {
      insights = analyzeSourceFileInsights(filePath, code, allSourcePaths, tsConfigOpts);
      codeInsightsByPath.set(normKey, insights);
    }

    const derivedRoute = nextRoutePathFromFile(filePath);
    let targetNodeId = fileToNodeId.get(normKey);
    if (!targetNodeId && classification.kind === 'api' && derivedRoute) {
      targetNodeId = apiRouteToNodeId.get(derivedRoute.toLowerCase());
    }
    if (!targetNodeId && classification.kind === 'ui' && derivedRoute) {
      targetNodeId = uiRouteToNodeId.get(derivedRoute.toLowerCase());
    }

    const nodeId = targetNodeId || `file:${normKey}`;
    const baseName = filePath.split('/').pop() || filePath;
    const nodeLabel =
      classification.kind === 'api' && derivedRoute
        ? `${derivedRoute}`
        : classification.kind === 'ui' && derivedRoute
        ? `Page ${derivedRoute === '/' ? '/ (Home)' : derivedRoute}`
        : baseName;

    const node = addNode({
      id: nodeId,
      label: nodeById.get(nodeId)?.label || nodeLabel,
      subtitle: filePath,
      kind: classification.kind,
      lane: classification.lane,
      status: code !== undefined ? 'implemented' : bp ? 'specifying' : 'planned',
      agentOwner: code !== undefined ? 'Coder' : bp ? 'Blueprinter' : ownerMod?.responsibleAgent || 'Architect',
      detail:
        bp?.purpose ||
        ownerMod?.responsibility ||
        (code !== undefined ? `Implemented in ${filePath} (${insights?.lineCount || 0} lines)` : `Planned in ${filePath}`),
      files: [filePath],
      symbols: Array.from(new Set([...(insights?.exportedSymbols || []), ...(bp?.exports || [])])).slice(0, 8),
      features: ownerMod?.supportsFeatures || [],
      imports: insights?.importedFiles,
      exportDetails: insights?.exportDetails,
      packages: insights?.packages,
      lineCount: insights?.lineCount,
    });
    fileToNodeId.set(normKey, node.id);

    if (derivedRoute) {
      if (classification.kind === 'api') apiRouteToNodeId.set(derivedRoute.toLowerCase(), node.id);
      if (classification.kind === 'ui') uiRouteToNodeId.set(derivedRoute.toLowerCase(), node.id);
    }

    if (ownerMod) {
      const modId = moduleNameToId.get(ownerMod.name.toLowerCase());
      if (modId && modId !== node.id) {
        const edgeLabel =
          classification.kind === 'ui'
            ? 'owns UI'
            : classification.kind === 'api'
            ? 'owns API'
            : classification.kind === 'entity'
            ? 'owns schema'
            : 'owns logic';
        addEdge(modId, node.id, 'implements', edgeLabel);
      }
    }
  }

  // 7. Wire AST & Runtime Interaction Edges
  for (const [normKey, insights] of codeInsightsByPath.entries()) {
    const srcNodeId = fileToNodeId.get(normKey);
    if (!srcNodeId) continue;
    const srcNode = nodeById.get(srcNodeId);

    for (const imp of insights.importedFiles) {
      const targetNodeId = fileToNodeId.get(normalizePathKey(imp.path));
      if (!targetNodeId || targetNodeId === srcNodeId) continue;
      const targetNode = nodeById.get(targetNodeId);
      const importedPreview =
        imp.names.length > 0
          ? `${imp.names.slice(0, 2).join(', ')}${imp.names.length > 2 ? ` +${imp.names.length - 2}` : ''}`
          : '';
      const targetSymbols = targetNode?.symbols || [];
      const exportedPreview =
        importedPreview ||
        (targetSymbols.length > 0
          ? `${targetSymbols.slice(0, 2).join(', ')}${targetSymbols.length > 2 ? ` +${targetSymbols.length - 2}` : ''}`
          : '');
      const isHtmlToScript = /\.html?$/i.test(normKey) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(imp.path);
      const hasTwoWayExchange =
        imp.names.length > 0 || targetSymbols.length > 0 || (targetNode?.exportDetails?.length || 0) > 0 || isHtmlToScript;

      const label = hasTwoWayExchange
        ? importedPreview
          ? `imports ${importedPreview} ⇄ exports`
          : exportedPreview
          ? `imports ⇄ exports ${exportedPreview}`
          : isHtmlToScript
          ? 'loads script ⇄ DOM/exports'
          : 'imports ⇄ exports'
        : 'imports';
      const reverseLabel = hasTwoWayExchange
        ? exportedPreview
          ? `exports ${exportedPreview}`
          : isHtmlToScript
          ? 'DOM / exports'
          : 'exports'
        : undefined;
      const detail =
        imp.names.length > 0
          ? imp.names.join(', ')
          : targetSymbols.length > 0
          ? targetSymbols.join(', ')
          : srcNode?.label && targetNode?.label
          ? `${srcNode.label} ↔ ${targetNode.label}`
          : undefined;

      addEdge(srcNodeId, targetNodeId, 'imports', label, detail, {
        bidirectional: hasTwoWayExchange,
        reverseLabel,
      });
    }

    for (const call of insights.apiCalls) {
      const routeNorm = call.route.toLowerCase();
      let apiNodeId = apiRouteToNodeId.get(routeNorm);
      if (!apiNodeId) {
        for (const [k, v] of apiRouteToNodeId.entries()) {
          if (routeNorm.startsWith(k) || k.startsWith(routeNorm)) {
            apiNodeId = v;
            break;
          }
        }
      }
      if (apiNodeId) addEdge(srcNodeId, apiNodeId, 'calls_api', `${call.method || 'calls'} ${call.route}`);
    }

    for (const navRoute of insights.navTargets) {
      const navId = uiRouteToNodeId.get(navRoute.toLowerCase());
      if (navId && navId !== srcNodeId) addEdge(srcNodeId, navId, 'navigates', `links to ${navRoute}`);
    }

    for (const modelRef of insights.prismaModels) {
      const entityId = entityByLowerName.get(modelRef.toLowerCase());
      if (entityId) addEdge(srcNodeId, entityId, 'data_access', `queries ${modelRef}`);
    }
  }

  // 7b. Planned Blueprint Dependencies & Architecture HTML Mount Links
  /** Resolves a blueprint/architecture file reference by exact key or suffix match. */
  const resolveKnownFileNodeId = (rawRef: string): string | undefined => {
    const clean = normalizePathKey(rawRef);
    if (!clean) return undefined;
    const exact = fileToNodeId.get(clean);
    if (exact) return exact;
    for (const [k, v] of fileToNodeId.entries()) {
      if (k === clean || k.endsWith(`/${clean}`)) return v;
    }
    return undefined;
  };
  /** Avoids duplicating an import/dependency edge already wired from AST analysis in step 7. */
  const hasFileImportOrDepEdge = (srcId: string, tgtId: string): boolean =>
    edges.some((e) => e.source === srcId && e.target === tgtId && (e.kind === 'imports' || e.kind === 'depends_on'));

  for (const bp of blueprintSections) {
    const srcNorm = normalizePathKey(bp.file);
    const srcNodeId = fileToNodeId.get(srcNorm);
    if (!srcNodeId) continue;
    for (const dep of bp.dependencies) {
      const depNodeId = resolveKnownFileNodeId(dep);
      if (!depNodeId || depNodeId === srcNodeId || hasFileImportOrDepEdge(srcNodeId, depNodeId)) continue;
      const targetNode = nodeById.get(depNodeId);
      const targetSymbols = targetNode?.symbols || [];
      const isHtmlToScript = /\.html?$/i.test(srcNorm) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(dep);
      const hasTwoWayExchange = targetSymbols.length > 0 || (targetNode?.exportDetails?.length || 0) > 0 || isHtmlToScript;

      if (hasTwoWayExchange) {
        const preview = targetSymbols.length > 0
          ? `${targetSymbols.slice(0, 2).join(', ')}${targetSymbols.length > 2 ? ` +${targetSymbols.length - 2}` : ''}`
          : '';
        addEdge(
          srcNodeId,
          depNodeId,
          'imports',
          preview ? `imports ⇄ exports ${preview}` : isHtmlToScript ? 'loads script ⇄ DOM/exports' : 'imports ⇄ exports',
          targetSymbols.join(', ') || undefined,
          { bidirectional: true, reverseLabel: preview ? `exports ${preview}` : isHtmlToScript ? 'DOM / exports' : 'exports' }
        );
      } else {
        addEdge(srcNodeId, depNodeId, 'depends_on', 'blueprint dep');
      }
    }
  }

  const archSpecText = input.specs['architecture.md'] || '';
  if (archSpecText) {
    const refRegex =
      /\b([a-zA-Z0-9_./-]+\.(?:html?|tsx?|jsx?|mjs|cjs))\s+(?:loads?|imports?|includes?|references?|links?)\s+(?:the\s+)?[`'"]?([a-zA-Z0-9_./-]+\.(?:js|ts|jsx|tsx|mjs|cjs|css))[`'"]?/gi;
    for (const m of archSpecText.matchAll(refRegex)) {
      const srcId = resolveKnownFileNodeId(m[1]);
      const tgtId = resolveKnownFileNodeId(m[2]);
      if (!srcId || !tgtId || srcId === tgtId || hasFileImportOrDepEdge(srcId, tgtId)) continue;
      const isHtmlToScript = /\.html?$/i.test(m[1]) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(m[2]);
      const isStylesheet = /\.css$/i.test(m[2]);
      const hasExports = (nodeById.get(tgtId)?.symbols.length || 0) > 0;
      if (isHtmlToScript) {
        addEdge(srcId, tgtId, 'imports', 'loads script ⇄ DOM/exports', `${m[1]} ↔ ${m[2]}`, { bidirectional: true, reverseLabel: 'DOM / exports' });
      } else if (hasExports && !isStylesheet) {
        addEdge(srcId, tgtId, 'imports', 'imports ⇄ exports', `${m[1]} ↔ ${m[2]}`, { bidirectional: true, reverseLabel: 'exports' });
      } else {
        addEdge(srcId, tgtId, 'imports', isStylesheet ? 'loads style' : 'imports');
      }
    }
  }

  for (const item of uiSpecs) {
    const srcId = (item.route && uiRouteToNodeId.get(item.route.toLowerCase())) || item.id;
    if (!nodeById.has(srcId)) continue;
    for (const apiHint of item.apiHints) {
      const targetApi = apiRouteToNodeId.get(apiHint.toLowerCase());
      if (targetApi) addEdge(srcId, targetApi, 'calls_api', `calls ${apiHint}`);
    }
    for (const navHint of item.navHints) {
      const targetUi =
        uiRouteToNodeId.get(navHint.toLowerCase()) ||
        nodes.find((n) => n.kind === 'ui' && n.label.toLowerCase() === navHint.toLowerCase())?.id;
      if (targetUi && targetUi !== srcId) addEdge(srcId, targetUi, 'navigates', 'navigates to');
    }
  }

  // 8. Connect Features -> Architect Modules / Backend APIs / UI Screens
  for (const fId of featureNodeIds) {
    const fNode = nodeById.get(fId);
    if (!fNode) continue;
    const fText = `${fNode.label} ${fNode.detail}`;
    let linkedModuleOrApi = false;

    for (const target of nodes) {
      if (target.id === fId || target.kind === 'feature') continue;
      const explicitFeatureMatch = target.features.some(
        (sf) => scoreOverlap(sf, fText) >= 1 || fNode.label.toLowerCase().includes(sf.toLowerCase())
      );
      const tText = `${target.label} ${target.detail} ${target.files.join(' ')}`;
      const semanticScore = scoreOverlap(fText, tText);
      const shouldLink =
        ((target.kind === 'module' || target.kind === 'api') && (explicitFeatureMatch || semanticScore >= 1)) ||
        ((target.kind === 'ui' || target.kind === 'logic') && (explicitFeatureMatch || semanticScore >= 2 || (target.kind === 'ui' && semanticScore >= 1)));

      if (shouldLink) {
        const linkLabel =
          target.kind === 'module' ? 'architected in' : target.kind === 'api' ? 'served by' : 'drives UI';
        addEdge(fId, target.id, 'implements', linkLabel);
        if (target.kind === 'module' || target.kind === 'api') linkedModuleOrApi = true;
      }
    }

    if (!linkedModuleOrApi && archModules.length > 0) {
      const firstModId = moduleNameToId.get(archModules[0].name.toLowerCase());
      if (firstModId) addEdge(fId, firstModId, 'implements', 'architected in');
    }
  }

  // 9. Attach SSD Verification Findings + Statuses
  for (const finding of input.findings || []) {
    if (finding.stale) continue;
    for (const n of nodes) {
      const touchesSource =
        finding.sourceId &&
        n.files.some((nf) => normalizePathKey(nf) === normalizePathKey(finding.sourceId!));
      const mentions = scoreOverlap(`${finding.title} ${finding.content}`, `${n.label} ${n.files.join(' ')}`) >= 2;
      if (touchesSource || mentions) {
        n.findings = Array.from(new Set([...(n.findings || []), `${finding.stageName}: ${finding.title}`])).slice(0, 5);
        if (/\b(?:fail|vulnerable|critical|error|missing)\b/i.test(finding.content)) n.status = 'issue';
      }
    }
  }

  if (input.verificationSuccess === true) {
    for (const n of nodes) if (n.status === 'implemented') n.status = 'verified';
  } else if (input.verificationFailures?.length) {
    const failureText = input.verificationFailures.join('\n').toLowerCase();
    for (const n of nodes) {
      if (n.files.some((f) => failureText.includes(normalizePathKey(f)))) {
        n.status = 'issue';
        const match = input.verificationFailures.find((msg) =>
          n.files.some((f) => msg.toLowerCase().includes(normalizePathKey(f)))
        );
        if (match) n.findings = Array.from(new Set([...(n.findings || []), `Tester: ${match.slice(0, 140)}`]));
      }
    }
  }

  const finalEdges = consolidateReciprocalEdges(edges);
  return {
    conversationId: input.conversationId,
    projectTitle: input.projectTitle,
    currentStage: input.currentStage,
    pipelineStatus: input.pipelineStatus,
    nodes,
    edges: finalEdges,
    stats: {
      totalNodes: nodes.length,
      totalEdges: finalEdges.length,
      implementedFiles: nodes.filter((n) => n.status === 'implemented' || n.status === 'verified').length,
      plannedFiles: nodes.filter((n) => n.status === 'planned' || n.status === 'specifying').length,
      featuresCount: nodes.filter((n) => n.kind === 'feature').length,
      apisCount: nodes.filter((n) => n.kind === 'api').length,
      entitiesCount: nodes.filter((n) => n.kind === 'entity').length,
    },
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Loads live database/VFS/SSD state for a conversation and compiles its Logic Flow graph.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Compiled `LogicFlowGraph`, or `null` if the conversation does not exist.
 */
export async function buildLogicFlowGraph(conversationId: string): Promise<LogicFlowGraph | null> {
  const snapshot = await loadLogicFlowSnapshotInput(conversationId);
  return snapshot ? buildLogicFlowFromSnapshot(snapshot) : null;
}
