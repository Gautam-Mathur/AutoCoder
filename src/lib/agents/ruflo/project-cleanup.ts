/**
 * @module project-cleanup
 * Handles full-stack cleanup of conversation projects across RAM caches, SSD
 * agent memory, SSD cache shards, on-disk `projects/<id>/` directories, and
 * SQLite tables, plus filesystem watching for external folder deletions.
 */

import fs from 'fs';
import path from 'path';
import { prisma } from '../../db';
import { deleteConversationMemoryDir, resolveMemoryRootDir } from './memory-storage';
import { invalidateSsdCacheEntries } from './cache/ssd-cache-manager';
import { emitProjectPurged } from './project-cleanup-hooks';

/**
 * Strict allowlist pattern for safe conversation/project directory identifiers.
 */
const VALID_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Mutable singleton state for the `projects/` filesystem deletion watcher.
 */
interface ProjectWatcherState {
  watcher?: fs.FSWatcher;
  knownDirs: Set<string>;
  projectsRoot: string;
  debounceTimers: Map<string, NodeJS.Timeout>;
  inFlightPurges: Set<string>;
}

/**
 * Global singleton holder preserving watcher state across Next.js hot reloads.
 */
const globalCleanup = global as unknown as {
  __autocoderProjectWatcher?: ProjectWatcherState;
};

/**
 * Lazily initializes or rebinds the `ProjectWatcherState` singleton for `projectsRoot`.
 * Seeds `knownDirs` from existing valid subdirectories on disk.
 *
 * @param projectsRoot - Optional custom root path for generated projects.
 * @returns Active watcher state object.
 */
function getWatcherState(projectsRoot?: string): ProjectWatcherState {
  const root = path.resolve(projectsRoot || path.join(process.cwd(), 'projects'));
  if (!globalCleanup.__autocoderProjectWatcher || globalCleanup.__autocoderProjectWatcher.projectsRoot !== root) {
    if (globalCleanup.__autocoderProjectWatcher?.watcher) {
      try {
        globalCleanup.__autocoderProjectWatcher.watcher.close();
      } catch {}
    }
    const knownDirs = new Set<string>();
    try {
      if (fs.existsSync(root)) {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && VALID_ID_RE.test(entry.name)) {
            knownDirs.add(entry.name);
          }
        }
      }
    } catch {}
    globalCleanup.__autocoderProjectWatcher = {
      knownDirs,
      projectsRoot: root,
      debounceTimers: new Map(),
      inFlightPurges: new Set(),
    };
  }
  return globalCleanup.__autocoderProjectWatcher;
}

/**
 * Registers a conversation project directory as known so external deletion of that
 * directory will be detected by the watcher and trigger artifact cleanup.
 *
 * @param conversationId - Target conversation/project directory name.
 * @param projectsRoot - Optional custom `projects/` root path.
 */
export function registerKnownProjectDir(conversationId: string, projectsRoot?: string): void {
  if (!VALID_ID_RE.test(conversationId)) return;
  const state = getWatcherState(projectsRoot);
  state.knownDirs.add(conversationId);
  // Cancel any pending deletion purge if the directory was recreated immediately
  const pending = state.debounceTimers.get(conversationId);
  if (pending) {
    clearTimeout(pending);
    state.debounceTimers.delete(conversationId);
  }
}

/**
 * Summary of resources removed by `purgeConversationArtifactsAndCaches`.
 */
export interface PurgeResult {
  conversationId: string;
  deletedDbRows: number;
  deletedProjectDir: boolean;
  deletedMemoryDir: boolean;
  clearedRamCacheEntries: number;
}

/**
 * Completely purges all generated code, SSD memory, 5 GB SSD cache entries,
 * RAM context/continuity caches, and SQLite DB records (including non-FK tables)
 * for a given conversationId.
 *
 * @param conversationId - Target conversation identifier (validated against `VALID_ID_RE`).
 * @param options - Controls which storage layers to purge and optional custom root paths.
 * @returns Counts and flags describing the removed artifacts.
 */
export async function purgeConversationArtifactsAndCaches(
  conversationId: string,
  options?: {
    deleteDbRecord?: boolean;
    deleteDiskProjectDir?: boolean;
    abortActivePipeline?: boolean;
    projectsRootDir?: string;
    memoryRootDir?: string;
  }
): Promise<PurgeResult> {
  if (!VALID_ID_RE.test(conversationId)) {
    throw new Error(`Security Exception: Invalid conversationId "${conversationId}".`);
  }

  const state = getWatcherState(options?.projectsRootDir);
  state.knownDirs.delete(conversationId);
  const pendingTimer = state.debounceTimers.get(conversationId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    state.debounceTimers.delete(conversationId);
  }

  if (options?.abortActivePipeline !== false) {
    try {
      const { abortPipelineExecution } = await import('./pipeline-lifecycle');
      await abortPipelineExecution(conversationId).catch(() => {});
    } catch {}
  }

  // 1. Purge all RAM context & continuity caches immediately
  const clearedRamCacheEntries = emitProjectPurged(conversationId);

  // 2. Purge SSD agent memory dir + in-memory SSD index cache + _ssd_cache entries
  let deletedMemoryDir = false;
  try {
    const memRoot = options?.memoryRootDir ? path.resolve(options.memoryRootDir) : resolveMemoryRootDir();
    const convMemDir = path.join(memRoot, conversationId);
    deletedMemoryDir = fs.existsSync(convMemDir);
    if (options?.memoryRootDir) {
      if (deletedMemoryDir) fs.rmSync(convMemDir, { recursive: true, force: true });
      invalidateSsdCacheEntries({ conversationId, memoryRootDir: memRoot });
    } else {
      deleteConversationMemoryDir(conversationId);
    }
  } catch {}

  // 3. Purge generated code on disk (projects/<conversationId>/)
  let deletedProjectDir = false;
  if (options?.deleteDiskProjectDir !== false) {
    try {
      const projectsRoot = path.resolve(options?.projectsRootDir || path.join(process.cwd(), 'projects'));
      const projectDir = path.resolve(projectsRoot, conversationId);
      if (path.dirname(projectDir) === projectsRoot && fs.existsSync(projectDir)) {
        fs.rmSync(projectDir, { recursive: true, force: true });
        deletedProjectDir = true;
      }
    } catch {}
  }

  // 4. Purge all SQLite tables scoped to conversationId (including non-FK tables without cascade)
  let deletedDbRows = 0;
  if (options?.deleteDbRecord !== false) {
    const nonFkModels = [
      () => prisma.virtualFile.deleteMany({ where: { conversationId } }),
      () => prisma.workspaceFileActivity.deleteMany({ where: { conversationId } }),
      () => prisma.artifactRevision.deleteMany({ where: { conversationId } }),
      () => prisma.requirementTraceItem.deleteMany({ where: { conversationId } }),
      () => prisma.canonicalArtifactEntry.deleteMany({ where: { conversationId } }),
      () => prisma.validationFindingRecord.deleteMany({ where: { conversationId } }),
      () => prisma.repairPacketRecord.deleteMany({ where: { conversationId } }),
      () => prisma.conversation.deleteMany({ where: { id: conversationId } }),
    ];

    for (const del of nonFkModels) {
      try {
        const res = await del();
        deletedDbRows += res?.count ?? 0;
      } catch {}
    }
  }

  return {
    conversationId,
    deletedDbRows,
    deletedProjectDir,
    deletedMemoryDir,
    clearedRamCacheEntries,
  };
}

/**
 * Reconciles orphaned old-run artifacts across SQLite non-FK tables, agent-memory/,
 * _ssd_cache, and optionally orphaned projects/<id>/ folders whose Conversation row
 * no longer exists in SQLite.
 *
 * @param options - Optional directory overrides and flag to also delete orphaned project folders.
 * @returns Counts of purged conversations, DB rows, memory dirs, and project dirs.
 */
export async function reconcileOrphanedProjectsAndCaches(options?: {
  projectsRootDir?: string;
  memoryRootDir?: string;
  purgeOrphanProjectDirs?: boolean;
}): Promise<{
  orphanedConversationsPurged: number;
  orphanedDbRowsDeleted: number;
  orphanedMemoryDirsDeleted: number;
  orphanedProjectDirsDeleted: number;
}> {
  const existing = await prisma.conversation.findMany({ select: { id: true } });
  const liveIds = new Set(existing.map((c) => c.id));

  let orphanedDbRowsDeleted = 0;
  let orphanedMemoryDirsDeleted = 0;
  let orphanedProjectDirsDeleted = 0;
  const orphanIds = new Set<string>();

  const whereNotIn =
    liveIds.size > 0 ? { conversationId: { notIn: Array.from(liveIds) } } : {};

  const orphanTables = [
    () => prisma.virtualFile.deleteMany({ where: whereNotIn }),
    () => prisma.workspaceFileActivity.deleteMany({ where: whereNotIn }),
    () => prisma.artifactRevision.deleteMany({ where: whereNotIn }),
    () => prisma.requirementTraceItem.deleteMany({ where: whereNotIn }),
    () => prisma.canonicalArtifactEntry.deleteMany({ where: whereNotIn }),
    () => prisma.validationFindingRecord.deleteMany({ where: whereNotIn }),
    () => prisma.repairPacketRecord.deleteMany({ where: whereNotIn }),
  ];

  for (const del of orphanTables) {
    try {
      const res = await del();
      orphanedDbRowsDeleted += res?.count ?? 0;
    } catch {}
  }

  // Sweep orphaned agent-memory/<id> dirs
  try {
    const memRoot = options?.memoryRootDir ? path.resolve(options.memoryRootDir) : resolveMemoryRootDir();
    if (fs.existsSync(memRoot)) {
      for (const entry of fs.readdirSync(memRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === '_ssd_cache') continue;
        if (!liveIds.has(entry.name)) {
          orphanIds.add(entry.name);
          try {
            fs.rmSync(path.join(memRoot, entry.name), { recursive: true, force: true });
            orphanedMemoryDirsDeleted++;
          } catch {}
        }
      }
      // Sweep _ssd_cache entries for any non-existent conversationId
      invalidateSsdCacheEntries({
        memoryRootDir: memRoot,
        predicate: (meta) => Boolean(meta.conversationId && !liveIds.has(meta.conversationId)),
      });
    }
  } catch {}

  // Sweep orphaned projects/<id> dirs when requested
  if (options?.purgeOrphanProjectDirs) {
    try {
      const projectsRoot = path.resolve(options?.projectsRootDir || path.join(process.cwd(), 'projects'));
      if (fs.existsSync(projectsRoot)) {
        for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (!liveIds.has(entry.name)) {
            orphanIds.add(entry.name);
            try {
              fs.rmSync(path.join(projectsRoot, entry.name), { recursive: true, force: true });
              orphanedProjectDirsDeleted++;
            } catch {}
          }
        }
      }
    } catch {}
  }

  for (const id of orphanIds) {
    emitProjectPurged(id);
  }

  return {
    orphanedConversationsPurged: orphanIds.size,
    orphanedDbRowsDeleted,
    orphanedMemoryDirsDeleted,
    orphanedProjectDirsDeleted,
  };
}

/**
 * Watches projects/<conversationId>/ on disk so that the moment generated code is deleted
 * externally (e.g. rm -rf or file manager), its DB state, SSD memory, SSD cache, and RAM
 * context caches are purged immediately.
 *
 * @param options - Optional custom directories and `forceEnable` override for tests.
 * @returns Active `fs.FSWatcher` instance, or `null` if disabled or unavailable.
 */
export function ensureProjectsDeletionWatcher(options?: {
  projectsRootDir?: string;
  memoryRootDir?: string;
  forceEnable?: boolean;
}): fs.FSWatcher | null {
  if (!options?.forceEnable && process.env.AUTOCODER_DISABLE_PROJECT_WATCHER === 'true') {
    return null;
  }

  const projectsRoot = path.resolve(options?.projectsRootDir || path.join(process.cwd(), 'projects'));
  const state = getWatcherState(projectsRoot);
  if (state.watcher) return state.watcher;

  try {
    if (!fs.existsSync(projectsRoot)) {
      fs.mkdirSync(projectsRoot, { recursive: true });
    }

    const watcher = fs.watch(projectsRoot, (_eventType, filename) => {
      if (!filename) return;
      const entryName = path.basename(filename.toString());
      if (!VALID_ID_RE.test(entryName)) return;

      const fullDir = path.join(projectsRoot, entryName);
      if (fs.existsSync(fullDir)) {
        state.knownDirs.add(entryName);
        const existingTimer = state.debounceTimers.get(entryName);
        if (existingTimer) {
          clearTimeout(existingTimer);
          state.debounceTimers.delete(entryName);
        }
        return;
      }

      if (!state.knownDirs.has(entryName) || state.inFlightPurges.has(entryName)) {
        return;
      }

      const existingTimer = state.debounceTimers.get(entryName);
      if (existingTimer) clearTimeout(existingTimer);

      // Debounce rapid filesystem events (100ms) before confirming deletion and purging
      const timer = setTimeout(() => {
        state.debounceTimers.delete(entryName);
        if (fs.existsSync(fullDir) || state.inFlightPurges.has(entryName)) return;
        state.inFlightPurges.add(entryName);
        purgeConversationArtifactsAndCaches(entryName, {
          deleteDbRecord: true,
          deleteDiskProjectDir: false,
          abortActivePipeline: true,
          projectsRootDir: projectsRoot,
          memoryRootDir: options?.memoryRootDir,
        })
          .then((res) => {
            console.log(
              `[ProjectCleanup] Detected deletion of projects/${entryName}; purged DB rows=${res.deletedDbRows}, memoryDir=${res.deletedMemoryDir}, ramCaches=${res.clearedRamCacheEntries}.`
            );
          })
          .catch((err) => {
            console.warn(`[ProjectCleanup] Failed to purge deleted project ${entryName}:`, err);
          })
          .finally(() => {
            state.inFlightPurges.delete(entryName);
          });
      }, 100);
      timer.unref?.();
      state.debounceTimers.set(entryName, timer);
    });
    watcher.unref?.();
    state.watcher = watcher;
    return watcher;
  } catch (err) {
    console.warn('[ProjectCleanup] Could not start projects/ deletion watcher:', err);
    return null;
  }
}

/**
 * Stops the `projects/` deletion watcher and clears all pending debounce timers.
 */
export function stopProjectsDeletionWatcher(): void {
  const state = globalCleanup.__autocoderProjectWatcher;
  if (!state) return;
  for (const t of state.debounceTimers.values()) clearTimeout(t);
  state.debounceTimers.clear();
  if (state.watcher) {
    try {
      state.watcher.close();
    } catch {}
    state.watcher = undefined;
  }
}
