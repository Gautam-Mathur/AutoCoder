/**
 * @module project-cleanup-hooks
 * Lightweight decoupled hook registry allowing RAM caches and continuity stores
 * to subscribe to project purge events without creating circular imports.
 */

/**
 * Callback invoked when a conversation project is purged; returns the count of cleared cache entries.
 */
type ProjectPurgeListener = (conversationId: string) => number;

/**
 * Global singleton registry storing idempotent purge listeners keyed by listener ID.
 */
const globalHooks = global as unknown as {
  __autocoderProjectPurgeListeners?: Map<string, ProjectPurgeListener>;
};

if (!globalHooks.__autocoderProjectPurgeListeners) {
  globalHooks.__autocoderProjectPurgeListeners = new Map<string, ProjectPurgeListener>();
}

/**
 * Registers an idempotent cache/continuity invalidator invoked whenever a project/conversation
 * is purged or deleted from disk (breaks circular imports into runtime/context/continuity).
 *
 * @param id - Stable listener identifier used to replace duplicate registrations across hot reloads.
 * @param listener - Callback returning the number of invalidated entries for `conversationId`.
 */
export function registerProjectPurgeListener(id: string, listener: ProjectPurgeListener): void {
  globalHooks.__autocoderProjectPurgeListeners!.set(id, listener);
}

/**
 * Invokes all registered purge listeners for `conversationId` in best-effort mode.
 *
 * @param conversationId - Target conversation identifier being purged.
 * @returns Total number of RAM cache/continuity entries cleared across all listeners.
 */
export function emitProjectPurged(conversationId: string): number {
  let cleared = 0;
  for (const listener of globalHooks.__autocoderProjectPurgeListeners!.values()) {
    try {
      cleared += listener(conversationId) || 0;
    } catch {
      // Best-effort cleanup across listeners
    }
  }
  return cleared;
}
