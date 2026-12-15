import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { prisma } from '../../db';
import { parseArchitectureModulesSection, ParsedArchitectureModule } from './architecture-parser';
import { parseBlueprintFiles, BlueprintFileSection } from './blueprint-graph';
import { resolveModule, parseTsConfigOptions } from './module-resolver';
import { analyzeSourceExports } from './source-analysis';
import { extractProjectContract, getPackageRoot } from './spec-contract';
import { createContentHash } from './contracts/fingerprints';
import { getSsdCacheEntry, putSsdCacheEntry } from './cache/ssd-cache-manager';
import { assertValidConversationId, listVirtualFiles, readVirtualFilesBatch } from './vfs';
import { isControlPlaneArtifact, normalizeProjectPath } from './workspace-policy';
import { listMemoryRecords, readMemoryRecord } from './memory-storage';
import type {
  LogicEdgeKind,
  LogicExportDetail,
  LogicFlowEdge,
  LogicFlowGraph,
  LogicFlowNode,
  LogicImportDetail,
  LogicNodeKind,
  LogicNodeStatus,
} from './logic-flow-types';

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
  decisions?: Array<{
    title: string;
    decision: string;
    status: string;
    associatedFiles: string[];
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

interface FeatureExtract {
  name: string;
  detail: string;
  agentOwner: string;
  nextHint?: string;
}

interface ParsedUiItem {
  id: string;
  label: string;
  route?: string;
  file?: string;
  detail: string;
  apiHints: string[];
  navHints: string[];
}

function normalizePathKey(p: string): string {
  return normalizeProjectPath(p || '').toLowerCase();
}

function normalizeTokenStem(tok: string): string {
  if (tok === 'authentication' || tok === 'authenticated' || tok === 'authorize' || tok === 'authorization') {
    return 'auth';
  }
  if (tok === 'stripe' || tok === 'checkout' || tok === 'payments') return 'payment';
  if (tok === 'browses' || tok === 'browsing') return 'browse';
  if (tok === 'manages' || tok === 'managing' || tok === 'management') return 'manage';
  if (tok.length > 4 && tok.endsWith('s') && !tok.endsWith('ss')) return tok.slice(0, -1);
  return tok;
}

function tokenize(text: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'page', 'route', 'file', 'module',
    'service', 'component', 'handler', 'api', 'app', 'src', 'lib', 'data', 'user', 'users',
    'system', 'customer', 'administrator', 'backend', 'frontend', 'screen', 'core',
  ]);
  return Array.from(
    new Set(
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .map(normalizeTokenStem)
        .filter((t) => t.length >= 3 && !stop.has(t))
    )
  );
}

function scoreOverlap(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  const tbSet = new Set(tb);
  let hits = 0;
  for (const tok of ta) {
    if (tbSet.has(tok) || tb.some((other) => (tok.length >= 4 && other.startsWith(tok)) || (other.length >= 4 && tok.startsWith(other)))) {
      hits++;
    }
  }
  return hits;
}

function extractStageTextContent(rawJson: string): string {
  if (!rawJson) return '';
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof parsed?.content === 'string') return parsed.content;
    if (parsed?.outflow && typeof (parsed.outflow as Record<string, unknown>).content === 'string') {
      return String((parsed.outflow as Record<string, unknown>).content);
    }
    return rawJson;
  } catch {
    return rawJson;
  }
}

function extractFeaturesFromSpecs(
  specs: Record<string, string>,
  requirements: LogicFlowSnapshotInput['requirements'],
  prompt?: string
): FeatureExtract[] {
  const features: FeatureExtract[] = [];
  const seenNames = new Set<string>();
  const addFeature = (f: FeatureExtract) => {
    const clean = f.name.replace(/[*`#]/g, '').trim();
    if (!clean || clean.length < 3 || seenNames.has(clean.toLowerCase())) return;
    seenNames.add(clean.toLowerCase());
    features.push({ ...f, name: clean });
  };

  // 1. Authoritative RequirementTraceItems (if populated)
  if (Array.isArray(requirements)) {
    for (const r of requirements.slice(0, 12)) {
      const label = (r.interpretation || r.originalRequirement || r.reqCode).slice(0, 72);
      addFeature({
        name: `${r.reqCode}: ${label}`,
        detail: r.originalRequirement || r.interpretation,
        agentOwner: r.responsibleAgent || 'Planner',
      });
    }
  }

  // 2. Planner markdown features
  const reqText = specs['requirements.md'] || '';
  if (reqText) {
    for (const m of reqText.matchAll(
      /(?:^|\n)(?:#{2,4}\s+|[-*]\s+\*\*|\d+\.\s+\*\*)(?:Feature\s*\d*\s*:\s*)?([^*\r\n:]{3,65})\*\*?:?\s*([^\r\n]*)/gi
    )) {
      const title = m[1].trim();
      const rest = (m[2] || '').trim();
      if (/^(?:overview|tech\s*stack|requirements|constraints|assumptions|non-functional|scope|glossary)$/i.test(title)) {
        continue;
      }
      addFeature({
        name: title,
        detail: rest || `Requirement specified by Planner (${title})`,
        agentOwner: 'Planner',
      });
    }
  }

  // 3. Queen plan.md workflows / operational scope capabilities
  const planText = specs['plan.md'] || '';
  if (planText && features.length < 6) {
    const workflowBlock = planText.split(/###\s*(?:Core\s*Workflows|Workflows)/i)[1]?.split(/\n###/)[0] || '';
    const items = workflowBlock.split(/\n(?=\d+\.\s+\*\*)/);
    for (const item of items) {
      const m = item.match(/^\s*\d+\.\s+\*\*([^*\r\n:]+)\*\*:?\s*([^\r\n]*)/);
      if (!m) continue;
      const title = m[1].trim().slice(0, 72);
      const outcome = item.match(/-\s*\*\*Expected Outcome\*\*:\s*([^\r\n]+)/i)?.[1]?.trim();
      const trigger = item.match(/-\s*\*\*Trigger\*\*:\s*([^\r\n]+)/i)?.[1]?.trim();
      addFeature({
        name: title,
        detail: outcome || trigger || m[2]?.trim() || `Core workflow: ${title}`,
        agentOwner: 'Queen',
      });
    }

    const scopeSection = planText.split(/###\s*(?:MVP\s*Scope|Operational\s*Scope|Core\s*Features|Deliverables)/i)[1]?.split(/\n###/)[0] || '';
    for (const line of scopeSection.split('\n')) {
      const m = line.trim().match(/^[-*\d.]+\s+\*\*([^*\n:]+)\*\*:?\s*(.+)$/);
      if (m) {
        const rawTitle = m[1].trim().slice(0, 72);
        const detail = m[2].trim();
        if (/^(?:required\s*capabilities|trigger|actor|steps|expected\s*outcome|failure.*)$/i.test(rawTitle)) continue;
        addFeature({
          name: rawTitle,
          detail,
          agentOwner: 'Queen',
        });
      }
    }
  }

  // 4. Prompt fallback before Queen/Planner finishes
  if (features.length === 0 && prompt?.trim()) {
    addFeature({
      name: 'Core Application Objective',
      detail: prompt.trim().slice(0, 200),
      agentOwner: 'Queen',
    });
  }

  return features.slice(0, 12);
}

function classifySourceFile(filePath: string): { kind: LogicNodeKind; lane: number } {
  const norm = normalizePathKey(filePath);
  if (norm === 'prisma/schema.prisma' || norm.endsWith('.prisma')) {
    return { kind: 'entity', lane: 5 };
  }
  if (
    norm.includes('/api/') ||
    norm.endsWith('/route.ts') ||
    norm.endsWith('/route.js') ||
    /(?:^|\/)(?:routes|controllers|server|api)\/[^/]+\.(?:ts|js)$/.test(norm) ||
    norm === 'server.js' ||
    norm === 'server.ts'
  ) {
    return { kind: 'api', lane: 3 };
  }
  if (
    norm.endsWith('.html') ||
    norm.endsWith('.css') ||
    norm.endsWith('.scss') ||
    norm.endsWith('.tsx') ||
    norm.endsWith('.jsx') ||
    norm.includes('/components/') ||
    norm.includes('/pages/') ||
    norm.includes('/views/')
  ) {
    return { kind: 'ui', lane: 2 };
  }
  return { kind: 'logic', lane: 4 };
}

function extractBackendEndpointLinks(
  backendSpec: string,
  modelNames: string[]
): Map<string, { models: string[]; fileHint?: string; detail?: string }> {
  const map = new Map<string, { models: string[]; fileHint?: string; detail?: string }>();
  if (!backendSpec.trim()) return map;
  const endpointRegex = /(GET|POST|PUT|DELETE|PATCH)\s+([\/\w\-:\.\{\}\[\]]+)/gi;
  const matches = Array.from(backendSpec.matchAll(endpointRegex));
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = m.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? backendSpec.length) : Math.min(backendSpec.length, start + 800);
    const block = backendSpec.slice(start, end);
    const epKey = `${m[1].toUpperCase()} ${m[2].trim()}`.toLowerCase();
    const touchedModels = modelNames.filter((modelName) => new RegExp(`\\b${modelName}\\b`, 'i').test(block));
    const fileMatch = block.match(/(?:File|Handler|Path)\s*:\s*`?([a-zA-Z0-9_.\-\/]+\.(?:ts|js))`?/i);
    const descMatch = block.match(/(?:Purpose|Description|Summary)\s*:\s*([^\r\n]+)/i);
    map.set(epKey, {
      models: touchedModels,
      fileHint: fileMatch?.[1] ? normalizeProjectPath(fileMatch[1]) : undefined,
      detail: descMatch?.[1]?.trim(),
    });
  }
  return map;
}

function extractUiItemsFromSpec(uiSpec: string): ParsedUiItem[] {
  if (!uiSpec.trim()) return [];
  const items: ParsedUiItem[] = [];
  const blocks = uiSpec.split(/\n(?=###?\s+|\*\*[^*\n]{3,60}\*\*)/);

  for (const blk of blocks) {
    const header = blk.match(/^(?:#{2,4}\s+|\*\*)([^*\r\n#]{3,65})(?:\*\*)?/);
    if (!header) continue;
    const rawLabel = header[1].replace(/^(?:Page|Screen|Component|View)\s*:\s*/i, '').trim();
    if (/^(?:color\s*palette|typography|design\s*tokens|overview|accessibility|layout)$/i.test(rawLabel)) {
      continue;
    }

    const fileMatch = blk.match(/(?:File|Path)\s*:\s*`?([a-zA-Z0-9_.\-\/]+\.(?:tsx?|jsx?|html))`?/i);
    const routeMatch = blk.match(/(?:Route|URL|Path)\s*:\s*`?(\/[a-zA-Z0-9_\-\/\[\]]*)`?/i);
    const apiHints = Array.from(
      new Set(
        Array.from(blk.matchAll(/(?:GET|POST|PUT|DELETE|PATCH)?\s*(\/api\/[a-zA-Z0-9_\-\/:{}]+)/gi)).map((m) => m[1])
      )
    );
    const navHints = Array.from(
      new Set(
        Array.from(blk.matchAll(/(?:navigates?\s+to|redirects?\s+to|links?\s+to|->)\s*`?(\/[a-zA-Z0-9_\-\/]*|[A-Z][A-Za-z0-9]+(?:Page|Screen|View))`?/gi)).map(
          (m) => m[1]
        )
      )
    );

    const firstDesc = blk
      .split('\n')
      .slice(1)
      .find((l) => l.trim().length > 8 && !l.trim().startsWith('#'))
      ?.replace(/^[-*]\s*/, '')
      .trim() || `${rawLabel} UI screen / component`;

    items.push({
      id: `ui-spec:${rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      label: rawLabel,
      route: routeMatch?.[1],
      file: fileMatch?.[1] ? normalizeProjectPath(fileMatch[1]) : undefined,
      detail: firstDesc.slice(0, 160),
      apiHints,
      navHints,
    });
  }

  return items.slice(0, 16);
}

interface SourceCodeInsights {
  importedFiles: LogicImportDetail[];
  packages: string[];
  apiCalls: Array<{ method?: string; route: string }>;
  navTargets: string[];
  prismaModels: string[];
  exportedSymbols: string[];
  exportDetails: LogicExportDetail[];
  lineCount: number;
}

function extractImportedNames(clause: ts.ImportClause | undefined): string[] {
  if (!clause) return [];
  const names: string[] = [];
  if (clause.name) names.push(clause.name.text);
  if (clause.namedBindings) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      names.push(`* as ${clause.namedBindings.name.text}`);
    } else if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        names.push(el.name.text);
      }
    }
  }
  return names;
}

interface RawAstFileFacts {
  rawImportSpecs: Array<{ specifier: string; names: string[] }>;
  rawHtmlRefs: string[];
  packages: string[];
  apiCalls: Array<{ method?: string; route: string }>;
  navTargets: string[];
  prismaModels: string[];
  exportedSymbols: string[];
  exportDetails: LogicExportDetail[];
  lineCount: number;
}

function extractRawAstFacts(filePath: string, content: string): RawAstFileFacts {
  const astKey = createContentHash(`${filePath}\0${content}`);
  const cached = getSsdCacheEntry<RawAstFileFacts>({
    bucket: 'ast-summaries',
    key: astKey,
  });
  if (cached) return cached;

  const rawImportSpecs: Array<{ specifier: string; names: string[] }> = [];
  const rawHtmlRefs: string[] = [];
  const packageSet = new Set<string>();
  const apiCalls: Array<{ method?: string; route: string }> = [];
  const navTargets: string[] = [];
  const prismaModels: string[] = [];
  const lineCount = content.split('\n').length;

  const isJsTs = /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(filePath);
  const rawExports = isJsTs ? analyzeSourceExports(filePath, content).exports : [];
  const exportDetails: LogicExportDetail[] = rawExports.map((e) => ({
    name: e.isDefault && e.localName ? e.localName : e.exportedName,
    kind: e.kind,
    signature: e.signature,
  }));
  const exportedSymbols = Array.from(new Set(exportDetails.map((e) => e.name)));

  if (isJsTs) {
    try {
      const scriptKind = filePath.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : filePath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : filePath.endsWith('.ts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const specText = node.moduleSpecifier.text;
          rawImportSpecs.push({ specifier: specText, names: extractImportedNames(node.importClause) });
          if (!specText.startsWith('.') && !specText.startsWith('@/') && !specText.startsWith('~/')) {
            const pkg = getPackageRoot(specText);
            if (pkg && !['react', 'react-dom', 'next'].includes(pkg)) packageSet.add(pkg);
          }
        } else if (
          ts.isCallExpression(node) &&
          node.expression.getText(sf) === 'require' &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const specText = node.arguments[0].text;
          rawImportSpecs.push({ specifier: specText, names: [] });
          if (!specText.startsWith('.')) {
            const pkg = getPackageRoot(specText);
            if (pkg && !['react', 'react-dom', 'next'].includes(pkg)) packageSet.add(pkg);
          }
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    } catch {
      // Partial syntax mid-stream safely handled by regex below
    }
  } else if (filePath.endsWith('.html')) {
    for (const m of content.matchAll(/(?:src|href)=["']([^"']+\.(?:js|ts|css))["']/gi)) {
      rawHtmlRefs.push(m[1]);
    }
  }

  for (const m of content.matchAll(
    /fetch\s*\(\s*[`'"'](\/api\/[a-zA-Z0-9_\-\/${}.]+)[`'"'](?:\s*,\s*\{[\s\S]{0,160}?method\s*:\s*['"]([A-Za-z]+)['"])?/g
  )) {
    const cleanRoute = m[1].replace(/\$\{[^}]+\}/g, '[id]').split('?')[0];
    const method = m[2]?.toUpperCase();
    if (!apiCalls.some((c) => c.route === cleanRoute && c.method === method)) {
      apiCalls.push({ method, route: cleanRoute });
    }
  }
  for (const m of content.matchAll(/axios\.(get|post|put|patch|delete)\s*\(\s*[`'"'](\/api\/[a-zA-Z0-9_\-\/${}.]+)[`'"']/gi)) {
    const cleanRoute = m[2].replace(/\$\{[^}]+\}/g, '[id]').split('?')[0];
    apiCalls.push({ method: m[1].toUpperCase(), route: cleanRoute });
  }
  for (const m of content.matchAll(/(?:href|to)\s*=\s*["'](\/[a-zA-Z0-9_\-\/]*)["']/g)) {
    if (!m[1].startsWith('/api/') && !navTargets.includes(m[1])) navTargets.push(m[1]);
  }
  for (const m of content.matchAll(/(?:router\.(?:push|replace)|navigate|redirect)\s*\(\s*["'](\/[a-zA-Z0-9_\-\/]*)["']/g)) {
    if (!m[1].startsWith('/api/') && !navTargets.includes(m[1])) navTargets.push(m[1]);
  }
  for (const m of content.matchAll(/\bprisma\.([a-zA-Z_][a-zA-Z0-9_]*)\./g)) {
    const modelName = m[1];
    if (!modelName.startsWith('$') && !prismaModels.includes(modelName)) {
      prismaModels.push(modelName);
    }
  }

  const facts: RawAstFileFacts = {
    rawImportSpecs,
    rawHtmlRefs,
    packages: Array.from(packageSet).slice(0, 6),
    apiCalls,
    navTargets,
    prismaModels,
    exportedSymbols,
    exportDetails,
    lineCount,
  };
  try {
    putSsdCacheEntry({
      bucket: 'ast-summaries',
      key: astKey,
      value: facts,
      ttlMs: 86_400_000,
    });
  } catch {}
  return facts;
}

function analyzeSourceFileInsights(
  filePath: string,
  content: string,
  allFiles: string[],
  tsConfigOpts: { baseUrl?: string; paths?: Record<string, string[]> }
): SourceCodeInsights {
  const facts = extractRawAstFacts(filePath, content);
  const importMap = new Map<string, Set<string>>();
  const recordImport = (target: string, names: string[]) => {
    if (!importMap.has(target)) importMap.set(target, new Set());
    const set = importMap.get(target)!;
    for (const n of names) {
      if (n) set.add(n);
    }
  };

  for (const spec of facts.rawImportSpecs) {
    const resolved = resolveModule(filePath, spec.specifier, { files: allFiles, ...tsConfigOpts });
    if (resolved) recordImport(resolved, spec.names);
  }
  for (const href of facts.rawHtmlRefs) {
    const resolved = resolveModule(filePath, href, { files: allFiles, ...tsConfigOpts });
    if (resolved) recordImport(resolved, []);
  }

  const importedFiles: LogicImportDetail[] = Array.from(importMap.entries()).map(([p, namesSet]) => ({
    path: p,
    names: Array.from(namesSet).slice(0, 6),
  }));

  return {
    importedFiles,
    packages: facts.packages,
    apiCalls: facts.apiCalls,
    navTargets: facts.navTargets,
    prismaModels: facts.prismaModels,
    exportedSymbols: facts.exportedSymbols,
    exportDetails: facts.exportDetails,
    lineCount: facts.lineCount,
  };
}

function nextRoutePathFromFile(filePath: string): string | null {
  const norm = normalizeProjectPath(filePath);
  const appApi = norm.match(/^(?:src\/)?app\/(api\/.+)\/route\.(?:ts|js)$/);
  if (appApi) return `/${appApi[1]}`;
  const pagesApi = norm.match(/^(?:src\/)?pages\/(api\/.+)\.(?:ts|js)$/);
  if (pagesApi) return `/${pagesApi[1].replace(/\/index$/, '')}`;
  const appPage = norm.match(/^(?:src\/)?app\/(.*?)\/?page\.(?:tsx|jsx|ts|js)$/);
  if (appPage) return `/${appPage[1] || ''}`.replace(/\/+/g, '/');
  const pagesPage = norm.match(/^(?:src\/)?pages\/(.+?)\.(?:tsx|jsx)$/);
  if (pagesPage && !pagesPage[1].startsWith('api/')) {
    const sub = pagesPage[1] === 'index' ? '' : pagesPage[1].replace(/\/index$/, '');
    return `/${sub}`;
  }
  return null;
}

/**
 * Pure snapshot-to-LogicFlowGraph compiler used both by the backend API and deterministic unit tests.
 */
export function buildLogicFlowFromSnapshot(input: LogicFlowSnapshotInput): LogicFlowGraph {
  const nodes: LogicFlowNode[] = [];
  const edges: LogicFlowEdge[] = [];
  const nodeById = new Map<string, LogicFlowNode>();
  const edgeKeys = new Set<string>();
  const fileToNodeId = new Map<string, string>();
  const completedStages = new Set(input.stageAgentsCompleted || []);

  const addNode = (node: LogicFlowNode): LogicFlowNode => {
    const existing = nodeById.get(node.id);
    if (existing) {
      existing.files = Array.from(new Set([...existing.files, ...node.files]));
      if (existing.kind !== 'module') {
        for (const f of node.files) {
          fileToNodeId.set(normalizePathKey(f), existing.id);
        }
      }
      existing.symbols = Array.from(new Set([...existing.symbols, ...node.symbols]));
      existing.features = Array.from(new Set([...existing.features, ...node.features]));
      if (node.imports && node.imports.length > 0) {
        existing.imports = [...(existing.imports || []), ...node.imports];
      }
      if (node.exportDetails && node.exportDetails.length > 0) {
        existing.exportDetails = [...(existing.exportDetails || []), ...node.exportDetails];
      }
      if (node.packages && node.packages.length > 0) {
        existing.packages = Array.from(new Set([...(existing.packages || []), ...node.packages]));
      }
      if (node.endpoints) existing.endpoints = Array.from(new Set([...(existing.endpoints || []), ...node.endpoints]));
      if (node.lineCount) existing.lineCount = node.lineCount;
      if (node.status === 'implemented' || node.status === 'verified') existing.status = node.status;
      return existing;
    }
    nodeById.set(node.id, node);
    nodes.push(node);
    if (node.kind !== 'module') {
      for (const f of node.files) {
        fileToNodeId.set(normalizePathKey(f), node.id);
      }
    }
    return node;
  };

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

  const tsConfigRaw = input.sourceFiles.get('tsconfig.json') || '';
  const tsConfigOpts = parseTsConfigOptions(tsConfigRaw);

  // 1. LANES 0: Features (Planner / Queen / Requirements)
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

  // Chain obvious workflow sequences among features (e.g. Registration -> Login -> Dashboard -> Checkout)
  const workflowOrder = [
    'register',
    'signup',
    'auth',
    'login',
    'session',
    'profile',
    'browse',
    'catalog',
    'search',
    'cart',
    'purchase',
    'checkout',
    'payment',
    'board',
    'task',
    'dashboard',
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
    const a = orderedFeatureNodes[i];
    const b = orderedFeatureNodes[i + 1];
    addEdge(a.id, b.id, 'navigates', 'flows to');
  }

  // 2. LANE 1 (Architecture Structure & Modules): Architectural Modules from architecture.md
  const moduleNameToId = new Map<string, string>();
  const fileOwnerModule = new Map<string, ParsedArchitectureModule>();
  for (const mod of archModules) {
    const modId = `module:${mod.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    moduleNameToId.set(mod.name.toLowerCase(), modId);
    for (const f of mod.ownedFiles) {
      fileOwnerModule.set(normalizePathKey(f), mod);
    }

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

  // Architectural module Depends On edges
  for (const mod of archModules) {
    const srcId = moduleNameToId.get(mod.name.toLowerCase());
    if (!srcId) continue;
    for (const dep of mod.dependsOn || []) {
      const targetId = moduleNameToId.get(dep.trim().toLowerCase());
      if (targetId && targetId !== srcId) {
        addEdge(srcId, targetId, 'depends_on', 'depends on');
      }
    }
  }

  // 3. LANE 5: Database Models / Entities (System + schema.prisma)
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

  // Entity-to-entity foreign key / relation links
  for (const model of contract.models) {
    const srcId = entityByLowerName.get(model.name.toLowerCase());
    if (!srcId) continue;
    for (const [fieldName, fieldType] of Object.entries(model.fields || {})) {
      const cleanType = fieldType.replace(/[\[\]?]/g, '').trim().toLowerCase();
      const targetId = entityByLowerName.get(cleanType);
      if (targetId && targetId !== srcId) {
        addEdge(srcId, targetId, 'data_access', `relates (${fieldName})`);
      }
    }
  }

  // 4. LANE 3: Backend API Endpoints from System spec (linked back to Architect Modules and forward to DB Entities!)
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

    // Backend API -> Database Model links straight from backend_spec.md
    if (meta) {
      for (const mName of meta.models) {
        const entityId = entityByLowerName.get(mName.toLowerCase());
        if (entityId) {
          addEdge(apiId, entityId, 'data_access', `uses ${mName}`);
        }
      }
    }

    // Architect Module -> Backend API link via route / module overlap
    for (const mod of archModules) {
      const modId = moduleNameToId.get(mod.name.toLowerCase());
      if (!modId) continue;
      const ownsHintFile = meta?.fileHint && mod.ownedFiles.some((f) => normalizePathKey(f) === normalizePathKey(meta.fileHint!));
      const semanticModMatch = scoreOverlap(`${mod.name} ${mod.responsibility} ${mod.ownedFiles.join(' ')}`, ep.path) >= 1;
      if (ownsHintFile || semanticModMatch) {
        addEdge(modId, apiId, 'implements', 'exposes API');
      }
    }
  }

  // Link Backend API -> Database Entities even if System omitted model mentions inside endpoint blocks (semantic match e.g. /api/users -> User, /api/orders -> Order)
  for (const [epPath, apiId] of apiRouteToNodeId.entries()) {
    for (const [modelLower, entityId] of entityByLowerName.entries()) {
      if (scoreOverlap(epPath, modelLower) >= 1) {
        addEdge(apiId, entityId, 'data_access', `manages ${modelLower}`);
      }
    }
  }

  // 5. LANE 2: Designer UI Screens & Components (before matching against implemented files)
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

    // Connect owning Architect module -> UI screen if owned file matches
    if (item.file) {
      const ownerMod = fileOwnerModule.get(normalizePathKey(item.file));
      if (ownerMod) {
        const modId = moduleNameToId.get(ownerMod.name.toLowerCase());
        if (modId && modId !== id) addEdge(modId, id, 'implements', 'owns UI');
      }
    }
  }

  // 6. Inspect ALL Blueprint & Source Files -> create/promote UI, API, and Logic nodes + AST code links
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

    // Try matching implemented Next API handler to an existing planned System API node
    if (!targetNodeId && classification.kind === 'api' && derivedRoute) {
      const existingApiId = apiRouteToNodeId.get(derivedRoute.toLowerCase());
      if (existingApiId) {
        targetNodeId = existingApiId;
      }
    }
    // Try matching UI file to existing Designer UI node
    if (!targetNodeId && classification.kind === 'ui' && derivedRoute) {
      const existingUiId = uiRouteToNodeId.get(derivedRoute.toLowerCase());
      if (existingUiId) {
        targetNodeId = existingUiId;
      }
    }

    const nodeId = targetNodeId || `file:${normKey}`;
    const baseName = filePath.split('/').pop() || filePath;
    const nodeLabel =
      classification.kind === 'api' && derivedRoute
        ? `${derivedRoute}`
        : classification.kind === 'ui' && derivedRoute
        ? `Page ${derivedRoute === '/' ? '/ (Home)' : derivedRoute}`
        : baseName;

    const symbols = Array.from(
      new Set([...(insights?.exportedSymbols || []), ...(bp?.exports || [])])
    ).slice(0, 8);

    const status: LogicNodeStatus =
      code !== undefined ? 'implemented' : bp ? 'specifying' : 'planned';

    const node = addNode({
      id: nodeId,
      label: nodeById.get(nodeId)?.label || nodeLabel,
      subtitle: filePath,
      kind: classification.kind,
      lane: classification.lane,
      status,
      agentOwner: code !== undefined ? 'Coder' : bp ? 'Blueprinter' : ownerMod?.responsibleAgent || 'Architect',
      detail:
        bp?.purpose ||
        ownerMod?.responsibility ||
        (code !== undefined ? `Implemented in ${filePath} (${insights?.lineCount || 0} lines)` : `Planned in ${filePath}`),
      files: [filePath],
      symbols,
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

    // Link owning Architect module -> implemented/specified file node (unless identical)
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

  // 7. Wire REAL AST & runtime interaction edges from implemented code
  for (const [normKey, insights] of codeInsightsByPath.entries()) {
    const srcNodeId = fileToNodeId.get(normKey);
    if (!srcNodeId) continue;

    const srcNode = nodeById.get(srcNodeId);

    // File <-> imported file (two-way arrows for imports ⇄ exports exchange)
    for (const imp of insights.importedFiles) {
      const targetNodeId = fileToNodeId.get(normalizePathKey(imp.path));
      if (targetNodeId && targetNodeId !== srcNodeId) {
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
        const isHtmlToScript =
          /\.html?$/i.test(normKey) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(imp.path);
        const hasTwoWayExchange =
          imp.names.length > 0 ||
          targetSymbols.length > 0 ||
          (targetNode?.exportDetails?.length || 0) > 0 ||
          isHtmlToScript;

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
    }

    // UI/Client -> API Route
    for (const call of insights.apiCalls) {
      const routeNorm = call.route.toLowerCase();
      let apiNodeId = apiRouteToNodeId.get(routeNorm);
      if (!apiNodeId) {
        // Fuzzy suffix match e.g. /api/auth/login matching POST /api/auth/login
        for (const [epRoute, epId] of apiRouteToNodeId.entries()) {
          if (epRoute === routeNorm || routeNorm.startsWith(epRoute) || epRoute.startsWith(routeNorm)) {
            apiNodeId = epId;
            break;
          }
        }
      }
      if (apiNodeId) {
        addEdge(srcNodeId, apiNodeId, 'calls_api', `${call.method || 'calls'} ${call.route}`);
      }
    }

    // UI Page -> UI Page navigation
    for (const navRoute of insights.navTargets) {
      const navId = uiRouteToNodeId.get(navRoute.toLowerCase());
      if (navId && navId !== srcNodeId) {
        addEdge(srcNodeId, navId, 'navigates', `links to ${navRoute}`);
      }
    }

    // API/Service -> Prisma Database Model
    for (const modelRef of insights.prismaModels) {
      const entityId = entityByLowerName.get(modelRef.toLowerCase());
      if (entityId) {
        addEdge(srcNodeId, entityId, 'data_access', `queries ${modelRef}`);
      }
    }
  }

  // 7b. Link Blueprint declared dependencies & Architecture planned entry-point links prior to Coder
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
  const hasFileImportOrDepEdge = (srcId: string, tgtId: string): boolean =>
    edges.some(
      (e) =>
        e.source === srcId &&
        e.target === tgtId &&
        (e.kind === 'imports' || e.kind === 'depends_on')
    );

  for (const bp of blueprintSections) {
    const srcNorm = normalizePathKey(bp.file);
    const srcNodeId = fileToNodeId.get(srcNorm);
    if (!srcNodeId) continue;

    for (const dep of bp.dependencies) {
      const depNodeId = resolveKnownFileNodeId(dep);
      if (!depNodeId || depNodeId === srcNodeId || hasFileImportOrDepEdge(srcNodeId, depNodeId)) continue;

      const targetNode = nodeById.get(depNodeId);
      const targetSymbols = targetNode?.symbols || [];
      const isHtmlToScript =
        /\.html?$/i.test(srcNorm) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(dep);
      const hasTwoWayExchange =
        targetSymbols.length > 0 ||
        (targetNode?.exportDetails?.length || 0) > 0 ||
        isHtmlToScript;

      if (hasTwoWayExchange) {
        const preview =
          targetSymbols.length > 0
            ? `${targetSymbols.slice(0, 2).join(', ')}${targetSymbols.length > 2 ? ` +${targetSymbols.length - 2}` : ''}`
            : '';
        const label = preview
          ? `imports ⇄ exports ${preview}`
          : isHtmlToScript
          ? 'loads script ⇄ DOM/exports'
          : 'imports ⇄ exports';
        const reverseLabel = preview
          ? `exports ${preview}`
          : isHtmlToScript
          ? 'DOM / exports'
          : 'exports';
        addEdge(srcNodeId, depNodeId, 'imports', label, targetSymbols.join(', ') || undefined, {
          bidirectional: true,
          reverseLabel,
        });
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
      const srcRef = m[1];
      const tgtRef = m[2];
      const srcId = resolveKnownFileNodeId(srcRef);
      const tgtId = resolveKnownFileNodeId(tgtRef);
      if (!srcId || !tgtId || srcId === tgtId || hasFileImportOrDepEdge(srcId, tgtId)) continue;

      const targetNode = nodeById.get(tgtId);
      const isHtmlToScript =
        /\.html?$/i.test(srcRef) && /\.(?:js|ts|jsx|tsx|mjs|cjs)$/i.test(tgtRef);
      const isStylesheet = /\.css$/i.test(tgtRef);
      const hasExports = (targetNode?.symbols.length || 0) > 0;

      if (isHtmlToScript) {
        addEdge(srcId, tgtId, 'imports', 'loads script ⇄ DOM/exports', `${srcRef} ↔ ${tgtRef}`, {
          bidirectional: true,
          reverseLabel: 'DOM / exports',
        });
      } else if (hasExports && !isStylesheet) {
        addEdge(srcId, tgtId, 'imports', 'imports ⇄ exports', `${srcRef} ↔ ${tgtRef}`, {
          bidirectional: true,
          reverseLabel: 'exports',
        });
      } else {
        addEdge(srcId, tgtId, 'imports', isStylesheet ? 'loads style' : 'imports');
      }
    }
  }

  // Also link Designer navigation & API hints for planned specs prior to Coder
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
      if (targetUi && targetUi !== srcId) addEdge(srcId, targetUi, 'navigates', `navigates to`);
    }
  }

  // 8. Connect Features (Lane 0) -> Architect Modules (Lane 1), Backend APIs (Lane 3), and UI Screens (Lane 2)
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

      const shouldLinkModuleOrApi =
        (target.kind === 'module' || target.kind === 'api') && (explicitFeatureMatch || semanticScore >= 1);
      const shouldLinkUiOrLogic =
        (target.kind === 'ui' || target.kind === 'logic') && (explicitFeatureMatch || semanticScore >= 2 || (target.kind === 'ui' && semanticScore >= 1));

      if (shouldLinkModuleOrApi || shouldLinkUiOrLogic) {
        const linkLabel =
          target.kind === 'module'
            ? 'architected in'
            : target.kind === 'api'
            ? 'served by'
            : 'drives UI';
        addEdge(fId, target.id, 'implements', linkLabel);
        if (target.kind === 'module' || target.kind === 'api') linkedModuleOrApi = true;
      }
    }

    // Fallback: ensure every feature connects into at least one Architect module when present
    if (!linkedModuleOrApi && archModules.length > 0) {
      const firstModId = moduleNameToId.get(archModules[0].name.toLowerCase());
      if (firstModId) {
        addEdge(fId, firstModId, 'implements', 'architected in');
      }
    }
  }

  // 9. Attach Committed Decisions & SSD Verification Findings + Statuses
  for (const dec of input.decisions || []) {
    for (const n of nodes) {
      const touchesFile = dec.associatedFiles.some((df) =>
        n.files.some((nf) => normalizePathKey(nf) === normalizePathKey(df))
      );
      const mentionsName = scoreOverlap(`${dec.title} ${dec.decision}`, `${n.label} ${n.detail}`) >= 2;
      if (touchesFile || mentionsName) {
        n.decisions = Array.from(new Set([...(n.decisions || []), `[${dec.status}] ${dec.title}`]));
      }
    }
  }

  for (const finding of input.findings || []) {
    if (finding.stale) continue;
    for (const n of nodes) {
      const touchesSource =
        finding.sourceId &&
        n.files.some((nf) => normalizePathKey(nf) === normalizePathKey(finding.sourceId!));
      const mentions = scoreOverlap(`${finding.title} ${finding.content}`, `${n.label} ${n.files.join(' ')}`) >= 2;
      if (touchesSource || mentions) {
        n.findings = Array.from(
          new Set([...(n.findings || []), `${finding.stageName}: ${finding.title}`])
        ).slice(0, 5);
        if (/\b(?:fail|vulnerable|critical|error|missing)\b/i.test(finding.content)) {
          n.status = 'issue';
        }
      }
    }
  }

  if (input.verificationSuccess === true) {
    for (const n of nodes) {
      if (n.status === 'implemented') {
        n.status = 'verified';
      }
    }
  } else if (input.verificationFailures && input.verificationFailures.length > 0) {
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

  // Fold reciprocal opposite-direction edges of the same kind (A->B & B->A) into one clean bidirectional edge.
  const consolidateReciprocalEdges = (rawEdges: LogicFlowEdge[]): LogicFlowEdge[] => {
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
      const revList = indexByReverse.get(reverseKey);
      const revIdx = revList?.find((candidateIdx) => !consumed.has(candidateIdx));

      if (revIdx === undefined) {
        out.push(edge);
        return;
      }

      consumed.add(revIdx);
      const rev = rawEdges[revIdx];
      const stripExchangeSuffix = (text: string) => text.replace(/\s*⇄.*$/, '').trim();
      const fwdPart = stripExchangeSuffix(edge.label);
      const revPart = stripExchangeSuffix(rev.label);
      const combinedLabel =
        fwdPart === revPart ? `${fwdPart} ⇄` : `${fwdPart} ⇄ ${revPart}`;
      const combinedDetail = [edge.detail, rev.detail].filter(Boolean).join(' | ') || undefined;

      out.push({
        ...edge,
        label: combinedLabel,
        reverseLabel: revPart,
        detail: combinedDetail,
        bidirectional: true,
        live: edge.live || rev.live || undefined,
      });
    });

    return out;
  };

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

function readDiskWorkspaceFallback(conversationId: string, maxFiles = 55): Map<string, string> {
  const out = new Map<string, string>();
  try {
    assertValidConversationId(conversationId);
    const projectDir = path.join(process.cwd(), 'projects', conversationId);
    if (!fs.existsSync(projectDir)) return out;
    const ignored = new Set(['node_modules', '.git', '.next', 'dist', 'build']);
    const walk = (dir: string) => {
      if (out.size >= maxFiles) return;
      for (const entry of fs.readdirSync(dir)) {
        if (ignored.has(entry)) continue;
        const full = path.join(dir, entry);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else {
          const rel = path.relative(projectDir, full).replace(/\\/g, '/');
          if (stat.size <= 250_000) {
            out.set(rel, fs.readFileSync(full, 'utf8'));
          }
          if (out.size >= maxFiles) return;
        }
      }
    };
    walk(projectDir);
  } catch {
    // Best-effort disk read
  }
  return out;
}

/**
 * Loads live database state, VFS source files, SSD findings, and decisions to construct the
 * authoritative live LogicFlowGraph for a project conversation.
 */
export async function buildLogicFlowGraph(conversationId: string): Promise<LogicFlowGraph | null> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true,
      title: true,
      status: true,
      currentStage: true,
      originalPrompt: true,
      outputs: {
        select: { agentName: true, stage: true, validatedJson: true },
        orderBy: { createdAt: 'desc' },
      },
      artifactVersions: {
        where: { state: 'ACCEPTED' },
        select: { filePath: true, stageName: true, content: true, version: true },
        orderBy: { version: 'desc' },
      },
      verificationRuns: {
        select: { success: true, failuresJson: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });

  if (!conversation) return null;

  const [reqs, room, vfsFiles] = await Promise.all([
    prisma.requirementTraceItem
      .findMany({
        where: { conversationId },
        select: {
          reqCode: true,
          originalRequirement: true,
          interpretation: true,
          status: true,
          responsibleAgent: true,
        },
        orderBy: { reqCode: 'asc' },
      })
      .catch(() => []),
    prisma.meetingRoom
      .findFirst({
        where: { conversationId },
        orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
        select: { id: true },
      })
      .catch(() => null),
    listVirtualFiles(conversationId).catch(() => []),
  ]);

  const decisionsRaw = room
    ? await prisma.meetingDecisionRecord
        .findMany({
          where: { roomId: room.id, status: { in: ['ACCEPTED', 'COMMITTED'] } },
          select: { title: true, decision: true, status: true, associatedFiles: true },
          orderBy: { updatedAt: 'desc' },
          take: 25,
        })
        .catch(() => [])
    : [];

  const vfsContentMap =
    vfsFiles.length > 0
      ? await readVirtualFilesBatch(conversationId, vfsFiles.slice(0, 60)).catch(() => new Map<string, string>())
      : new Map<string, string>();
  const diskMap = readDiskWorkspaceFallback(conversationId, 60);

  const sourceFiles = new Map<string, string>();
  for (const [k, v] of diskMap.entries()) sourceFiles.set(k, v);
  for (const [k, v] of vfsContentMap.entries()) sourceFiles.set(k, v);

  // Merge specs from VFS -> accepted ArtifactVersions -> latest AgentOutput
  const specs: Record<string, string> = {};
  const specKeys = ['plan.md', 'requirements.md', 'architecture.md', 'backend_spec.md', 'ui_spec.md', 'blueprint.md', 'prisma/schema.prisma'];

  for (const key of specKeys) {
    const vfsVal = sourceFiles.get(key);
    if (vfsVal) specs[key] = vfsVal;
  }
  for (const art of conversation.artifactVersions) {
    if (!specs[art.filePath] && art.content) {
      specs[art.filePath] = art.content;
    }
  }
  const stageToSpec: Record<string, string> = {
    Queen: 'plan.md',
    Planner: 'requirements.md',
    Architect: 'architecture.md',
    System: 'backend_spec.md',
    Designer: 'ui_spec.md',
    Blueprinter: 'blueprint.md',
  };
  const stageAgentsCompleted: string[] = [];
  for (const out of conversation.outputs) {
    if (!stageAgentsCompleted.includes(out.agentName)) stageAgentsCompleted.push(out.agentName);
    const mapped = stageToSpec[out.agentName];
    if (mapped && !specs[mapped]) {
      const text = extractStageTextContent(out.validatedJson);
      if (text) specs[mapped] = text;
    }
  }

  // SSD Memory findings (best-effort)
  const findings: LogicFlowSnapshotInput['findings'] = [];
  try {
    const memIdx = listMemoryRecords({ conversationId, namespace: 'finding', includeStale: false });
    const records = await Promise.all(
      memIdx.entries.slice(0, 12).map((e) => readMemoryRecord({ conversationId, id: e.id }).catch(() => null))
    );
    for (const rec of records) {
      if (!rec) continue;
      findings.push({
        stageName: rec.stageName || 'Security',
        title: rec.title,
        content: rec.content,
        sourceId: rec.sourceId,
        stale: rec.stale,
      });
    }
  } catch {
    // Non-fatal if SSD memory dir not initialized yet
  }

  const latestVer = conversation.verificationRuns[0];
  let verificationFailures: string[] = [];
  if (latestVer?.failuresJson) {
    try {
      const parsed = JSON.parse(latestVer.failuresJson);
      if (Array.isArray(parsed)) verificationFailures = parsed.map((x) => String(x));
    } catch {}
  }

  const decisions = decisionsRaw.map((d) => {
    let assoc: string[] = [];
    try {
      const p = JSON.parse(d.associatedFiles);
      if (Array.isArray(p)) assoc = p.map(String);
    } catch {}
    return {
      title: d.title,
      decision: d.decision,
      status: d.status,
      associatedFiles: assoc,
    };
  });

  return buildLogicFlowFromSnapshot({
    conversationId: conversation.id,
    projectTitle: conversation.title,
    currentStage: conversation.currentStage,
    pipelineStatus: conversation.status,
    originalPrompt: conversation.originalPrompt || undefined,
    specs,
    sourceFiles,
    requirements: reqs,
    decisions,
    findings,
    verificationSuccess: latestVer ? latestVer.success : null,
    verificationFailures,
    stageAgentsCompleted,
  });
}
