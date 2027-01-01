/**
 * @fileoverview Lightweight workspace module path resolver for static analysis and
 * Logic Flow graph construction. Parses `tsconfig.json` `baseUrl`/`paths` aliases
 * and resolves relative imports, path aliases, baseUrl lookups, and sibling assets
 * against a known workspace file list.
 */

/** Inputs required to resolve module specifiers within a virtual workspace. */
export interface ModuleResolutionContext {
  /** Known workspace-relative file paths. */
  files: string[];
  /** Optional TypeScript `compilerOptions.baseUrl` (defaults to `.`). */
  baseUrl?: string;
  /** Optional TypeScript `compilerOptions.paths` alias map. */
  paths?: Record<string, string[]>;
}

/** Default Next.js / Vite path aliases applied when `tsconfig.json` omits or extends `paths`. */
const DEFAULT_TS_PATHS: Record<string, string[]> = {
  '@/*': ['./src/*', './*'],
  '~/*': ['./src/*', './*'],
};

/**
 * Parses compilerOptions from a raw tsconfig.json or jsconfig.json content string.
 *
 * @param tsConfigContent - Raw JSON/JSONC string of `tsconfig.json` or `jsconfig.json`.
 * @returns Normalized `baseUrl` and merged `paths` alias map, falling back to defaults on parse failure.
 */
export function parseTsConfigOptions(tsConfigContent: string): { baseUrl?: string; paths?: Record<string, string[]> } {
  if (!tsConfigContent) {
    return { baseUrl: '.', paths: { ...DEFAULT_TS_PATHS } };
  }
  try {
    // Strip trailing commas and comments before parsing
    const cleaned = tsConfigContent
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*/g, '')
      .replace(/,\s*([\}\]])/g, '$1');
    const parsed = JSON.parse(cleaned);
    const opts = parsed.compilerOptions || {};
    return {
      baseUrl: opts.baseUrl || '.',
      paths: opts.paths ? { ...DEFAULT_TS_PATHS, ...opts.paths } : { ...DEFAULT_TS_PATHS },
    };
  } catch (e) {
    return { baseUrl: '.', paths: { ...DEFAULT_TS_PATHS } };
  }
}

/**
 * Resolves an import specifier relative to the importing file and project file set.
 *
 * @param importer - Workspace-relative path of the importing file.
 * @param specifier - Import or asset specifier string.
 * @param context - Project file list and optional tsconfig `baseUrl`/`paths`.
 * @returns Matched workspace file path preserving original casing, or `null` if unresolved.
 */
export function resolveModule(
  importer: string,
  specifier: string,
  context: ModuleResolutionContext
): string | null {
  const { files, baseUrl = '.', paths = DEFAULT_TS_PATHS } = context;
  const fileSet = new Set(files.map(f => f.replace(/\\/g, '/').replace(/^[/\\]+/, '').toLowerCase()));

  /** Probes exact path, JS/TS extensions, and `index.*` barrel variants case-insensitively. */
  const resolvePathCandidates = (basePath: string): string | null => {
    const clean = basePath.replace(/\\/g, '/').replace(/^[/\\]+/, '');
    const candidates = [
      clean,
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.js`,
      `${clean}.jsx`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.js`,
      `${clean}/index.jsx`,
    ];

    for (const cand of candidates) {
      const normCand = cand.toLowerCase();
      if (fileSet.has(normCand)) {
        // Return matching filename preserving original casing from context.files
        const match = files.find(f => f.replace(/\\/g, '/').replace(/^[/\\]+/, '').toLowerCase() === normCand);
        return match || cand;
      }
    }
    return null;
  };

  // 1. Handle Relative Imports (./ or ../)
  if (specifier.startsWith('.')) {
    const importerDirParts = importer.replace(/\\/g, '/').split('/').slice(0, -1);
    const specParts = specifier.split('/');

    for (const part of specParts) {
      if (part === '.') continue;
      if (part === '..') {
        importerDirParts.pop();
      } else {
        importerDirParts.push(part);
      }
    }

    const resolvedPath = importerDirParts.join('/');
    return resolvePathCandidates(resolvedPath);
  }

  // 2. Handle TypeScript Path Aliases (e.g. @/*)
  for (const [aliasPattern, targetPatterns] of Object.entries(paths)) {
    const prefix = aliasPattern.replace(/\*$/, '');
    if (specifier.startsWith(prefix)) {
      const remainder = specifier.slice(prefix.length);
      for (const targetPattern of targetPatterns) {
        const targetPrefix = targetPattern.replace(/\*$/, '').replace(/^\.\//, '');
        const targetPath = `${targetPrefix}${remainder}`;
        const resolved = resolvePathCandidates(targetPath);
        if (resolved) return resolved;
      }
    }
  }

  // 3. Fallback: Direct Resolution from Base URL
  if (baseUrl) {
    const cleanBase = baseUrl.replace(/^\.\//, '').replace(/^\//, '');
    const directPath = cleanBase && cleanBase !== '.' ? `${cleanBase}/${specifier}` : specifier;
    const resolved = resolvePathCandidates(directPath);
    if (resolved) return resolved;
  }

  // 4. Sibling-directory fallback for bare local asset references (e.g. style.css from public/index.html)
  if (!specifier.includes('/') && /\.[a-z0-9]+$/i.test(specifier)) {
    const importerDir = importer.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
    if (importerDir) {
      const siblingResolved = resolvePathCandidates(`${importerDir}/${specifier}`);
      if (siblingResolved) return siblingResolved;
    }
  }

  return null;
}
