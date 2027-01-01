/**
 * @fileoverview Deterministic contract extractor that parses Markdown specification
 * documents (`plan.md`, `requirements.md`, `architecture.md`, `backend_spec.md`,
 * `ui_spec.md`, `schema.prisma`) into a canonical, SHA-256-hashed `ProjectContract`.
 */

import crypto from 'crypto';
import type {
  ProjectContract,
  ApiEndpointContract,
  ModelContract,
  ContractEvidence,
  ImplementationBoundary,
} from './contracts';
import { classifyAuthenticationScope } from './auth-scoping';

/**
 * Extracts the root npm package name (preserving `@scope/pkg` for scoped packages)
 * from an import specifier string.
 */
export function getPackageRoot(specifier: string): string {
  const clean = specifier.trim().replace(/[*`'"]/g, '');
  if (!clean) return '';
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0];
}

/**
 * Checks whether a specification text explicitly declares that no authentication is used.
 */
export function detectExplicitNoAuth(text: string): boolean {
  return [
    /(?:\*\*)?authentication(?:\*\*)?\s*:\s*(?:\*\*)?none\b/i,
    /(?:\*\*)?auth(?:\*\*)?\s*:\s*(?:\*\*)?none\b/i,
    /(?:\*\*)?authentication\s*\/\s*session(?:\*\*)?\s*:\s*(?:\*\*)?none\b/i,
    /(?:\*\*)?auth\s*\/\s*session(?:\*\*)?\s*:\s*(?:\*\*)?none\b/i,
    /(?:\*\*)?authentication\s*required(?:\*\*)?\s*:\s*(?:\*\*)?no\b/i,
    /(?:\*\*)?auth\s*required(?:\*\*)?\s*:\s*(?:\*\*)?no\b/i,
    /\bno\s+auth(?:entication)?\b/i,
    /\bwithout\s+auth(?:entication)?\b/i,
  ].some((pattern) => pattern.test(text));
}

/**
 * Detects positive authentication requirements after stripping negated auth clauses
 * (e.g., "does not require login").
 */
export function detectExplicitAuthRequired(text: string): boolean {
  // Strip negated auth clauses before scanning for positive auth keywords
  const stripped = text.replace(
    /\b(?:no|not|without|never|don't|do\s+not|doesn't|does\s+not)\s+(?:need\s+to\s+|require\s+)?(?:log\s*in|sign\s*in|auth(?:entication)?|jwt|oauth|session)[^\n.;]*/gi,
    ''
  );
  const patterns = [
    /authentication\s*:\s*(yes|required|enabled)\b/i,
    /auth\s*required\s*:\s*yes\b/i,
    /authentication\s+required\b/i,
    /authmiddleware\b/i,
    /\bbearer\b/i,
    /\bjwt\b/i,
    /\b(session|cookie|token|jwt)-?based\s+auth(?:entication)?\b/i,
    /\bsession\s+auth(?:entication)?\b/i,
    /\bauthenticated\s+session\b/i,
    /\bexpress-session\b/i,
    /\bnext-auth\b/i,
    /\bpassport\b/i,
    /\buser\s+authentication\b|\bauthenticated\s+users?\b/i,
    /\baccess[_\s]+token\b|\brefresh[_\s]+token\b/i,
    /\boauth2?\b/i,
    /\brole-based\s+access\b/i,
    /\brbac\b/i,
    /\bauth(?:entication)?\s*:\s*(?:required|jwt|session|yes|true)\b/i,
    /\blog\s*in\b|\blogged\s+in\b|\bsign\s*in\b|\bsigned\s+in\b/i,
  ];
  return patterns.some((pattern) => pattern.test(stripped));
}

/**
 * Adds implicit runtime/framework packages (`react`, `vite`, `prisma`, `express`)
 * required by the detected framework, ORM, and backend boundaries.
 */
export function inferFrameworkDependencies(
  contract: Partial<ProjectContract> & {
    framework?: string;
    orm?: string;
    dependencies?: string[];
    implementationBoundaries?: ImplementationBoundary[];
  }
): string[] {
  const deps = new Set<string>(contract.dependencies || []);

  if (contract.framework === 'VITE_SPA' || contract.framework === 'REACT_WEBPACK_SPA') {
    deps.add('react');
    deps.add('react-dom');
  }

  if (contract.framework === 'VITE_SPA') {
    deps.add('vite');
  }

  if (contract.orm === 'prisma') {
    deps.add('prisma');
    deps.add('@prisma/client');
  }

  const backendBoundary = contract.implementationBoundaries?.find((b) => b.kind === 'backend' || b.runtime === 'express');
  if (backendBoundary?.runtime === 'express' || contract.implementationBoundaries?.some((b) => b.runtime === 'express')) {
    deps.add('express');
  }

  return Array.from(deps);
}

/**
 * Deterministically extracts a unified ProjectContract from Markdown specification artifacts and project facts.
 */
export function extractProjectContract(specs: Record<string, string>): ProjectContract {
  const plan = specs['plan.md'] || '';
  const reqs = specs['requirements.md'] || '';
  const arch = specs['architecture.md'] || '';
  const backend = specs['backend_spec.md'] || '';
  const ui = specs['ui_spec.md'] || '';
  const prismaSchema = specs['prisma/schema.prisma'] || specs['schema.prisma'] || '';

  const combined = `${plan}\n${reqs}\n${arch}\n${backend}\n${ui}`;

  // 1. Detect Framework & Routing
  let framework: ProjectContract['framework'] = 'STATIC_HTML';
  if (/next\.js|nextjs|app router/i.test(combined)) {
    if (/pages router|pages\//i.test(arch) && !/app router|app\//i.test(arch)) {
      framework = 'NEXT_PAGES_ROUTER';
    } else {
      framework = 'NEXT_APP_ROUTER';
    }
  } else if (/vite/i.test(combined)) {
    framework = 'VITE_SPA';
  } else if (/react/i.test(combined) && /webpack/i.test(combined)) {
    framework = 'REACT_WEBPACK_SPA';
  }

  const routingStyle: ProjectContract['routing']['style'] =
    framework === 'NEXT_APP_ROUTER' ? 'app' : framework === 'NEXT_PAGES_ROUTER' ? 'pages' : 'static';

  // 2. Detect Language
  const language: ProjectContract['language'] = /typescript|\.tsx?|\.ts\b/i.test(combined) ? 'typescript' : 'javascript';

  // 3. Detect ORM & Database Engine
  const hasPrisma = /prisma/i.test(combined) || !!prismaSchema;
  const orm: ProjectContract['orm'] = hasPrisma ? 'prisma' : 'none';

  let database: ProjectContract['database'] = 'none';
  if (/provider\s*=\s*"postgresql"/i.test(prismaSchema) || /postgresql|postgres\b/i.test(combined)) {
    database = 'postgresql';
  } else if (/provider\s*=\s*"sqlite"/i.test(prismaSchema) || /\bsqlite\b/i.test(combined)) {
    database = 'sqlite';
  }

  // 4. Detect Authentication Requirements & Evidence Collection with Semantic Scoping
  const evidence: ContractEvidence[] = [];
  const specMap: Record<string, string> = {
    'plan.md': plan,
    'requirements.md': reqs,
    'architecture.md': arch,
    'backend_spec.md': backend,
    'ui_spec.md': ui,
  };

  for (const [source, text] of Object.entries(specMap)) {
    if (!text.trim()) continue;
    const scoped = classifyAuthenticationScope(text, source);
    if (scoped.scope === 'NONE') {
      evidence.push({ source, field: 'authentication', value: 'none' });
    } else if (scoped.scope === 'SERVER_AUTH_INFRASTRUCTURE') {
      evidence.push({ source, field: 'authentication', value: 'required' });
    } else if (scoped.scope === 'CLIENT_MOCK_AUTH' || scoped.scope === 'AUTH_UI') {
      evidence.push({ source, field: 'authentication', value: 'mock_or_ui' });
    }
  }

  const hasExplicitNoAuth = evidence.some((e) => e.field === 'authentication' && e.value === 'none');
  const hasServerAuth = evidence.some((e) => e.field === 'authentication' && e.value === 'required');
  const authRequired = hasServerAuth && !hasExplicitNoAuth;

  const mechanismMatch = combined.match(/auth\s*mechanism:\s*(.+)/i) || combined.match(/authentication:\s*(jwt|session|next-auth|clerk|oauth)/i);
  const mechanism = authRequired ? (mechanismMatch ? mechanismMatch[1].trim() : undefined) : undefined;

  // 5. Extract API Endpoints from backend_spec
  const apiEndpoints: ApiEndpointContract[] = [];
  const endpointRegex = /(GET|POST|PUT|DELETE|PATCH)\s+([\/\w\-:\.\{\}]+)/gi;
  let match: RegExpExecArray | null;

  while ((match = endpointRegex.exec(backend)) !== null) {
    const method = match[1].toUpperCase();
    const path = match[2].trim();
    const startIndex = match.index;
    const nextMatch = backend.slice(startIndex + match[0].length).search(/(GET|POST|PUT|DELETE|PATCH)\s+[\/\w\-:\.\{\}]+|###/i);
    const blockText = nextMatch !== -1 ? backend.slice(startIndex, startIndex + match[0].length + nextMatch) : backend.slice(startIndex);

    const hasExplicitAuthYes = /auth\s*required\s*:\s*(?:yes|true)|auth\s*:\s*true|\brequires\s+auth(?:entication)?\b/i.test(blockText);
    const hasExplicitAuthNo = /auth\s*required\s*:\s*(?:no|false)|auth\s*:\s*(?:false|none)|\bno\s+auth\s+required\b/i.test(blockText);

    const isAuth = (hasExplicitAuthYes || (authRequired && !hasExplicitAuthNo));

    if (!apiEndpoints.some((e) => e.method === method && e.path === path)) {
      apiEndpoints.push({
        method,
        path,
        authRequired: isAuth,
        source: 'backend_spec.md',
      });
    }
  }

  // 6. Extract Prisma Models from backend_spec or schema.prisma
  const models: ModelContract[] = [];
  const sourceSchemaText = prismaSchema || backend;
  const modelBlocks = sourceSchemaText.split(/model\s+([A-Za-z0-9_]+)\s*\{/gi);
  for (let i = 1; i < modelBlocks.length; i += 2) {
    const name = modelBlocks[i].trim();
    const body = modelBlocks[i + 1] ? modelBlocks[i + 1].split('}')[0] : '';
    const fields: Record<string, string> = {};

    const fieldLines = body.split('\n');
    for (const line of fieldLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('@@')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        fields[parts[0]] = parts[1];
      }
    }

    models.push({ name, fields });
  }

  // Fallback for markdown entity blocks if no explicit Prisma model blocks are defined
  if (models.length === 0 && backend) {
    const entityBlocks = backend.split(/\n\*\*([A-Za-z0-9_]+)\*\*/gi);
    for (let i = 1; i < entityBlocks.length; i += 2) {
      const name = entityBlocks[i].trim();
      const body = entityBlocks[i + 1] ? entityBlocks[i + 1].split(/\n\*\*/)[0] : '';
      const fields: Record<string, string> = {};
      const fieldMatches = body.matchAll(/-\s*([A-Za-z0-9_]+)\s*:\s*([^\s—\n]+)/gi);
      for (const fm of fieldMatches) {
        fields[fm[1]] = fm[2];
      }
      if (Object.keys(fields).length > 0) {
        models.push({ name, fields });
      }
    }
  }

  // 7. Extract Entry Points
  const entryPoints: string[] = [];
  const explicitFrontendEntry = arch.match(/Frontend Entry Point(?:\*\*)?:\s*([^\n]+)/i)?.[1]?.trim().replace(/[*`'"]/g, '');

  if (framework === 'NEXT_APP_ROUTER') {
    if (explicitFrontendEntry) {
      entryPoints.push(explicitFrontendEntry);
    } else if (/src\/app\/page\.(tsx|jsx|js|ts)/i.test(arch)) {
      entryPoints.push('src/app/page.tsx');
    } else {
      entryPoints.push('app/page.tsx');
    }
  } else if (framework === 'NEXT_PAGES_ROUTER') {
    if (explicitFrontendEntry) {
      entryPoints.push(explicitFrontendEntry);
    } else if (/src\/pages\/index\.(tsx|jsx|js|ts)/i.test(arch)) {
      entryPoints.push('src/pages/index.tsx');
    } else {
      entryPoints.push('pages/index.tsx');
    }
  } else if (framework === 'REACT_WEBPACK_SPA' || framework === 'VITE_SPA') {
    entryPoints.push(explicitFrontendEntry || 'src/pages/index.tsx');
  } else {
    entryPoints.push(explicitFrontendEntry || 'index.html');
  }

  const backendEntryPoints: string[] = [];
  const backendEntryMatch = arch.match(/Backend Entry Point[s]?(?:\*\*)?:\s*([^\n]+)/i);
  if (backendEntryMatch) {
    const rawVal = backendEntryMatch[1].trim().replace(/[*`'"]/g, '');
    if (rawVal && rawVal.toLowerCase() !== 'none') {
      const splitEntries = rawVal.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
      for (const e of splitEntries) {
        if (!backendEntryPoints.includes(e)) {
          backendEntryPoints.push(e);
        }
      }
    }
  }

  // 8. Extract Implementation Boundaries from Architecture
  const implementationBoundaries: ImplementationBoundary[] = [];
  const moduleSectionForBoundaries = (arch.match(/###\s*Modules[\s\S]*?(?=###\s*Conventions|###\s*Tech|###\s*Project|$)/i)?.[0] || arch)
    .replace(/###\s*Modules/i, '');
  const ownedMatches = moduleSectionForBoundaries.matchAll(/(?:\*\*|###)\s*\[?([^\*\#\]\n]+)\]?\s*(?:\*\*|\n)[\s\S]*?- Owned Files:\s*([^\n]+)/gi);
  for (const om of ownedMatches) {
    const moduleName = om[1].trim();
    if (moduleName.toLowerCase() === 'modules') continue;
    const files = om[2].split(/[,;]/).map((s) => s.trim().replace(/[*`'"]/g, '')).filter(Boolean);
    let kind: ImplementationBoundary['kind'] = 'shared';
    if (/frontend/i.test(moduleName)) kind = 'frontend';
    else if (/backend/i.test(moduleName)) kind = 'backend';
    else if (/database|db/i.test(moduleName)) kind = 'database';

    const entryMatch = arch.match(new RegExp(`${moduleName}[\\s\\S]*?Entry Point:\\s*([^\\n]+)`, 'i'));
    implementationBoundaries.push({
      id: moduleName.toLowerCase().replace(/\s+/g, '-'),
      kind,
      ownedFiles: files,
      entryPoint: entryMatch ? entryMatch[1].trim().replace(/[*`'"]/g, '') : undefined,
      runtime: kind === 'backend' && !framework.startsWith('NEXT_') && /express/i.test(combined) ? 'express' : undefined,
    });
  }

  // 9. Extract raw dependencies & integrations from specs
  const dependencies: string[] = [];
  const depMatches = combined.matchAll(/`([@a-z0-9\/-]+)`|[\-\*]\s+([@a-z0-9\/-]+)/gi);
  for (const match of depMatches) {
    const dep = (match[1] || match[2] || '').trim();
    if (dep && !dep.startsWith('.') && !dep.startsWith('/') && !dependencies.includes(dep)) {
      dependencies.push(dep);
    }
  }

  const integrations: string[] = [];
  if (/\bstripe\b/i.test(combined)) {
    integrations.push('stripe');
  }

  const normalizedDependencies = inferFrameworkDependencies({
    framework,
    orm,
    dependencies,
    implementationBoundaries,
  });

  const moduleSystem: 'ESM' | 'COMMONJS' =
    /import\s+.*from|export\s+/i.test(combined) || /ES6|ESM|module/i.test(combined) ? 'ESM' : 'COMMONJS';

  const hasNoBackendDeclaration =
    /###\s*No Backend Required/i.test(backend) ||
    /\bNo backend, database, or API endpoints are needed\b/i.test(backend);

  const rawContract = {
    framework,
    language,
    orm,
    database,
    hasNoBackendDeclaration,
    authentication: {
      required: authRequired,
      mechanism,
      evidence,
    },
    routing: {
      style: routingStyle,
    },
    moduleSystem,
    entryPoints,
    backendEntryPoints,
    apiEndpoints,
    models,
    dependencies: normalizedDependencies,
    integrations,
    implementationBoundaries,
  };

  const canonicalJson = JSON.stringify(rawContract, Object.keys(rawContract).sort());
  const contractHash = crypto.createHash('sha256').update(canonicalJson).digest('hex');

  return {
    ...rawContract,
    contractHash,
  };
}
