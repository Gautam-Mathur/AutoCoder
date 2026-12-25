import { listProjectVirtualFileRecords } from './vfs';
import { createContentHash } from './contracts/fingerprints';
import { normalizeProjectPath } from './workspace-policy';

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
