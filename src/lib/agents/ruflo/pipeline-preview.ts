/**
 * @module pipeline-preview
 * Manages tracked workspace preview process handles and prepares flushed project
 * files on disk for sandboxed Live Preview or Code Explorer inspection.
 */

import fs from 'fs';
import path from 'path';
import { flushVfsToDisk } from './vfs';
import type { PipelineEventCallback } from './pipeline-event-bus';

/**
 * Minimal handle interface representing a spawned preview child process.
 */
export interface PreviewProcessHandle {
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number | string) => boolean | void;
}

/**
 * Global singleton store preserving active preview process handles across hot reloads.
 */
const globalPreviewState = global as unknown as {
  __autocoderPreviewProcesses?: Map<string, { proc: PreviewProcessHandle; port: number }>;
};

if (!globalPreviewState.__autocoderPreviewProcesses) {
  globalPreviewState.__autocoderPreviewProcesses = new Map<string, { proc: PreviewProcessHandle; port: number }>();
}

/**
 * Registry mapping conversation IDs to active preview server process handles and ports.
 */
export const previewProcesses = globalPreviewState.__autocoderPreviewProcesses;

/**
 * Terminates any tracked preview process for `conversationId`, escalating from
 * `SIGTERM` to `SIGKILL` after 1 second if the process has not exited.
 *
 * @param conversationId - Target conversation identifier.
 */
export function stopPreviewProcess(conversationId: string): void {
  const entry = previewProcesses.get(conversationId);
  if (!entry) return;
  previewProcesses.delete(conversationId);
  try {
    if (!entry.proc.killed) {
      entry.proc.kill('SIGTERM');
      // Escalate to SIGKILL if the process ignores SIGTERM within 1s
      const timer = setTimeout(() => {
        try {
          if (!entry.proc.killed) entry.proc.kill('SIGKILL');
        } catch {}
      }, 1000);
      if (typeof (timer as any).unref === 'function') (timer as any).unref();
    }
  } catch {}
}

/**
 * Stops any stale preview process, flushes all VFS files to `projects/<conversationId>/`,
 * and emits a log message guiding the user to the sandboxed Live Preview or Code Explorer.
 *
 * @param conversationId - Target conversation identifier.
 * @param onEvent - Event callback used to report the disk flush summary.
 */
export async function launchVSCodePreview(conversationId: string, onEvent: PipelineEventCallback) {
  try {
    stopPreviewProcess(conversationId);
    const flushedCount = await flushVfsToDisk(conversationId);
    const projectPath = path.join(process.cwd(), 'projects', conversationId);
    if (!fs.existsSync(projectPath)) return;

    const hasIndexHtml = fs.existsSync(path.join(projectPath, 'index.html'));
    onEvent({
      type: 'AGENT_LOG',
      message: hasIndexHtml
        ? `✅ Flushed ${flushedCount} workspace file(s) to disk. Open the sandboxed Live Preview tab or Code Explorer to inspect the app safely without unsandboxed host execution.`
        : `✅ Flushed ${flushedCount} workspace file(s) to disk. Open the Code Explorer tab to inspect the generated files safely without unsandboxed host execution.`,
    });
  } catch (err: any) {
    console.error('Failed to prepare preview workspace:', err);
  }
}
