/**
 * @fileoverview Specification parsers and TypeScript AST insight extractors for
 * the Logic Flow compiler. Extracts features from Queen/Planner specs, UI items
 * from `ui_spec.md`, backend endpoint links from `backend_spec.md`, and cached
 * AST import/export/API/Prisma insights from workspace source files.
 */

import ts from 'typescript';
import { createContentHash } from './contracts/fingerprints';
import { getSsdCacheEntry, putSsdCacheEntry } from './cache/ssd-cache-manager';
import type {
  LogicExportDetail,
  LogicFlowSnapshotInput,
  LogicImportDetail,
  LogicNodeKind,
} from './logic-flow-types';
import { resolveModule } from './module-resolver';
import { analyzeSourceExports } from './source-analysis';
import { getPackageRoot } from './spec-contract';
import { normalizeProjectPath } from './workspace-policy';

/** Normalized feature summary extracted from requirements, Planner, or Queen specs. */
export interface FeatureExtract {
  name: string;
  detail: string;
  agentOwner: string;
  nextHint?: string;
}

/** UI screen or component summary parsed from `ui_spec.md`. */
export interface ParsedUiItem {
  id: string;
  label: string;
  route?: string;
  file?: string;
  detail: string;
  apiHints: string[];
  navHints: string[];
}

/** Resolved static insights extracted from a single workspace source file. */
export interface SourceCodeInsights {
  importedFiles: LogicImportDetail[];
  packages: string[];
  apiCalls: Array<{ method?: string; route: string }>;
  navTargets: string[];
  prismaModels: string[];
  exportedSymbols: string[];
  exportDetails: LogicExportDetail[];
  lineCount: number;
}

/** Cached file-local AST facts stored in SSD cache prior to cross-file module resolution. */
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

/**
 * Normalizes a project path to lowercase POSIX format for map key lookups.
 *
 * @param p - Raw file path.
 * @returns Lowercased normalized path.
 */
export function normalizePathKey(p: string): string {
  return normalizeProjectPath(p || '').toLowerCase();
}

/**
 * Maps common domain synonyms and simple plural suffixes to canonical stems for overlap scoring.
 *
 * @param tok - Lowercased alphanumeric token.
 * @returns Canonical token stem.
 */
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

/**
 * Tokenizes text into deduplicated stemmed keywords while filtering domain stop words.
 *
 * @param text - Input label, description, or file path text.
 * @returns Deduplicated array of meaningful tokens of length >= 3.
 */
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

/**
 * Computes a stem- and prefix-aware keyword overlap score between two strings.
 *
 * @param a - First text (e.g., feature title/detail).
 * @param b - Second text (e.g., module or route description).
 * @returns Count of matching tokens between `a` and `b`.
 */
export function scoreOverlap(a: string, b: string): number {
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

/**
 * Extracts up to 12 deduplicated feature items from structured requirements,
 * `requirements.md`, `plan.md`, or the raw user prompt fallback.
 *
 * @param specs - Map of stage spec filenames to Markdown content.
 * @param requirements - Optional structured RequirementTraceItem rows.
 * @param prompt - Optional original user prompt fallback.
 * @returns Up to 12 extracted `FeatureExtract` items.
 */
export function extractFeaturesFromSpecs(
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

  if (features.length === 0 && prompt?.trim()) {
    addFeature({
      name: 'Core Application Objective',
      detail: prompt.trim().slice(0, 200),
      agentOwner: 'Queen',
    });
  }

  return features.slice(0, 12);
}

/**
 * Classifies a workspace file path into its Logic Flow node kind and column lane (2–5).
 *
 * @param filePath - Workspace-relative file path.
 * @returns Node kind (`ui`, `api`, `entity`, or `logic`) and corresponding lane index.
 */
export function classifySourceFile(filePath: string): { kind: LogicNodeKind; lane: number } {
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

/**
 * Parses `backend_spec.md` endpoint blocks to associate HTTP routes with referenced Prisma
 * models, handler file hints, and endpoint descriptions.
 *
 * @param backendSpec - Raw `backend_spec.md` Markdown text.
 * @param modelNames - Known Prisma model names to match inside each endpoint section.
 * @returns Map keyed by lowercased `"METHOD /path"` endpoint signature.
 */
export function extractBackendEndpointLinks(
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

/**
 * Parses page and component blocks from `ui_spec.md` into structured `ParsedUiItem` entries.
 *
 * @param uiSpec - Raw `ui_spec.md` Markdown text.
 * @returns Up to 16 parsed UI screens/components with route, file, API, and navigation hints.
 */
export function extractUiItemsFromSpec(uiSpec: string): ParsedUiItem[] {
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

/**
 * Collects default, namespace, and named binding identifiers from a TS `ImportClause`.
 *
 * @param clause - Optional AST import clause.
 * @returns List of imported identifier names.
 */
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

/**
 * Extracts file-local AST facts (imports, exports, packages, API calls, navigation targets,
 * and Prisma model references) with SSD caching keyed by `(filePath, content)` hash.
 *
 * @param filePath - Workspace-relative file path.
 * @param content - File source content.
 * @returns Extracted `RawAstFileFacts`.
 */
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

/**
 * Combines cached AST/regex file facts with cross-file module resolution against `allFiles`.
 *
 * @param filePath - Workspace-relative source file path.
 * @param content - Source file text.
 * @param allFiles - List of all known workspace files for relative/alias resolution.
 * @param tsConfigOpts - Parsed `baseUrl` and `paths` from `tsconfig.json`.
 * @returns Resolved `SourceCodeInsights` for node and edge synthesis.
 */
export function analyzeSourceFileInsights(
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

/**
 * Derives a Next.js App Router or Pages Router URL path from a source file path.
 *
 * @param filePath - Workspace-relative file path.
 * @returns Route path (e.g., `/api/products`, `/`), or `null` if not a Next.js route file.
 */
export function nextRoutePathFromFile(filePath: string): string | null {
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
