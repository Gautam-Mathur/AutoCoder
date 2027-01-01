/**
 * @file Parser, dependency-graph validator, and execution-order planner for `blueprint.md`.
 * Validates local module resolution, DAG acyclicity, client/server/database runtime boundaries,
 * computes `Coder` topological synthesis order, and synchronizes HTML asset tags.
 */
import { ProjectContract } from './contracts';
import { extractProjectContract } from './spec-contract';
import { resolveModule, parseTsConfigOptions } from './module-resolver';
import { parseSpecsRequired } from './markdown-utils';
import { normalizeProjectPath, parseBlueprintContract } from './workspace-policy';

/**
 * Escapes regex metacharacters in a literal string for safe dynamic `RegExp` construction.
 *
 * @param val - Raw string to escape.
 * @returns Escaped regex-safe string.
 */
function escapeRegex(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parsed `### File:` block extracted from `blueprint.md`.
 */
export interface BlueprintFileSection {
  file: string;
  purpose: string;
  dependencies: string[];
  specsRequired: string[];
  exports: string[];
  details: string;
  rawSection: string;
}

/**
 * Parses `### File:` blocks from `blueprint.md`, deduplicates repeated file entries,
 * and injects a synthetic `index.html` entry point for vanilla web projects that omit one.
 *
 * @param blueprintText - Raw markdown content of `blueprint.md`.
 * @returns Ordered list of parsed file sections.
 */
export function parseBlueprintFiles(blueprintText: string): BlueprintFileSection[] {
  const sections: BlueprintFileSection[] = [];
  const fileBlocks = blueprintText.split(/###\s*File:\s*/i).slice(1);
  const parsedContract = parseBlueprintContract(blueprintText);
  const dependenciesByFile = new Map<string, string[]>();
  for (const contractFile of parsedContract.files) {
    const key = normalizeProjectPath(contractFile.path).toLowerCase();
    const existingDeps = dependenciesByFile.get(key) || [];
    for (const dep of contractFile.dependencies) {
      if (!existingDeps.includes(dep)) {
        existingDeps.push(dep);
      }
    }
    dependenciesByFile.set(key, existingDeps);
  }

  const seenFileMap = new Map<string, number>();

  for (const block of fileBlocks) {
    const lines = block.trim().split('\n');
    const rawFile = lines[0].trim();
    if (!rawFile) continue;

    const file = rawFile
      .replace(/[*`'"]/g, '')
      .replace(/^\.\//, '')
      .replace(/^\//, '')
      .split(/\s+[\(\[\{]/)[0]
      .trim()
      .replace(/\/+$/, '');

    if (!file || rawFile.trim().endsWith('/') || rawFile.trim().endsWith('/`')) continue;

    const normKey = normalizeProjectPath(file).toLowerCase();

    const rawSection = '### File: ' + block.trim();
    const purposeMatch = block.match(/\*\*Purpose\*\*:\s*(.+)/i);
    const exportsMatch = block.match(/\*\*Exports\*\*:\s*(.+)/i);

    const purpose = purposeMatch ? purposeMatch[1].trim() : '';
    const dependencies = [...(dependenciesByFile.get(normKey) || [])];
    const specsRequired = parseSpecsRequired(rawSection).map((s) => `${s.file}#${s.section}`);
    const exportsRaw = exportsMatch ? exportsMatch[1].trim() : 'None';
    const exportsList =
      exportsRaw.toLowerCase() === 'none' ? [] : exportsRaw.split(',').map((e) => e.trim()).filter(Boolean);

  // Merge dependencies when duplicate `### File:` sections exist for the same normalized path
    if (seenFileMap.has(normKey)) {
      const existingIdx = seenFileMap.get(normKey)!;
      const existing = sections[existingIdx];
      for (const d of dependencies) {
        if (!existing.dependencies.includes(d)) {
          existing.dependencies.push(d);
        }
      }
      continue;
    }

    seenFileMap.set(normKey, sections.length);
    sections.push({
      file,
      purpose,
      dependencies,
      specsRequired,
      exports: exportsList,
      details: block,
      rawSection,
    });
  }

  const isWebProject = sections.some(
    (s) =>
      s.file.endsWith('.css') ||
      s.file.endsWith('.html') ||
      s.file.endsWith('.js') ||
      s.file.endsWith('.jsx') ||
      s.file.endsWith('.tsx')
  );
  const hasHtmlEntryPoint = sections.some(
    (s) => s.file === 'index.html' || s.file === 'public/index.html' || s.file.endsWith('.html')
  );
  const isFrameworkApp = sections.some((s) => {
    const norm = normalizeProjectPath(s.file);
    return (
      norm.startsWith('pages/') ||
      norm.startsWith('app/') ||
      norm.startsWith('src/app/') ||
      norm.startsWith('src/pages/') ||
      /^next\.config\.(?:js|mjs|ts)$/i.test(norm) ||
      /^vite\.config\.(?:js|mjs|ts)$/i.test(norm)
    );
  });

  if (isWebProject && !hasHtmlEntryPoint && !isFrameworkApp) {
    const cssFiles = sections.filter((s) => s.file.endsWith('.css')).map((s) => s.file);
    const jsFiles = sections.filter((s) => /\.(js|ts)$/.test(s.file)).map((s) => s.file);
    const primaryCss = cssFiles[0] || 'style.css';
    const primaryJs = jsFiles[jsFiles.length - 1] || 'script.js';
    const allDeps = [...cssFiles, ...jsFiles];
    const defaultHtmlSection: BlueprintFileSection = {
      file: 'index.html',
      purpose: 'Main web entry point mounting project layout and scripts',
      dependencies: allDeps,
      specsRequired: [],
      exports: [],
      details: `HTML5 entry linking ${primaryCss} and loading ${primaryJs}`,
      rawSection: `### File: index.html\n- **Purpose**: Main web entry point\n- **Dependencies**: ${allDeps.join(', ') || 'None'}\n- **Specs Required**: None\n- **Exports**: None\n- **Implementation Details**:\n  1. HTML5 Doctype lang="en"\n  2. Head with meta charset="UTF-8", viewport meta, descriptive title\n  3. Head: <link rel="stylesheet" href="${primaryCss}">\n  4. Body with main container div id="app"\n  5. End of body: <script src="${primaryJs}" defer></script>`,
    };
    sections.unshift(defaultHtmlSection);
  }

  return sections;
}

/**
 * Result of {@link validateBlueprintGraph} including topological generation order.
 */
export interface BlueprintGraphValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  order: string[];
}

/**
 * Classifies a dependency string from a Blueprint `Dependencies` list as a local workspace
 * file reference, an npm package identifier, or an external/unclassified token.
 *
 * @param dep - Raw dependency token.
 * @returns Dependency category (`'LOCAL_FILE'`, `'PACKAGE'`, or `'EXTERNAL'`).
 */
export function classifyBlueprintDependency(dep: string): 'LOCAL_FILE' | 'PACKAGE' | 'EXTERNAL' {
  if (!dep || dep === 'None') return 'EXTERNAL';
  const clean = dep.trim();

  if (
    clean.startsWith('.') ||
    clean.startsWith('@/') ||
    clean.startsWith('~/') ||
    /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|html|json|prisma|sql)$/i.test(clean)
  ) {
    return 'LOCAL_FILE';
  }

  if (/^@[a-z0-9_.-]+\/[a-z0-9_.-]+/i.test(clean)) {
    return 'PACKAGE';
  }

  if (/^[a-z0-9_.-]+(\/[a-z0-9_.-]+)*$/i.test(clean)) {
    return 'PACKAGE';
  }

  return 'EXTERNAL';
}

/**
 * Validates the Blueprint file dependency graph using Kahn's topological sort,
 * checks client/server/database runtime boundaries per framework, and verifies contract hash alignment.
 *
 * @param sections - Parsed Blueprint file sections.
 * @param tsConfigContent - Optional `tsconfig.json` content for alias/baseUrl resolution.
 * @param contract - Optional {@link ProjectContract} governing framework boundary rules.
 * @returns Validation status, errors, warnings, and dependency-first topological order.
 */
export function validateBlueprintGraph(
  sections: BlueprintFileSection[],
  tsConfigContent?: string,
  contract?: ProjectContract
): BlueprintGraphValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fileMap = new Map<string, BlueprintFileSection>();
  const normalizedFileSet = new Set<string>();

  for (const s of sections) {
    const norm = s.file.replace(/\\/g, '/').replace(/^[/\\]+/, '').toLowerCase();
    if (normalizedFileSet.has(norm)) {
      errors.push(`Duplicate file section in blueprint: "${s.file}"`);
    } else {
      normalizedFileSet.add(norm);
      fileMap.set(norm, s);
    }
  }

  const tsOpts = parseTsConfigOptions(tsConfigContent || '');
  const moduleContext = {
    files: sections.map((s) => s.file),
    baseUrl: tsOpts.baseUrl || '.',
    paths: tsOpts.paths || { '@/*': ['./src/*', './*'], '~/*': ['./src/*', './*'] },
  };

  const inDegree = new Map<string, number>();
  const graph = new Map<string, string[]>();

  for (const normFile of normalizedFileSet) {
    inDegree.set(normFile, 0);
    graph.set(normFile, []);
  }

  for (const [normFile, section] of fileMap.entries()) {
    for (const dep of section.dependencies) {
      if (!dep || dep === 'None') continue;
      const depType = classifyBlueprintDependency(dep);
      if (depType === 'LOCAL_FILE') {
        const resolved = resolveModule(section.file, dep, moduleContext);
        if (!resolved) {
          errors.push(`Blueprint file "${section.file}" lists local file dependency "${dep}" which is not defined in blueprint.`);
        } else {
          const normResolved = resolved.replace(/\\/g, '/').replace(/^[/\\]+/, '').toLowerCase();
          if (fileMap.has(normResolved) && normResolved !== normFile) {
            graph.get(normResolved)!.push(normFile);
            inDegree.set(normFile, (inDegree.get(normFile) || 0) + 1);
          }
        }
      } else {
        warnings.push(`Blueprint file "${section.file}" lists external/package dependency "${dep}".`);
      }
    }
  }

  // Kahn's topological sort: emit leaves (0 unresolved local dependencies) first
  const queue: string[] = [];
  for (const [node, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(node);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const section = fileMap.get(curr);
    if (section) order.push(section.file);

    const neighbors = graph.get(curr) || [];
    for (const n of neighbors) {
      const newDeg = (inDegree.get(n) || 1) - 1;
      inDegree.set(n, newDeg);
      if (newDeg === 0) queue.push(n);
    }
  }

  if (order.length < normalizedFileSet.size) {
    errors.push(`Dependency cycle detected in blueprint file graph.`);
  }

  // Without a project contract, validate graph structure and universal HTML boundaries only.
  // Do not silently assume every project without a contract argument is STATIC_HTML.
  const framework = contract?.framework;

  for (const [, section] of fileMap.entries()) {
    const srcFile = section.file.replace(/\\/g, '/').replace(/^\.\//, '');
    const isHtml = srcFile.endsWith('.html');
    const isNextServerFile =
      framework === 'NEXT_APP_ROUTER' &&
      (/(^|\/)api\//i.test(srcFile) ||
        srcFile.endsWith('/route.ts') ||
        srcFile.endsWith('/route.js') ||
        srcFile.includes('lib/prisma') ||
        srcFile.includes('lib/db'));

    const isClientFile =
      !isNextServerFile &&
      !srcFile.startsWith('server/') &&
      !srcFile.startsWith('api/') &&
      (isHtml ||
        srcFile.startsWith('src/') ||
        /(^|\/)(main|index|app)\.(tsx|jsx|ts|js)$/i.test(srcFile) ||
        /(^|\/)(components|hooks|styles|pages|services|utils)\//i.test(srcFile) ||
        (contract?.entryPoints?.includes(srcFile) ?? false));

    for (const dep of section.dependencies) {
      if (!dep || dep === 'None') continue;
      const cleanDep = dep.replace(/\\/g, '/').replace(/^\.\//, '');

      const isServerDep =
        cleanDep.startsWith('server/') ||
        cleanDep.startsWith('api/') ||
        cleanDep.includes('/server/') ||
        cleanDep.includes('/api/') ||
        /(^|\/)(server|app)\.(js|ts)$/i.test(cleanDep);

      const isDatabaseDep =
        cleanDep.startsWith('prisma/') ||
        cleanDep.includes('/prisma/') ||
        cleanDep.endsWith('prisma/schema.prisma') ||
        cleanDep.includes('lib/prisma') ||
        cleanDep === '@prisma/client' ||
        cleanDep === 'prisma';

      if (isHtml) {
        if (isServerDep || isDatabaseDep) {
          errors.push(
            `Blueprint Runtime Boundary Error: HTML entry "${srcFile}" cannot depend on server/database file "${cleanDep}". HTML cannot import server/database runtime files.`
          );
        }
      } else if (framework === 'VITE_SPA' || framework === 'REACT_WEBPACK_SPA' || framework === 'STATIC_HTML') {
        if (isClientFile && (isServerDep || isDatabaseDep)) {
          errors.push(
            `Blueprint Runtime Boundary Error: Frontend file "${srcFile}" cannot depend on server/database file "${cleanDep}". Client code cannot import server/database runtime files.`
          );
        }
      } else if (framework === 'NEXT_APP_ROUTER') {
        if (!isNextServerFile && isDatabaseDep && !cleanDep.startsWith('/api/') && !cleanDep.startsWith('api/')) {
          const purposeLower = section.purpose.toLowerCase();
          const isClientComponent =
            /(^|\/)components\//i.test(srcFile) ||
            (purposeLower.includes('client') && !purposeLower.includes('prisma') && !purposeLower.includes('db'));
          if (isClientComponent) {
            errors.push(
              `Blueprint Runtime Boundary Error: Next.js client component "${srcFile}" cannot depend on server-only database file "${cleanDep}".`
            );
          }
        }
      }
    }
  }

  if (contract?.contractHash) {
    let bpHash: string | undefined;
    for (const s of sections) {
      const match = s.rawSection.match(/(?:Contract\s*Hash|contractHash)\s*:\s*([a-f0-9]{64})/i);
      if (match) {
        bpHash = match[1];
        break;
      }
    }
    if (bpHash && bpHash !== contract.contractHash) {
      errors.push(
        `Contract Hash Mismatch: Blueprint was generated from contract hash ${bpHash}, but current spec contract hash is ${contract.contractHash}.`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    order,
  };
}

/**
 * Computes the authorized file synthesis order for the `Coder` stage by combining
 * Blueprint topological order with remaining authorized files (prioritizing `.html`
 * entry files first for static HTML projects).
 *
 * @param params - Authorized file paths, `blueprint.md` text, and optional `tsconfig.json` / `architecture.md`.
 * @returns Ordered file list, graph validation diagnostics, and `isStaticHtml` flag.
 */
export function computeCoderExecutionOrder(params: {
  authorizedFiles: string[];
  blueprintContent: string;
  tsConfigContent?: string;
  architectureContent?: string;
}): {
  orderedFiles: string[];
  validation: BlueprintGraphValidation;
  isStaticHtml: boolean;
} {
  const { authorizedFiles, blueprintContent, tsConfigContent, architectureContent } = params;
  const blueprintSections = parseBlueprintFiles(blueprintContent);
  const extractedContract = architectureContent
    ? extractProjectContract({ 'architecture.md': architectureContent })
    : undefined;

  const validation = validateBlueprintGraph(
    blueprintSections,
    tsConfigContent || undefined,
    extractedContract
  );

  const normalizedAuthorized = authorizedFiles.map((f) => normalizeProjectPath(f));
  const hasHtmlEntry = normalizedAuthorized.some((f) => /\.html$/i.test(f));
  const hasBundlerOrFrameworkSignals =
    (extractedContract?.framework && extractedContract.framework !== 'STATIC_HTML') ||
    normalizedAuthorized.some(
      (f) =>
        /\.(?:tsx|jsx|ts)$/i.test(f) ||
        /^(?:src\/)?(?:app|pages)\//i.test(f) ||
        /^(?:package\.json|tsconfig\.json|(?:next|vite|webpack)\.config\.(?:js|mjs|cjs|ts))$/i.test(f)
    );

  const isStaticHtml = hasHtmlEntry && !hasBundlerOrFrameworkSignals;

  const authorizedByLower = new Map<string, string>(
    normalizedAuthorized.map((file) => [file.toLowerCase(), file])
  );

  const orderedBlueprintFiles = validation.order
    .map((file) => authorizedByLower.get(normalizeProjectPath(file).toLowerCase()))
    .filter((file): file is string => Boolean(file));

  const orderedSet = new Set(orderedBlueprintFiles.map((file) => file.toLowerCase()));
  const remainingAuthorizedFiles = normalizedAuthorized
    .filter((file) => !orderedSet.has(file.toLowerCase()))
    .sort((a, b) => a.localeCompare(b));

  let orderedFiles = [...orderedBlueprintFiles, ...remainingAuthorizedFiles];

  // Static HTML exception: generate HTML entry templates first so CSS and vanilla JS
  // receive the authoritative HTML DOM IDs/classes rather than coding blindly.
  if (isStaticHtml) {
    const htmlPriority = (f: string): number => {
      const lower = f.toLowerCase();
      if (lower === 'index.html') return 0;
      if (lower === 'public/index.html') return 1;
      if (lower.endsWith('.html')) return 2;
      return 3;
    };
    const htmlFiles = orderedFiles
      .filter((f) => f.toLowerCase().endsWith('.html'))
      .sort((a, b) => htmlPriority(a) - htmlPriority(b) || a.localeCompare(b));
    const nonHtmlFiles = orderedFiles.filter((f) => !f.toLowerCase().endsWith('.html'));
    orderedFiles = [...htmlFiles, ...nonHtmlFiles];
  }

  return {
    orderedFiles,
    validation,
    isStaticHtml,
  };
}

/**
 * Reconciles `<script>` and `<link rel="stylesheet">` tags in generated HTML files against
 * actual workspace files and framework rules (removing illegal server/component script tags
 * and injecting missing entry scripts/stylesheets).
 *
 * @param htmlContent - Raw HTML file content.
 * @param allFiles - Complete list of workspace file paths.
 * @param contract - Optional {@link ProjectContract} specifying framework and entry points.
 * @returns Updated HTML string and human-readable log of applied link synchronizations.
 */
export function syncHtmlAssetLinks(
  htmlContent: string,
  allFiles: string[],
  contract?: ProjectContract
): { updatedHtml: string; syncedLinks: string[] } {
  let updatedHtml = htmlContent;
  const syncedLinks: string[] = [];

  const serverScriptRegex = /<script\b[^>]*\bsrc=["'](?:(?:\/)?(?:server|api)\/|[^"']*\b(?:server|app)\.(?:js|ts))["'][^>]*>(?:<\/script>)?\n?/gi;
  if (serverScriptRegex.test(updatedHtml)) {
    updatedHtml = updatedHtml.replace(serverScriptRegex, '');
    syncedLinks.push('Removed backend script reference from HTML');
  }

  const framework = contract?.framework || 'STATIC_HTML';

  if (framework === 'VITE_SPA') {
    const entryPoints = contract?.entryPoints || ['src/pages/index.tsx', 'src/main.tsx', 'src/index.tsx'];
    const canonicalEntry = entryPoints.find((e: string) => allFiles.includes(e)) || entryPoints[0] || 'src/pages/index.tsx';
    const normEntry = canonicalEntry.startsWith('/') ? canonicalEntry : `/${canonicalEntry}`;
    const altEntry = canonicalEntry.replace(/^\//, '');

    const scriptPattern = new RegExp(
      `<script\\b[^>]*\\bsrc=["'](?:${escapeRegex(normEntry)}|${escapeRegex(altEntry)}|${escapeRegex('/' + altEntry)})["'][^>]*>`,
      'i'
    );

    if (scriptPattern.test(updatedHtml)) {
      if (
        !/<script\b[^>]*type=["']module["'][^>]*\bsrc=/i.test(updatedHtml) &&
        !/<script\b[^>]*\bsrc=[^>]*type=["']module["']/i.test(updatedHtml)
      ) {
        updatedHtml = updatedHtml.replace(
          new RegExp(`(<script\\b)([^>]*\\bsrc=["'](?:${escapeRegex(normEntry)}|${escapeRegex(altEntry)}|${escapeRegex('/' + altEntry)})["'])`, 'i'),
          '$1 type="module"$2'
        );
        syncedLinks.push(`Added type="module" to Vite entry script tag (${normEntry})`);
      }
    } else {
      const scriptTag = `  <script type="module" src="${normEntry}"></script>\n`;
      if (/<\/body>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/body>/i, `${scriptTag}</body>`);
      } else if (/<\/head>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/head>/i, `${scriptTag}</head>`);
      } else {
        updatedHtml = `${updatedHtml}\n${scriptTag}`;
      }
      syncedLinks.push(`Connected Vite module script <script type="module" src="${normEntry}"></script>`);
    }

    const cssFiles = allFiles.filter((f) => f.endsWith('.css') && !f.includes('node_modules'));
    for (const cssFile of cssFiles) {
      const cssBasename = cssFile.split('/').pop() || cssFile;
      const isLinked = updatedHtml.includes(cssFile) || updatedHtml.includes(cssBasename);
      if (!isLinked) {
        const linkTag = `  <link rel="stylesheet" href="${cssFile}">\n`;
        if (/<\/head>/i.test(updatedHtml)) {
          updatedHtml = updatedHtml.replace(/<\/head>/i, `${linkTag}</head>`);
        } else {
          updatedHtml = `${linkTag}` + updatedHtml;
        }
        syncedLinks.push(`Connected stylesheet <link rel="stylesheet" href="${cssFile}"> to <head>`);
      }
    }

    return { updatedHtml, syncedLinks };
  }

  if (framework === 'NEXT_APP_ROUTER' || framework === 'NEXT_PAGES_ROUTER') {
    const badScriptRegex =
      /<script\b[^>]*\bsrc=["'](?:(?:\/)?(?:server|api|src\/components|components|src\/services)\/|[^"']*\.(?:tsx|jsx|ts))["'][^>]*>(?:<\/script>)?\n?/gi;
    if (badScriptRegex.test(updatedHtml)) {
      updatedHtml = updatedHtml.replace(badScriptRegex, '');
      syncedLinks.push('Removed raw component/server script reference from Next.js HTML');
    }
    return { updatedHtml, syncedLinks };
  }

  if (framework === 'REACT_WEBPACK_SPA') {
    const entryPoints = contract?.entryPoints || ['src/index.tsx', 'src/pages/index.tsx'];
    const canonicalEntry = entryPoints[0] || 'bundle.js';
    const bundleName = canonicalEntry.endsWith('.js') ? canonicalEntry : 'bundle.js';

    if (!updatedHtml.includes(bundleName) && !updatedHtml.includes('dist/bundle.js')) {
      const scriptTag = `  <script src="${bundleName}" defer></script>\n`;
      if (/<\/body>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/body>/i, `${scriptTag}</body>`);
      } else {
        updatedHtml = `${updatedHtml}\n${scriptTag}`;
      }
      syncedLinks.push(`Connected React Webpack bundle script <script src="${bundleName}" defer></script>`);
    }
    return { updatedHtml, syncedLinks };
  }

  const cssFiles = allFiles.filter((f) => f.endsWith('.css') && !f.includes('node_modules'));
  const jsFiles = allFiles.filter(
    (f) =>
      /\.(js|ts|jsx|tsx)$/.test(f) &&
      !f.endsWith('.d.ts') &&
      !f.includes('config') &&
      !f.includes('test') &&
      !f.startsWith('server/') &&
      !f.startsWith('api/') &&
      !f.startsWith('src/components/') &&
      !f.startsWith('src/services/') &&
      !f.startsWith('src/hooks/') &&
      !f.includes('/server/') &&
      !f.includes('/api/') &&
      !f.includes('/components/')
  );

  for (const cssFile of cssFiles) {
    const cssBasename = cssFile.split('/').pop() || cssFile;
    const isLinked = updatedHtml.includes(cssFile) || updatedHtml.includes(cssBasename);
    if (!isLinked) {
      const linkTag = `  <link rel="stylesheet" href="${cssFile}">\n`;
      if (/<\/head>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/head>/i, `${linkTag}</head>`);
      } else {
        updatedHtml = `${linkTag}` + updatedHtml;
      }
      syncedLinks.push(`Connected stylesheet <link rel="stylesheet" href="${cssFile}"> to <head>`);
    }
  }

  for (const jsFile of jsFiles) {
    const jsBasename = jsFile.split('/').pop() || jsFile;
    const isLinked = updatedHtml.includes(jsFile) || updatedHtml.includes(jsBasename);
    if (!isLinked) {
      const scriptTag = `  <script src="${jsFile}" defer></script>\n`;
      if (/<\/body>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/body>/i, `${scriptTag}</body>`);
      } else if (/<\/head>/i.test(updatedHtml)) {
        updatedHtml = updatedHtml.replace(/<\/head>/i, `${scriptTag}</head>`);
      } else {
        updatedHtml = `${updatedHtml}\n${scriptTag}`;
      }
      syncedLinks.push(`Connected script <script src="${jsFile}" defer></script>`);
    }
  }

  return { updatedHtml, syncedLinks };
}
