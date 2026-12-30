type ProjectPurgeListener = (conversationId: string) => number;

const globalHooks = global as unknown as {
  __autocoderProjectPurgeListeners?: Map<string, ProjectPurgeListener>;
};

if (!globalHooks.__autocoderProjectPurgeListeners) {
  globalHooks.__autocoderProjectPurgeListeners = new Map<string, ProjectPurgeListener>();
}

/**
 * Registers an idempotent cache/continuity invalidator invoked whenever a project/conversation
 * is purged or deleted from disk (breaks circular imports into runtime/context/continuity).
 */
export function registerProjectPurgeListener(id: string, listener: ProjectPurgeListener): void {
  globalHooks.__autocoderProjectPurgeListeners!.set(id, listener);
}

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
