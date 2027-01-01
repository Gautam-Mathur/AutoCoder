/**
 * @fileoverview Virtual File System (VFS) backing store and disk-synchronization layer for Ruflo.
 * Persists project and control-plane files in Prisma (`VirtualFile`), enforces strict
 * path-traversal confinement and per-stage mutation authorization, serializes concurrent
 * file edits with in-memory locks, and mirrors workspace files to `projects/<conversationId>/`.
 */
import { prisma } from '../../db';
import * as path from 'path';
import * as fs from 'fs';
import { createContentHash } from './contracts/fingerprints';
import { WorkspaceManifest, WorkspaceFile } from './contracts/schemas/coder';
import {
  isControlPlaneArtifact,
  computeAuthorizedFileSet,
  AuthorizedFileSet,
  computeFileSetHash,
  loadAuthorizedFileSet,
  normalizeProjectPath,
  tryAutoGrantIntraModuleHelper,
} from './workspace-policy';

export { loadAuthorizedFileSet };

/**
 * Authorization context required when mutating VFS files (`write`, `diff`, `delete`).
 */
export interface FileMutationAuth {
  pipelineRunId: string;
  stageExecutionId?: string;
  stageName?: string;
  isSetupOperation?: boolean;
  allowControlPlane?: boolean;
  authorizedFileSet?: AuthorizedFileSet;
  allowedMutationPaths?: string[];
  allowTierAHelperGrant?: boolean;
  activeOwnerModule?: string;
}

/**
 * Validates that `conversationId` strictly matches the expected safe identifier pattern
 * (`[A-Za-z0-9_-]{8,128}`) to prevent path-injection or directory escape.
 */
export function assertValidConversationId(conversationId: string): void {
  if (
    typeof conversationId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(conversationId)
  ) {
    throw new Error('Security Exception: Invalid conversationId.');
  }
}

/**
 * Asserts that a file mutation operation (write, diff, delete) is strictly authorized.
 * Enforces:
 * 1. Path safety and directory traversal prevention.
 * 2. Control plane artifact immunity against direct code-generation mutations.
 * 3. Mandatory active pipelineRunId (conversation-wide fallback strictly forbidden).
 * 4. Verification that stageExecution belongs to the same conversation and pipelineRun (cross-run write prevention).
 * 5. Stage execution lifecycle validation (must be in RUNNING state; rejects stale authorization).
 * 6. Permitted stage verification (Coder/Debugger for code files; Setup/System/Coder for setup-managed files).
 * 7. Canonical authorized file set validation against accepted architecture/blueprint contracts.
 */
export async function assertAuthorizedFileMutation(
  conversationId: string,
  filePath: string,
  operation: 'write' | 'diff' | 'delete',
  auth?: FileMutationAuth
): Promise<void> {
  // 1. Path sanitization and directory traversal check
  const safePath = sanitizePath(filePath);
  const normPath = normalizeWorkspacePath(safePath);

  if (auth?.allowedMutationPaths) {
    const scopedPaths = new Set(
      auth.allowedMutationPaths.map((p) =>
        normalizeWorkspacePath(sanitizePath(p))
      )
    );
    if (!scopedPaths.has(normPath)) {
      throw new Error(
        `Authorization Exception: "${normPath}" is outside this invocation's allowedMutationPaths scope.`
      );
    }
  }

  // 2. Control plane artifact guard
  if (isControlPlaneArtifact(normPath)) {
    if (auth?.allowControlPlane === true) {
      if (!auth?.pipelineRunId || typeof auth.pipelineRunId !== 'string' || !auth.pipelineRunId.trim()) {
        throw new Error(
          `Authorization Exception: active pipelineRunId is mandatory for control-plane file mutation. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
        );
      }
      return;
    }
    throw new Error(
      `Authorization Exception: Cannot modify control-plane artifact "${normPath}". Direct mutation of control-plane artifacts by code-generation stages or tools is strictly forbidden.`
    );
  }

  // 3. Mandatory active pipelineRunId
  if (!auth || !auth.pipelineRunId || typeof auth.pipelineRunId !== 'string' || !auth.pipelineRunId.trim()) {
    throw new Error(
      `Authorization Exception: active pipelineRunId is mandatory for file mutation. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
    );
  }

  // 4. Mandatory stageExecutionId for project files
  if (!auth.stageExecutionId || typeof auth.stageExecutionId !== 'string' || !auth.stageExecutionId.trim()) {
    throw new Error(
      `Authorization Exception: active stageExecutionId is mandatory for project file mutation.`
    );
  }

  // 5. Verify stage execution identity in database
  const stageExec = await prisma.stageExecution.findUnique({
    where: { id: auth.stageExecutionId },
  });

  if (!stageExec) {
    throw new Error(`Authorization Exception: StageExecution "${auth.stageExecutionId}" not found.`);
  }

  if (stageExec.conversationId !== conversationId) {
    throw new Error(
      `Authorization Exception: Cross-conversation mutation rejected. StageExecution belongs to "${stageExec.conversationId}", not "${conversationId}".`
    );
  }

  if (stageExec.pipelineRunId !== auth.pipelineRunId) {
    throw new Error(
      `Authorization Exception: Cross-run mutation rejected. StageExecution belongs to pipelineRun "${stageExec.pipelineRunId}", not "${auth.pipelineRunId}".`
    );
  }

  if (stageExec.state !== 'RUNNING') {
    throw new Error(
      `Authorization Exception: Stale stage execution authorization. StageExecution "${auth.stageExecutionId}" is in state "${stageExec.state}", expected "RUNNING".`
    );
  }

  // 6. Permitted stage check
  const permittedStages = auth.isSetupOperation
    ? ['Setup', 'System', 'Coder']
    : ['Coder', 'Debugger'];

  if (!permittedStages.includes(stageExec.stageName)) {
    throw new Error(
      `Authorization Exception: Stage "${stageExec.stageName}" is not permitted to mutate workspace files.`
    );
  }

  // 7. Canonical authorized file set validation
  const authorized = auth.authorizedFileSet || (await loadAuthorizedFileSet(conversationId, auth.pipelineRunId));
  const lowerPath = normPath.toLowerCase();

  // Setup-managed file protection
  const setupManagedLower = new Set(
    (authorized.setupManagedFiles || []).map((f) => f.toLowerCase())
  );

  if (setupManagedLower.has(lowerPath)) {
    if (!auth.isSetupOperation && stageExec.stageName !== 'Setup' && stageExec.stageName !== 'System') {
      throw new Error(
        `Authorization Exception: File "${normPath}" is a setup-managed file and requires explicit setup authorization.`
      );
    }
  }

  // Project file authorization check
  const authorizedLower = new Set(authorized.authorizedFiles.map((f) => f.toLowerCase()));
  const coderAuthorizedLower = new Set(
    (authorized.coderAuthorizedFiles || authorized.authorizedFiles).map((f) => f.toLowerCase())
  );

  const effectiveSet = auth.isSetupOperation ? authorizedLower : coderAuthorizedLower;

  if (!effectiveSet.has(lowerPath)) {
    if (
      auth.allowTierAHelperGrant &&
      operation !== 'delete' &&
      !auth.isSetupOperation
    ) {
      const grant = tryAutoGrantIntraModuleHelper({
        conversationId,
        pipelineRunId: auth.pipelineRunId,
        stageName: stageExec.stageName,
        requestedPath: normPath,
        authorizedFileSet: authorized,
        activeOwnerModule: auth.activeOwnerModule,
      });
      if (grant.granted) {
        return;
      }
    }
    throw new Error(
      `Authorization Exception: File "${normPath}" is not in approved blueprint authorized file set for pipeline run "${auth.pipelineRunId}".`
    );
  }
}



// In-memory locks to serialize write/diff operations per file to prevent race conditions
const fileLocks = new Map<string, Promise<void>>();

/**
 * Acquires an exclusive lock for a specific file path within a conversation.
 * Returns a release function that must be called when the operation is complete.
 */
async function acquireLock(conversationId: string, filePath: string): Promise<() => void> {
  const lockKey = `${conversationId}:${filePath}`;
  let release!: () => void;
  const newLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  const currentLock = fileLocks.get(lockKey) || Promise.resolve();
  const chainedLock = currentLock.then(() => newLock);
  fileLocks.set(lockKey, chainedLock);
  await currentLock;
  return () => {
    release();
    if (fileLocks.get(lockKey) === chainedLock) {
      fileLocks.delete(lockKey);
    }
  };
}

/**
 * Resolves and verifies that the physical project directory under `projects/<conversationId>/`
 * does not escape the `projects/` root via symlinks or path manipulation.
 */
function resolveConfinedProjectDir(conversationId: string): string {
  assertValidConversationId(conversationId);
  const projectsRoot = path.resolve(process.cwd(), 'projects');
  const projectDir = path.resolve(projectsRoot, conversationId);
  if (fs.existsSync(projectDir)) {
    // Resolve symlinks on both root and target directory before enforcing prefix confinement
    const realRoot = fs.realpathSync(projectsRoot);
    const realProject = fs.realpathSync(projectDir);
    if (realProject !== realRoot && !realProject.startsWith(realRoot + path.sep)) {
      throw new Error('Security Exception: Project directory resolves outside workspace root.');
    }
  }
  return projectDir;
}

/**
 * Mirrors a single VFS file record to its confined physical path under `projects/<conversationId>/`.
 * Sanitizes corrupted UTF-8 meta charset sequences in HTML files and registers cleanup watchers.
 */
function mirrorVirtualFileToDisk(conversationId: string, safePath: string, content: string): void {
  const projectDir = resolveConfinedProjectDir(conversationId);
  const fullPath = path.join(projectDir, safePath);
  // Repair occasional LLM mojibake in HTML charset declarations before writing to disk
  const normalizedContent = safePath.endsWith('.html')
    ? content.replace(/UTF-[\u4e00-\u9fa5]8/g, 'UTF-8')
    : content;
  const written = safeWriteFileSync(fullPath, normalizedContent);
  if (!written) {
    throw new Error(`VFS disk mirror failed for "${safePath}": target path is obstructed.`);
  }
  if (typeof globalThis !== 'undefined') {
    import('./project-cleanup')
      .then(({ registerKnownProjectDir, ensureProjectsDeletionWatcher }) => {
        registerKnownProjectDir(conversationId);
        ensureProjectsDeletionWatcher();
      })
      .catch(() => {});
  }
}

/**
 * Safely writes a file to physical disk, creating parent directories and guarding against
 * directory-path collisions (`EISDIR`) where an existing folder shares the target file path.
 */
export function safeWriteFileSync(fullPath: string, content: string): boolean {
  try {
    const cleanFullPath = fullPath.replace(/\\/g, '/').replace(/\/+$/, '');
    
    // Guard 1: Do not attempt to write to an existing directory
    if (fs.existsSync(cleanFullPath) && fs.statSync(cleanFullPath).isDirectory()) {
      console.warn(`[VFS Guard] Skipped write operation to directory path: ${cleanFullPath}`);
      return false;
    }

    const dirName = path.dirname(cleanFullPath);
    if (!fs.existsSync(dirName)) {
      fs.mkdirSync(dirName, { recursive: true });
    }

    fs.writeFileSync(cleanFullPath, content, 'utf8');
    return true;
  } catch (err: any) {
    // Guard 2: Handle OS-level EISDIR race if a directory was created concurrently
    if (err.code === 'EISDIR') {
      console.warn(`[VFS Guard] EISDIR caught on ${fullPath}: target path is a directory.`);
      return false;
    }
    throw err;
  }
}

/**
 * Sanitizes a path to prevent directory traversal attacks (../) and absolute path manipulation.
 * Throws an error if the path is unsafe.
 */
export function sanitizePath(filePath: string): string {
  let cleanPath = filePath.replace(/\\/g, '/').trim();

  if (path.isAbsolute(cleanPath) || cleanPath.startsWith('/') || cleanPath.includes('..')) {
    throw new Error(`Security Exception: Invalid or unsafe file path traversal detected: "${filePath}"`);
  }

  cleanPath = path.normalize(cleanPath).replace(/\\/g, '/').replace(/\/+$/, '');

  if (cleanPath === '.' || cleanPath === '' || cleanPath === '..') {
    throw new Error(`Security Exception: Invalid file path: "${filePath}"`);
  }

  return cleanPath;
}

/** Callback invoked whenever a VFS file is created, patched, or deleted. */
export type VfsMutationListener = (conversationId: string, filePath: string) => void;
/** Registered in-process listeners notified on VFS mutations (e.g. cache invalidation). */
const vfsMutationListeners = new Set<VfsMutationListener>();

/**
 * Subscribes a listener to VFS mutation events and returns an unsubscribe handle.
 */
export function onVfsFileMutated(listener: VfsMutationListener): () => void {
  vfsMutationListeners.add(listener);
  return () => vfsMutationListeners.delete(listener);
}

/**
 * Broadcasts a VFS mutation event to all registered listeners, swallowing listener errors
 * so observer failures never interrupt workspace writes.
 */
function notifyVfsMutated(conversationId: string, filePath: string): void {
  for (const listener of vfsMutationListeners) {
    try {
      listener(conversationId, filePath);
    } catch {
      // Never block VFS mutation on listener error
    }
  }
}

/**
 * Reads a file from the virtual workspace.
 */
export async function readVirtualFile(
  conversationId: string,
  filePath: string
): Promise<string | null> {
  assertValidConversationId(conversationId);
  const safePath = sanitizePath(filePath);
  const record = await prisma.virtualFile.findUnique({
    where: {
      conversationId_filePath: {
        conversationId,
        filePath: safePath,
      },
    },
  });
  return record ? record.content : null;
}

/**
 * Section 10: Reads multiple VFS files in ONE single batched SQLite query (eliminates N+1 queries).
 */
export async function readVirtualFilesBatch(
  conversationId: string,
  filePaths: string[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!filePaths || filePaths.length === 0) return result;
  assertValidConversationId(conversationId);

  const safePairs: Array<{ requested: string; safePath: string }> = [];
  for (const fp of filePaths) {
    try {
      const safePath = sanitizePath(fp);
      safePairs.push({ requested: fp, safePath });
    } catch {
      // Ignore unsafe requested paths in batch read
    }
  }
  if (safePairs.length === 0) return result;

  const uniqueSafePaths = Array.from(new Set(safePairs.map((p) => p.safePath)));
  const rows = await prisma.virtualFile.findMany({
    where: {
      conversationId,
      filePath: { in: uniqueSafePaths },
    },
    select: { filePath: true, content: true },
  });

  const bySafe = new Map(rows.map((r) => [r.filePath, r.content]));
  for (const pair of safePairs) {
    const content = bySafe.get(pair.safePath);
    if (content !== undefined) {
      result.set(pair.requested, content);
      result.set(pair.safePath, content);
    }
  }
  return result;
}

/**
 * Writes or updates a file in the virtual workspace.
 * Uses an in-memory lock to prevent race conditions from concurrent write requests.
 */
export async function writeVirtualFile(
  conversationId: string,
  filePath: string,
  content: string,
  auth?: FileMutationAuth
): Promise<void> {
  assertValidConversationId(conversationId);
  const safePath = sanitizePath(filePath);
  await assertAuthorizedFileMutation(conversationId, safePath, 'write', auth);

  const release = await acquireLock(conversationId, safePath);

  try {
    await prisma.virtualFile.upsert({
      where: {
        conversationId_filePath: {
          conversationId,
          filePath: safePath,
        },
      },
      update: { content },
      create: { conversationId, filePath: safePath, content },
    });

    // Instant Physical Disk Sync (best-effort; flushVfsToDisk enforces strict parity before execution/export)
    try {
      mirrorVirtualFileToDisk(conversationId, safePath, content);
    } catch (diskErr) {
      console.error(`Failed instant disk write for ${safePath}:`, diskErr);
    }
    notifyVfsMutated(conversationId, safePath);
  } finally {
    release();
  }
}

/**
 * Returns a list of all file paths in the virtual workspace.
 */
export async function listVirtualFiles(conversationId: string): Promise<string[]> {
  assertValidConversationId(conversationId);
  const records = await prisma.virtualFile.findMany({
    where: { conversationId },
    select: { filePath: true },
    orderBy: { filePath: 'asc' },
  });
  return records.map((r) => r.filePath);
}

/**
 * Applies a targeted line-range replacement to a file in the virtual workspace.
 * Uses an in-memory lock to serialize modifications and avoid write conflicts.
 * Supports appending new content to the end of files.
 */
export async function applyDiff(
  conversationId: string,
  filePath: string,
  startLine: number,
  endLine: number,
  newContent: string,
  auth?: FileMutationAuth,
  expectedContentHash?: string
): Promise<void> {
  assertValidConversationId(conversationId);
  if (!Number.isSafeInteger(startLine) || startLine < 1) {
    throw new Error('applyDiff failed: startLine must be a positive 1-based integer.');
  }
  if (!Number.isSafeInteger(endLine) || endLine < 1) {
    throw new Error('applyDiff failed: endLine must be a positive 1-based integer.');
  }
  if (startLine > endLine) {
    throw new Error('applyDiff failed: startLine cannot be greater than endLine.');
  }
  if (typeof newContent !== 'string') {
    throw new Error('applyDiff failed: newContent must be a string.');
  }
  const safePath = sanitizePath(filePath);
  await assertAuthorizedFileMutation(conversationId, safePath, 'diff', auth);
  const release = await acquireLock(conversationId, safePath);

  try {
    const record = await prisma.virtualFile.findUnique({
      where: { conversationId_filePath: { conversationId, filePath: safePath } },
    });
    if (!record) {
      throw new Error(
        `applyDiff failed: File "${safePath}" does not exist in the virtual workspace.`
      );
    }
    const existing = record.content;
    const actualHash = createContentHash(existing);
    if (expectedContentHash !== undefined && actualHash !== expectedContentHash) {
      throw new Error(`applyDiff conflict: "${safePath}" changed after it was read. Read it again.`);
    }

    const lines = existing.split('\n');
    const startLineNum = startLine;
    const endLineNum = endLine;

    const isAppend = startLineNum === lines.length + 1 && endLineNum === startLineNum;
    if (startLineNum > lines.length + 1 || (!isAppend && endLineNum > lines.length)) {
      throw new Error(
        `applyDiff failed: range ${startLineNum}-${endLineNum} is outside the ${lines.length}-line file "${safePath}".`
      );
    }

    const start = startLineNum - 1;
    const end = Math.min(endLineNum - 1, lines.length - 1);

    if (start === lines.length) {
      // Append content to the end of the file
      lines.push(newContent);
    } else {
      // Replace existing line range
      lines.splice(start, end - start + 1, newContent);
    }

    const updatedContent = lines.join('\n');
    await prisma.virtualFile.update({
      where: {
        conversationId_filePath: {
          conversationId,
          filePath: safePath,
        },
      },
      data: { content: updatedContent },
    });

    // Instant Physical Disk Sync (best-effort; flushVfsToDisk enforces strict parity before execution/export)
    try {
      mirrorVirtualFileToDisk(conversationId, safePath, updatedContent);
    } catch (diskErr) {
      console.error(`Failed instant disk write for diff on ${safePath}:`, diskErr);
    }
    notifyVfsMutated(conversationId, safePath);
  } finally {
    release();
  }
}

/**
 * Report returned by {@link verifyVfsDiskParity} summarizing file-level synchronization
 * between the authoritative Prisma `VirtualFile` table and disk mirrors.
 */
export interface VfsDiskParityReport {
  inSync: boolean;
  checkedCount: number;
  missingOnDisk: string[];
  drifted: string[];
}

/**
 * Verifies SHA-256 content parity between authoritative VirtualFile DB rows
 * and the derived physical workspace under projects/<conversationId>/.
 */
export async function verifyVfsDiskParity(conversationId: string): Promise<VfsDiskParityReport> {
  const projectDir = resolveConfinedProjectDir(conversationId);
  const records = await prisma.virtualFile.findMany({
    where: { conversationId },
    orderBy: { filePath: 'asc' },
  });

  const missingOnDisk: string[] = [];
  const drifted: string[] = [];

  for (const record of records) {
    let safePath: string;
    try {
      safePath = sanitizePath(record.filePath);
    } catch {
      continue;
    }
    const fullPath = path.join(projectDir, safePath);
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      missingOnDisk.push(safePath);
      continue;
    }
    const diskContent = fs.readFileSync(fullPath, 'utf8');
    const expected = safePath.endsWith('.html')
      ? record.content.replace(/UTF-[\u4e00-\u9fa5]8/g, 'UTF-8')
      : record.content;
    if (createContentHash(diskContent) !== createContentHash(expected)) {
      drifted.push(safePath);
    }
  }

  return {
    inSync: missingOnDisk.length === 0 && drifted.length === 0,
    checkedCount: records.length,
    missingOnDisk,
    drifted,
  };
}

/**
 * Flushes all virtual workspace files for a conversation to the physical disk under projects/<conversationId>/
 * Used before launching a preview server or exporting a zip download archive.
 */
export async function flushVfsToDisk(conversationId: string): Promise<number> {
  resolveConfinedProjectDir(conversationId);
  const records = await prisma.virtualFile.findMany({
    where: { conversationId },
  });

  if (records.length === 0) return 0;

  for (const record of records) {
    let safePath: string;
    try {
      safePath = sanitizePath(record.filePath);
    } catch {
      // Skip invalid legacy paths cleanly
      continue;
    }
    mirrorVirtualFileToDisk(conversationId, safePath, record.content);
  }

  return records.length;
}

/**
 * Normalizes a workspace path to canonical POSIX relative form (forward slashes, no leading `./`).
 */
export function normalizeWorkspacePath(filePath: string): string {
  return filePath
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
    .trim();
}

/**
 * Resolves a requested file path against keys in a workspace file map using normalized comparison.
 * Throws if zero or multiple distinct keys collide after normalization.
 */
export function resolveUniqueWorkspacePath(
  fileMap: Map<string, string>,
  requested: string
): string {
  const normalized = normalizeWorkspacePath(requested);

  if (fileMap.has(normalized)) {
    return normalized;
  }

  const matches = [...fileMap.keys()].filter(
    (p) => normalizeWorkspacePath(p) === normalized
  );

  if (matches.length > 1) {
    throw new Error(`Ambiguous workspace path: ${requested}`);
  }

  if (matches.length === 1) {
    return matches[0];
  }

  throw new Error(`Workspace file not found: ${requested}`);
}

/**
 * Generates a schema v1.2.0 {@link WorkspaceManifest} from all non-control-plane VFS files
 * for a conversation, tagging language, role (`entry` | `schema` | `config` | `source`),
 * per-file SHA-256 content hashes, directories, and contract fileset hashes.
 */
export async function generateWorkspaceManifest(
  conversationId: string,
  stageExecutionId: string,
  authorized?: AuthorizedFileSet
): Promise<WorkspaceManifest> {
  const records = await prisma.virtualFile.findMany({
    where: { conversationId },
    orderBy: { filePath: 'asc' },
  });

  const projectRecords = records.filter(
    (r) => !isControlPlaneArtifact(normalizeWorkspacePath(r.filePath))
  );

  const files: WorkspaceFile[] = projectRecords.map((r) => {
    const p = normalizeWorkspacePath(r.filePath);
    const ext = path.extname(p).toLowerCase();
    let language = 'text';
    if (ext === '.ts' || ext === '.tsx') language = 'typescript';
    else if (ext === '.js' || ext === '.jsx') language = 'javascript';
    else if (ext === '.json') language = 'json';
    else if (ext === '.prisma') language = 'prisma';
    else if (ext === '.css') language = 'css';
    else if (ext === '.html') language = 'html';
    else if (ext === '.md') language = 'markdown';

    let role = 'source';
    if (
      /(?:^|\/)(index|app|main)\.(tsx?|jsx?|mjs|cjs)$/i.test(p) ||
      /(?:^|\/)src\/main\.(tsx?|jsx?)$/i.test(p) ||
      /(?:^|\/)app\/(?:page|layout)\.(tsx?|jsx?)$/i.test(p) ||
      /(?:^|\/)app\/api\/.+\/route\.(tsx?|jsx?)$/i.test(p) ||
      /(?:^|\/)server\/(?:app|server|index)\.(tsx?|jsx?)$/i.test(p)
    ) {
      role = 'entry';
    }
    if (p.endsWith('schema.prisma') || /\.sql$/i.test(p)) role = 'schema';
    if (
      p === 'package.json' ||
      /vite\.config\.(ts|js|mjs)/i.test(p) ||
      /next\.config\.(ts|js|mjs)/i.test(p) ||
      /tsconfig.*\.json/i.test(p) ||
      /tailwind\.config\.(ts|js|mjs|cjs)/i.test(p)
    ) {
      role = 'config';
    }

    return {
      path: p,
      hash: createContentHash(r.content),
      language,
      role,
    };
  });

  const dirsSet = new Set<string>();
  files.forEach((f) => {
    const parts = f.path.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if (cur && cur !== '.') {
        dirsSet.add(cur);
      }
    }
  });

  const entryPoints = files.filter((f) => f.role === 'entry').map((f) => f.path);
  const projectPaths = files.map((f) => f.path);
  const workspaceFileSetHash = computeFileSetHash(projectPaths);

  return {
    schemaVersion: '1.2.0',
    projectRoot: '.',
    files,
    directories: Array.from(dirsSet).sort(),
    entryPoints,
    generatedAt: new Date().toISOString(),
    sourceStageExecutionId: stageExecutionId,
    architectureFileSetHash: authorized?.architectureFileSetHash || workspaceFileSetHash,
    blueprintFileSetHash: authorized?.blueprintFileSetHash || workspaceFileSetHash,
    authorizedFileSetHash: authorized?.authorizedFileSetHash || workspaceFileSetHash,
    workspaceFileSetHash,
  };
}

/**
 * Deletes a file from the virtual workspace.
 * Requires mutation authorization and synchronizes deletion to disk.
 */
export async function deleteVirtualFile(
  conversationId: string,
  filePath: string,
  auth?: FileMutationAuth
): Promise<boolean> {
  assertValidConversationId(conversationId);
  const safePath = sanitizePath(filePath);
  await assertAuthorizedFileMutation(conversationId, safePath, 'delete', auth);

  const release = await acquireLock(conversationId, safePath);

  try {
    const existing = await prisma.virtualFile.findUnique({
      where: {
        conversationId_filePath: {
          conversationId,
          filePath: safePath,
        },
      },
    });

    if (!existing) {
      return false;
    }

    await prisma.virtualFile.delete({
      where: {
        conversationId_filePath: {
          conversationId,
          filePath: safePath,
        },
      },
    });

    // Instant Physical Disk Sync
    try {
      const projectDir = path.join(process.cwd(), 'projects', conversationId);
      const fullPath = path.join(projectDir, safePath);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
    } catch (diskErr) {
      console.error(`Failed instant disk delete for ${safePath}:`, diskErr);
    }
    notifyVfsMutated(conversationId, safePath);

    return true;
  } finally {
    release();
  }
}

/**
 * Convenience wrapper around {@link writeVirtualFile} that automatically infers
 * `isSetupOperation` from {@link AuthorizedFileSet.setupManagedFiles} when omitted.
 */
export async function writeAuthorizedProjectFile(params: {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  filePath: string;
  content: string;
  isSetupOperation?: boolean;
}): Promise<void> {
  const { conversationId, pipelineRunId, stageExecutionId, filePath, content, isSetupOperation } = params;
  let effectiveSetup = isSetupOperation;
  if (effectiveSetup === undefined) {
    try {
      const authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
      const norm = normalizeProjectPath(filePath).toLowerCase();
      effectiveSetup = (authorized.setupManagedFiles || []).some((sf) => sf.toLowerCase() === norm);
    } catch {
      effectiveSetup = false;
    }
  }
  await writeVirtualFile(conversationId, filePath, content, {
    pipelineRunId,
    stageExecutionId,
    isSetupOperation: effectiveSetup,
  });
}

/**
 * Convenience wrapper around {@link applyDiff} that automatically infers
 * `isSetupOperation` from {@link AuthorizedFileSet.setupManagedFiles} when omitted.
 */
export async function applyAuthorizedDiff(params: {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  filePath: string;
  startLine: number;
  endLine: number;
  newContent: string;
  isSetupOperation?: boolean;
  expectedContentHash?: string;
}): Promise<void> {
  const { conversationId, pipelineRunId, stageExecutionId, filePath, startLine, endLine, newContent, isSetupOperation, expectedContentHash } = params;
  let effectiveSetup = isSetupOperation;
  if (effectiveSetup === undefined) {
    try {
      const authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
      const norm = normalizeProjectPath(filePath).toLowerCase();
      effectiveSetup = (authorized.setupManagedFiles || []).some((sf) => sf.toLowerCase() === norm);
    } catch {
      effectiveSetup = false;
    }
  }
  await applyDiff(conversationId, filePath, startLine, endLine, newContent, {
    pipelineRunId,
    stageExecutionId,
    isSetupOperation: effectiveSetup,
  }, expectedContentHash);
}

/**
 * Convenience wrapper around {@link deleteVirtualFile} for authorized pipeline stage deletions.
 */
export async function deleteAuthorizedProjectFile(params: {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  filePath: string;
}): Promise<boolean> {
  const { conversationId, pipelineRunId, stageExecutionId, filePath } = params;
  return await deleteVirtualFile(conversationId, filePath, {
    pipelineRunId,
    stageExecutionId,
  });
}

/**
 * Returns all `VirtualFile` Prisma records for a conversation sorted alphabetically by `filePath`.
 */
export async function listAllVirtualFileRecords(conversationId: string) {
  return prisma.virtualFile.findMany({
    where: { conversationId },
    orderBy: { filePath: 'asc' },
  });
}

/**
 * Returns all non-control-plane `VirtualFile` records for a conversation (project source/config files only).
 */
export async function listProjectVirtualFileRecords(conversationId: string) {
  const records = await listAllVirtualFileRecords(conversationId);
  return records.filter((f) => !isControlPlaneArtifact(normalizeProjectPath(f.filePath)));
}
