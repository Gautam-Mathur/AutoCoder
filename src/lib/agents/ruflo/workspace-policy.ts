import { createHash } from 'crypto';
import * as path from 'path';
import {
  CanonicalArchitecture,
  parseCanonicalArchitecture,
} from './architecture-parser';
import {
  requiresModuleOwnership,
  classifyArchitectureFile,
} from './architecture-file-policy';
import { WorkspaceManifest } from './contracts/schemas/coder';
import { resolveModule } from './module-resolver';
import { registerProjectPurgeListener } from './project-cleanup-hooks';

export type WorkspaceFileClass = 'project' | 'pipeline-artifact';

export const CONTROL_PLANE_ARTIFACTS = [
  'plan.md',
  'requirements.md',
  'architecture.md',
  'backend_spec.md',
  'ui_spec.md',
  'blueprint.md',
  'test_report.md',
  'debug_report.md',
  'security_report.md',
  'review_report.md',
  'workspace.manifest.json',
  'architecture_drift_report.md',
] as const;

const CONTROL_PLANE_SET = new Set<string>(
  CONTROL_PLANE_ARTIFACTS.map((f) => f.toLowerCase())
);

export function normalizeProjectPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim();
}

export function isControlPlaneArtifact(filePath: string): boolean {
  const norm = normalizeProjectPath(filePath).toLowerCase();
  return CONTROL_PLANE_SET.has(norm) || CONTROL_PLANE_SET.has(norm.split('/').pop() || '');
}

export function classifyWorkspaceFile(filePath: string): WorkspaceFileClass {
  return isControlPlaneArtifact(filePath) ? 'pipeline-artifact' : 'project';
}

export function computeFileSetHash(files: string[] | Iterable<string>): string {
  const sorted = Array.from(files)
    .map(normalizeProjectPath)
    .filter(Boolean)
    .sort();
  const unique = Array.from(new Set(sorted));
  return createHash('sha256').update(JSON.stringify(unique)).digest('hex');
}

export interface ParsedBlueprintFile {
  path: string;
  ownerModule: string;
  dependencies: string[];
}

export interface ParsedBlueprint {
  files: ParsedBlueprintFile[];
  rawSections: Map<string, string>;
  parserErrors: string[];
}

export function parseBlueprintContract(blueprintContent: string): ParsedBlueprint {
  const parserErrors: string[] = [];
  const files: ParsedBlueprintFile[] = [];
  const rawSections = new Map<string, string>();

  if (!blueprintContent || !blueprintContent.trim()) {
    parserErrors.push('Blueprint Contract Error: blueprint.md is empty.');
    return { files, rawSections, parserErrors };
  }

  const lines = blueprintContent.replace(/\r\n/g, '\n').split('\n');
  const fileSectionIndices: { path: string; lineIndex: number }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const headerMatch = line.match(/^###\s*File:\s*(.*)$/i);
    if (headerMatch) {
      const pathPart = headerMatch[1]
        .trim()
        .replace(/[*`'"]/g, '')
        .split(/\s+[\(\[\{]/)[0]
        .trim();
      const normPath = normalizeProjectPath(pathPart);
      if (!normPath) {
        parserErrors.push(`Blueprint Parser Error: Invalid empty file path heading at line ${i + 1}.`);
      } else {
        fileSectionIndices.push({ path: normPath, lineIndex: i });
      }
    }
  }

  if (fileSectionIndices.length === 0) {
    parserErrors.push('Blueprint Contract Error: No "### File: <path>" sections found in blueprint.md.');
    return { files, rawSections, parserErrors };
  }

  for (let idx = 0; idx < fileSectionIndices.length; idx++) {
    const sec = fileSectionIndices[idx];
    const startLine = sec.lineIndex + 1;
    const nextSec = fileSectionIndices[idx + 1];
    const endLine = nextSec ? nextSec.lineIndex : lines.length;
    const secLines = lines.slice(startLine, endLine);

    let ownerModule = '';
    const dependencies: string[] = [];
    let collectingDependencies = false;

    const appendDependencies = (rawValue: string) => {
      const cleaned = rawValue.replace(/\s*\(.*?\)\s*/g, '').trim();
      if (!cleaned || /^none\b/i.test(cleaned)) return;

      dependencies.push(
        ...cleaned
          .split(/[,;]/)
          .map((value) => {
            const stripped = value
              .replace(/\s*\(.*?\)\s*/g, '')
              .trim()
              .replace(/[*`'"]/g, '')
              .trim();
            if (!stripped || /^none\b/i.test(stripped)) return '';
            // Preserve parent-relative (../) and alias (@/, ~/) prefixes; strip leading ./ and /
            return stripped.replace(/^\.\//, '').replace(/^\/+/, '').trim();
          })
          .filter(Boolean)
      );
    };

    for (const rawLine of secLines) {
      const line = rawLine.trim();
      const ownerMatch = line.match(/^(?:[-*]\s*)?(?:\*\*)?Owner Module(?:\*\*)?:\s*(.*)$/i);
      if (ownerMatch) {
        ownerModule = ownerMatch[1].trim().replace(/[*`'"]/g, '');
        collectingDependencies = false;
        continue;
      }

      const depMatch = line.match(/^(?:[-*]\s*)?(?:\*\*)?Dependencies(?:\*\*)?:\s*(.*)$/i);
      if (depMatch) {
        collectingDependencies = true;
        appendDependencies(depMatch[1]);
        continue;
      }

      if (!collectingDependencies) continue;
      if (!line) continue;

      // Check whether this line starts a new metadata field (including hyphenated headers like Implementation-Details)
      // BEFORE treating indented bullets as dependency continuations.
      if (/^\s*(?:[-*]\s*)?(?:\*\*)?[A-Za-z][\w -]*(?:\*\*)?:\s*/.test(rawLine)) {
        collectingDependencies = false;
        continue;
      }

      // Indented continuation bullets (1 or more leading spaces) belong to Dependencies.
      const continuationMatch = rawLine.match(/^\s+[-*]\s+(.+)$/);
      if (continuationMatch) {
        appendDependencies(continuationMatch[1]);
        continue;
      }

      // Any unindented non-bullet line ends the dependency block.
      if (!/^\s/.test(rawLine)) {
        collectingDependencies = false;
      }
    }

    const uniqueDependencies = Array.from(new Set(dependencies));
    dependencies.splice(0, dependencies.length, ...uniqueDependencies);

    if (!ownerModule) {
      parserErrors.push(`Blueprint Parser Error: File "${sec.path}" missing "- Owner Module:" metadata.`);
    }

    rawSections.set(sec.path, secLines.join('\n'));
    files.push({
      path: sec.path,
      ownerModule,
      dependencies,
    });
  }

  return { files, rawSections, parserErrors };
}

export function validateBlueprintAgainstArchitecture(
  architecture: CanonicalArchitecture,
  blueprint: ParsedBlueprint
): { valid: boolean; errors: string[] } {
  const errors: string[] = [...blueprint.parserErrors];

  const archFileMap = new Map<string, string | null>();
  const archFilesSet = new Set<string>();
  for (const f of architecture.files) {
    const norm = normalizeProjectPath(f.path);
    archFileMap.set(norm.toLowerCase(), f.ownerModule);
    archFilesSet.add(norm.toLowerCase());
  }

  const blueprintFileMap = new Map<string, ParsedBlueprintFile>();
  const seenBlueprint = new Set<string>();

  for (const bf of blueprint.files) {
    const lowerPath = bf.path.toLowerCase();
    if (seenBlueprint.has(lowerPath)) {
      errors.push(`Blueprint Contract Error: DUPLICATE_BLUEPRINT_FILE "${bf.path}".`);
    }
    seenBlueprint.add(lowerPath);
    blueprintFileMap.set(lowerPath, bf);

    if (!archFilesSet.has(lowerPath)) {
      errors.push(`Blueprint Contract Error: UNAUTHORIZED_BLUEPRINT_FILE "${bf.path}" is absent from architecture project files.`);
    } else {
      const expectedOwner = archFileMap.get(lowerPath);
      if (requiresModuleOwnership(bf.path)) {
        if (!bf.ownerModule) {
          errors.push(`Blueprint Contract Error: Missing owner module for implementation file "${bf.path}".`);
        } else if (expectedOwner && bf.ownerModule.toLowerCase() !== expectedOwner.toLowerCase()) {
          errors.push(
            `Blueprint Contract Error: Owner module mismatch for file "${bf.path}". Expected "${expectedOwner}", got "${bf.ownerModule}".`
          );
        }
      }
    }

    // Validate dependencies
    const archModuleContext = {
      files: architecture.files.map((f) => normalizeProjectPath(f.path)),
      baseUrl: '.',
      paths: {
        '@/*': ['./src/*', './*'],
        '~/*': ['./src/*', './*'],
      },
    };

    for (const dep of bf.dependencies) {
      const cleanedDep = dep.replace(/\s*\(.*?\)\s*/g, '').trim();
      const normDep = normalizeProjectPath(cleanedDep).toLowerCase();
      const isScopedNpmPackage =
        /^@[a-z0-9_.-]+\/[a-z0-9_.-]+/i.test(cleanedDep) &&
        !cleanedDep.startsWith('@/');
      const looksLikeLocalDep =
        !isScopedNpmPackage &&
        (cleanedDep.startsWith('.') ||
          cleanedDep.startsWith('@/') ||
          cleanedDep.startsWith('~/') ||
          cleanedDep.includes('/') ||
          /\.(?:tsx?|jsx?|css|scss|html|json|prisma|sql|mjs|cjs)$/i.test(cleanedDep));

      if (looksLikeLocalDep && !archFilesSet.has(normDep)) {
        const resolvedArchDep = resolveModule(bf.path, cleanedDep, archModuleContext);
        if (!resolvedArchDep || !archFilesSet.has(normalizeProjectPath(resolvedArchDep).toLowerCase())) {
          errors.push(
            `Blueprint Contract Error [ARCHITECTURE_REVISION_REQUIRED]: File "${bf.path}" references unknown file dependency "${dep}" absent from approved architecture.md.`
          );
        }
      }
    }
  }

  // Check that all required architecture files (where requiresModuleOwnership is true) are in blueprint
  for (const f of architecture.files) {
    const norm = normalizeProjectPath(f.path);
    if (requiresModuleOwnership(norm) && !seenBlueprint.has(norm.toLowerCase())) {
      errors.push(`Blueprint Contract Error: MISSING_FROM_BLUEPRINT mandatory file "${norm}".`);
    }
  }

  // Check entry points
  if (architecture.entryPoints.frontend) {
    const normFE = normalizeProjectPath(architecture.entryPoints.frontend).toLowerCase();
    if (!seenBlueprint.has(normFE)) {
      errors.push(`Blueprint Contract Error: Frontend entry point "${architecture.entryPoints.frontend}" is missing from blueprint.`);
    }
  }
  if (architecture.entryPoints.backend) {
    const normBE = normalizeProjectPath(architecture.entryPoints.backend).toLowerCase();
    if (!seenBlueprint.has(normBE)) {
      errors.push(`Blueprint Contract Error: Backend entry point "${architecture.entryPoints.backend}" is missing from blueprint.`);
    }
  }

  return { valid: errors.length === 0, errors };
}

export interface AuthorizedFileSet {
  architectureImplementationFiles: string[];
  architectureAllFiles: string[];
  blueprintFiles: string[];
  authorizedFiles: string[];
  requiredProjectFiles?: string[];
  coderAuthorizedFiles?: string[];
  setupManagedFiles?: string[];
  ownerByFile: Record<string, string>;
  entryPoints: { frontend: string | null; backend: string | null };
  architectureFileSetHash: string;
  blueprintFileSetHash: string;
  authorizedFileSetHash: string;
}

export function computeAuthorizedFileSet(
  architectureContent: string,
  blueprintContent: string
): { authorizedFileSet: AuthorizedFileSet | null; errors: string[] } {
  const { architecture, errors: archErrors } = parseCanonicalArchitecture(architectureContent);
  if (!architecture || archErrors.length > 0) {
    return { authorizedFileSet: null, errors: archErrors };
  }

  const blueprint = parseBlueprintContract(blueprintContent);
  const validation = validateBlueprintAgainstArchitecture(architecture, blueprint);
  if (!validation.valid) {
    return { authorizedFileSet: null, errors: validation.errors };
  }

  const architectureAllFiles = architecture.files.map((f) => normalizeProjectPath(f.path));
  const architectureImplementationFiles = architecture.files
    .filter((f) => requiresModuleOwnership(f.path))
    .map((f) => normalizeProjectPath(f.path));
  const blueprintFiles = blueprint.files.map((f) => normalizeProjectPath(f.path));
  const unownedArchFiles = architecture.files
    .filter((f) => !requiresModuleOwnership(f.path))
    .map((f) => normalizeProjectPath(f.path));
  const authorizedFiles = Array.from(new Set([...blueprintFiles, ...unownedArchFiles])).sort();

  const setupManagedFiles = architectureAllFiles.filter((f) => {
    const cls = classifyArchitectureFile(f);
    return (
      cls === 'static-asset' ||
      f.endsWith('package-lock.json') ||
      f.endsWith('pnpm-lock.yaml') ||
      f.endsWith('yarn.lock')
    );
  });

  const coderAuthorizedFiles = Array.from(
    new Set([...blueprintFiles, ...unownedArchFiles.filter((f) => !setupManagedFiles.includes(f))])
  ).sort();

  const requiredProjectFiles = Array.from(
    new Set([...architectureAllFiles, ...blueprintFiles])
  ).sort();

  const ownerByFile: Record<string, string> = {};
  for (const bf of blueprint.files) {
    const norm = normalizeProjectPath(bf.path);
    ownerByFile[norm] = bf.ownerModule;
  }
  for (const uf of unownedArchFiles) {
    if (!ownerByFile[uf]) {
      ownerByFile[uf] = 'Config/Schema';
    }
  }

  const architectureFileSetHash = computeFileSetHash(architectureAllFiles);
  const blueprintFileSetHash = computeFileSetHash(blueprintFiles);
  const authorizedFileSetHash = computeFileSetHash(authorizedFiles);

  return {
    authorizedFileSet: {
      architectureImplementationFiles,
      architectureAllFiles,
      blueprintFiles,
      authorizedFiles,
      requiredProjectFiles,
      coderAuthorizedFiles,
      setupManagedFiles,
      ownerByFile,
      entryPoints: architecture.entryPoints,
      architectureFileSetHash,
      blueprintFileSetHash,
      authorizedFileSetHash,
    },
    errors: [],
  };
}

export function validateWorkspaceManifest(params: {
  manifest: WorkspaceManifest;
  workspaceFiles: Map<string, string> | Record<string, string>;
  authorized: AuthorizedFileSet;
  expectedStageExecutionId?: string;
}): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const { manifest, workspaceFiles, authorized, expectedStageExecutionId } = params;

  if (!manifest) {
    return { valid: false, errors: ['Manifest validation failed: Manifest object is missing.'] };
  }

  const getFileContent = (p: string): string | undefined => {
    if (workspaceFiles instanceof Map) {
      return workspaceFiles.get(p);
    }
    return workspaceFiles[p];
  };

  // 1. Control plane check
  for (const mf of manifest.files || []) {
    const norm = normalizeProjectPath(mf.path);
    if (isControlPlaneArtifact(norm)) {
      errors.push(`Workspace Manifest Error: Control plane artifact "${norm}" found in workspace manifest files.`);
    }
  }

  // 2. Set equality with authorized files
  const manifestFilePaths = (manifest.files || []).map((f) => normalizeProjectPath(f.path)).sort();
  const authorizedSorted = [...authorized.authorizedFiles].sort();

  const manifestSet = new Set(manifestFilePaths);
  const authorizedSet = new Set(authorizedSorted);

  for (const f of authorizedSorted) {
    if (!manifestSet.has(f)) {
      errors.push(`Workspace Manifest Error: Authorized project file "${f}" is missing from workspace manifest.`);
    }
  }
  for (const f of manifestFilePaths) {
    if (!authorizedSet.has(f)) {
      errors.push(`Workspace Manifest Error: Manifest contains unauthorized file "${f}".`);
    }
  }

  // 3. Content hash matching
  for (const mf of manifest.files || []) {
    const norm = normalizeProjectPath(mf.path);
    const content = getFileContent(norm) ?? getFileContent(mf.path);
    if (content === undefined) {
      errors.push(`Workspace Manifest Error: Manifest lists file "${norm}" which is missing from virtual workspace.`);
    } else {
      const computedHash = createHash('sha256').update(content).digest('hex');
      if (mf.hash !== computedHash) {
        errors.push(`Workspace Manifest Error: Content hash mismatch for file "${norm}". Expected "${computedHash}", got "${mf.hash}".`);
      }
    }
  }

  // 4. Directory list check
  const expectedDirs = new Set<string>();
  for (const f of manifestFilePaths) {
    const parts = f.split('/');
    if (parts.length > 1) {
      parts.pop();
      let currentDir = '';
      for (const p of parts) {
        currentDir = currentDir ? `${currentDir}/${p}` : p;
        expectedDirs.add(currentDir);
      }
    }
  }
  const manifestDirs = new Set((manifest.directories || []).map(normalizeProjectPath));
  for (const d of expectedDirs) {
    if (!manifestDirs.has(d)) {
      errors.push(`Workspace Manifest Error: Missing expected directory "${d}" in manifest directories.`);
    }
  }

  // 5. Entry points check
  const manifestEntryPoints = (manifest.entryPoints || []).map(normalizeProjectPath);
  if (authorized.entryPoints.frontend) {
    const normFE = normalizeProjectPath(authorized.entryPoints.frontend);
    if (!manifestEntryPoints.includes(normFE)) {
      errors.push(`Workspace Manifest Error: Frontend entry point "${normFE}" missing from manifest entryPoints.`);
    }
  }
  if (authorized.entryPoints.backend) {
    const normBE = normalizeProjectPath(authorized.entryPoints.backend);
    if (!manifestEntryPoints.includes(normBE)) {
      errors.push(`Workspace Manifest Error: Backend entry point "${normBE}" missing from manifest entryPoints.`);
    }
  }

  // 6. Source stage execution ID check
  if (expectedStageExecutionId && manifest.sourceStageExecutionId !== expectedStageExecutionId) {
    errors.push(
      `Workspace Manifest Error: Stale sourceStageExecutionId "${manifest.sourceStageExecutionId}". Expected "${expectedStageExecutionId}".`
    );
  }

  // 7. Fileset hashes matching
  const computedArchitectureHash = computeFileSetHash(authorized.architectureAllFiles);
  const computedBlueprintHash = computeFileSetHash(authorized.blueprintFiles);
  const computedAuthorizedHash = computeFileSetHash(authorized.authorizedFiles);
  const computedWorkspaceHash = computeFileSetHash(manifestFilePaths);

  if (manifest.architectureFileSetHash && manifest.architectureFileSetHash !== computedArchitectureHash) {
    errors.push(`Workspace Manifest Error: architectureFileSetHash mismatch.`);
  }
  if (manifest.blueprintFileSetHash && manifest.blueprintFileSetHash !== computedBlueprintHash) {
    errors.push(`Workspace Manifest Error: blueprintFileSetHash mismatch.`);
  }
  if (manifest.authorizedFileSetHash && manifest.authorizedFileSetHash !== computedAuthorizedHash) {
    errors.push(`Workspace Manifest Error: authorizedFileSetHash mismatch.`);
  }
  if (manifest.workspaceFileSetHash && manifest.workspaceFileSetHash !== computedWorkspaceHash) {
    errors.push(`Workspace Manifest Error: workspaceFileSetHash mismatch.`);
  }

  return { valid: errors.length === 0, errors };
}

export function extractEmbeddedWorkspaceHash(stageName: string, content: string): string | null {
  if (!content) return null;

  const mdMatch = content.match(/###\s*Workspace Hash[\s\S]*?([a-f0-9]{64})/i);
  if (mdMatch) return mdMatch[1].toLowerCase();

  return null;
}

export const MAX_TIER_A_GRANTS_PER_RUN = 5;

export interface ScopeGrantAuditEntry {
  tier: 'TIER_A_INTRA_MODULE_HELPER' | 'TIER_B_ESCALATION_REQUIRED';
  conversationId: string;
  pipelineRunId: string;
  stageName: string;
  requestedPath: string;
  ownerModule: string | null;
  granted: boolean;
  reason: string;
  escalationType?:
    | 'CROSS_MODULE'
    | 'CONFIG_OR_DEPENDENCY'
    | 'API_OR_SCHEMA'
    | 'CONTROL_PLANE'
    | 'GRANT_CAP_EXCEEDED'
    | 'UNOWNED_PREFIX';
  timestamp: string;
}

const GENERIC_ROOT_DIRS = new Set([
  '.',
  '',
  'src',
  'app',
  'lib',
  'components',
  'pages',
  'utils',
  'server',
  'client',
]);

const PROTECTED_PATH_REGEX =
  /^(?:src\/)?(?:app\/api|pages\/api|api|routes?|prisma|db|schema|auth|middleware)\//i;
const PROTECTED_FILE_REGEX = /(?:^|\/)(?:route|middleware|schema)\.[a-z0-9]+$/i;

const globalScopeGrantStore = global as unknown as {
  __autocoderScopeGrants?: Map<string, ScopeGrantAuditEntry[]>;
  __autocoderScopeGrantPurgeHook?: boolean;
};

function getGrantStore(): Map<string, ScopeGrantAuditEntry[]> {
  if (!globalScopeGrantStore.__autocoderScopeGrants) {
    globalScopeGrantStore.__autocoderScopeGrants = new Map();
  }
  if (!globalScopeGrantStore.__autocoderScopeGrantPurgeHook) {
    globalScopeGrantStore.__autocoderScopeGrantPurgeHook = true;
    registerProjectPurgeListener('workspace-policy-scope-grants', (conversationId) => {
      let removed = 0;
      for (const k of Array.from(getGrantStore().keys())) {
        if (k.startsWith(`${conversationId}::`)) {
          if (getGrantStore().delete(k)) removed++;
        }
      }
      return removed;
    });
  }
  return globalScopeGrantStore.__autocoderScopeGrants;
}

export function getTierAGrantAuditLog(
  conversationId: string,
  pipelineRunId: string
): ScopeGrantAuditEntry[] {
  return [...(getGrantStore().get(`${conversationId}::${pipelineRunId}`) || [])];
}

export function clearTierAGrantAuditLog(): void {
  getGrantStore().clear();
}

function applyGrantedHelpersToFileSet(
  authorizedFileSet: AuthorizedFileSet,
  conversationId: string,
  pipelineRunId: string
): AuthorizedFileSet {
  const entries = getGrantStore().get(`${conversationId}::${pipelineRunId}`) || [];
  const granted = entries.filter((e) => e.granted);
  if (granted.length === 0) return authorizedFileSet;

  const authorizedFiles = new Set(authorizedFileSet.authorizedFiles);
  const coderAuthorizedFiles = new Set(
    authorizedFileSet.coderAuthorizedFiles || authorizedFileSet.authorizedFiles
  );
  const requiredProjectFiles = new Set(
    authorizedFileSet.requiredProjectFiles || authorizedFileSet.authorizedFiles
  );
  const ownerByFile = { ...authorizedFileSet.ownerByFile };

  for (const item of granted) {
    authorizedFiles.add(item.requestedPath);
    coderAuthorizedFiles.add(item.requestedPath);
    requiredProjectFiles.add(item.requestedPath);
    if (item.ownerModule) {
      ownerByFile[item.requestedPath] = item.ownerModule;
    }
  }

  return {
    ...authorizedFileSet,
    authorizedFiles: Array.from(authorizedFiles).sort(),
    coderAuthorizedFiles: Array.from(coderAuthorizedFiles).sort(),
    requiredProjectFiles: Array.from(requiredProjectFiles).sort(),
    ownerByFile,
  };
}

/**
 * Two-tier controlled scope expansion (Phase 6):
 * - Tier A: Bounded intra-module private helper grant inside an already-owned module directory
 *   ('implementation' files only; never config/schema/API/auth/control-plane; capped per run; audited).
 * - Tier B: Cross-module files, new dependencies, API routes, DB schemas, auth boundaries, or
 *   control-plane paths fail closed for explicit architectural escalation.
 */
export function tryAutoGrantIntraModuleHelper(params: {
  conversationId: string;
  pipelineRunId: string;
  stageName: string;
  requestedPath: string;
  authorizedFileSet: AuthorizedFileSet;
  activeOwnerModule?: string;
  maxGrantsPerRun?: number;
}): {
  granted: boolean;
  tier: 'TIER_A_INTRA_MODULE_HELPER' | 'TIER_B_ESCALATION_REQUIRED';
  ownerModule: string | null;
  reason: string;
  escalationType?: ScopeGrantAuditEntry['escalationType'];
} {
  const normPath = normalizeProjectPath(params.requestedPath);
  const key = `${params.conversationId}::${params.pipelineRunId}`;
  const store = getGrantStore();
  const existingLog = store.get(key) || [];
  const grantedEntries = existingLog.filter((e) => e.granted);

  const recordOutcome = (
    outcome: Omit<ScopeGrantAuditEntry, 'conversationId' | 'pipelineRunId' | 'stageName' | 'requestedPath' | 'timestamp'>
  ) => {
    const entry: ScopeGrantAuditEntry = {
      ...outcome,
      conversationId: params.conversationId,
      pipelineRunId: params.pipelineRunId,
      stageName: params.stageName,
      requestedPath: normPath,
      timestamp: new Date().toISOString(),
    };
    store.set(key, [...existingLog, entry]);
    return {
      granted: outcome.granted,
      tier: outcome.tier,
      ownerModule: outcome.ownerModule,
      reason: outcome.reason,
      escalationType: outcome.escalationType,
    };
  };

  if (isControlPlaneArtifact(normPath)) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'CONTROL_PLANE',
      reason: `Control-plane artifact "${normPath}" cannot be auto-granted.`,
    });
  }

  const fileClass = classifyArchitectureFile(normPath);
  if (
    fileClass === 'schema' ||
    PROTECTED_PATH_REGEX.test(normPath) ||
    PROTECTED_FILE_REGEX.test(normPath)
  ) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'API_OR_SCHEMA',
      reason: `Protected API/route/auth/schema path "${normPath}" requires Tier B architectural escalation.`,
    });
  }

  if (fileClass !== 'implementation') {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'CONFIG_OR_DEPENDENCY',
      reason: `File "${normPath}" is classified as "${fileClass}" (only "implementation" helpers qualify for Tier A auto-grant).`,
    });
  }

  const parentDir = path.posix.dirname(normPath);
  if (GENERIC_ROOT_DIRS.has(parentDir.toLowerCase())) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'UNOWNED_PREFIX',
      reason: `Directory "${parentDir}" is not a dedicated module subdirectory; cannot auto-grant "${normPath}".`,
    });
  }

  const prefix = `${parentDir.toLowerCase()}/`;
  const matchingOwners = new Set<string>();
  for (const [ownedPath, ownerModule] of Object.entries(params.authorizedFileSet.ownerByFile || {})) {
    const normOwned = normalizeProjectPath(ownedPath).toLowerCase();
    if (normOwned.startsWith(prefix) && ownerModule && ownerModule.trim()) {
      matchingOwners.add(ownerModule.trim());
    }
  }

  if (matchingOwners.size === 0) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'UNOWNED_PREFIX',
      reason: `No blueprint-owned sibling module files exist under "${prefix}"; requires Tier B escalation.`,
    });
  }

  if (matchingOwners.size > 1) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: null,
      granted: false,
      escalationType: 'CROSS_MODULE',
      reason: `Directory "${parentDir}" spans multiple modules (${Array.from(matchingOwners).join(', ')}); requires Tier B escalation.`,
    });
  }

  const soleOwner = Array.from(matchingOwners)[0];
  if (
    params.activeOwnerModule &&
    params.activeOwnerModule.trim().toLowerCase() !== soleOwner.toLowerCase()
  ) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: soleOwner,
      granted: false,
      escalationType: 'CROSS_MODULE',
      reason: `Active module "${params.activeOwnerModule}" cannot auto-grant helper inside module "${soleOwner}".`,
    });
  }

  const alreadyGranted = grantedEntries.find((e) => e.requestedPath === normPath);
  if (alreadyGranted) {
    return {
      granted: true,
      tier: 'TIER_A_INTRA_MODULE_HELPER',
      ownerModule: soleOwner,
      reason: `Tier A helper "${normPath}" already granted for module "${soleOwner}".`,
    };
  }

  const maxGrants = params.maxGrantsPerRun ?? MAX_TIER_A_GRANTS_PER_RUN;
  if (grantedEntries.length >= maxGrants) {
    return recordOutcome({
      tier: 'TIER_B_ESCALATION_REQUIRED',
      ownerModule: soleOwner,
      granted: false,
      escalationType: 'GRANT_CAP_EXCEEDED',
      reason: `Tier A helper auto-grant cap (${maxGrants}) reached for pipeline run "${params.pipelineRunId}".`,
    });
  }

  // Update the live fileSet copy so subsequent checks in this run see the granted helper
  if (!params.authorizedFileSet.authorizedFiles.includes(normPath)) {
    params.authorizedFileSet.authorizedFiles.push(normPath);
  }
  if (
    params.authorizedFileSet.coderAuthorizedFiles &&
    !params.authorizedFileSet.coderAuthorizedFiles.includes(normPath)
  ) {
    params.authorizedFileSet.coderAuthorizedFiles.push(normPath);
  }
  params.authorizedFileSet.ownerByFile[normPath] = soleOwner;

  return recordOutcome({
    tier: 'TIER_A_INTRA_MODULE_HELPER',
    ownerModule: soleOwner,
    granted: true,
    reason: `Tier A bounded intra-module helper auto-granted under "${parentDir}/" for owner "${soleOwner}".`,
  });
}

export async function loadAuthorizedFileSet(
  conversationId: string,
  pipelineRunId: string
): Promise<AuthorizedFileSet> {
  if (!pipelineRunId || typeof pipelineRunId !== 'string' || !pipelineRunId.trim()) {
    throw new Error(
      `Authorization Exception: active pipelineRunId is mandatory. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
    );
  }

  const { prisma } = await import('../../db');
  const whereBase = {
    conversationId,
    pipelineRunId,
    state: 'ACCEPTED',
  };

  const archArtifact = await prisma.artifactVersion.findFirst({
    where: {
      ...whereBase,
      filePath: 'architecture.md',
    },
    orderBy: { version: 'desc' },
  });

  if (!archArtifact) {
    throw new Error(`Authorization Exception: ACCEPTED architecture.md not found for conversation "${conversationId}" and run "${pipelineRunId}".`);
  }

  const blueprintArtifact = await prisma.artifactVersion.findFirst({
    where: {
      ...whereBase,
      filePath: 'blueprint.md',
    },
    orderBy: { version: 'desc' },
  });

  if (!blueprintArtifact) {
    throw new Error(`Authorization Exception: ACCEPTED blueprint.md not found for conversation "${conversationId}" and run "${pipelineRunId}".`);
  }

  const { authorizedFileSet, errors } = computeAuthorizedFileSet(
    archArtifact.content,
    blueprintArtifact.content
  );

  if (!authorizedFileSet || errors.length > 0) {
    throw new Error(`Authorization Exception: Failed to compute authorized file set: ${errors.join('; ')}`);
  }

  return applyGrantedHelpersToFileSet(authorizedFileSet, conversationId, pipelineRunId);
}
