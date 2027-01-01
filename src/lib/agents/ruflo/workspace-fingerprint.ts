/**
 * @fileoverview Deterministic workspace fingerprinting utility.
 * Computes a SHA-256 content hash over all non-control-plane project files in the VFS
 * so verification runs and repair cycles can detect workspace mutations accurately.
 */
import { listProjectVirtualFileRecords } from './vfs';
import { createContentHash } from './contracts/fingerprints';
import { normalizeProjectPath } from './workspace-policy';

/**
 * Computes a canonical SHA-256 fingerprint across all project VFS files for a conversation.
 * Excludes control-plane pipeline artifacts and normalizes paths prior to hashing.
 */
export async function computeWorkspaceFingerprint(conversationId: string): Promise<string> {
  const projectRecords = await listProjectVirtualFileRecords(conversationId);
  return createContentHash(
    JSON.stringify(
      projectRecords.map((f) => ({
        path: normalizeProjectPath(f.filePath),
        content: f.content,
      }))
    )
  );
}
