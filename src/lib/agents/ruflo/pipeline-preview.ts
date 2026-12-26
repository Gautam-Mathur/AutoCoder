import fs from 'fs';
import path from 'path';
import { flushVfsToDisk } from './vfs';
import type { PipelineEventCallback } from './pipeline-event-bus';

export interface PreviewProcessHandle {
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number | string) => boolean | void;
}

const globalPreviewState = global as unknown as {
  __autocoderPreviewProcesses?: Map<string, { proc: PreviewProcessHandle; port: number }>;
};

if (!globalPreviewState.__autocoderPreviewProcesses) {
  globalPreviewState.__autocoderPreviewProcesses = new Map<string, { proc: PreviewProcessHandle; port: number }>();
}

export const previewProcesses = globalPreviewState.__autocoderPreviewProcesses;

export function stopPreviewProcess(conversationId: string): void {
  const entry = previewProcesses.get(conversationId);
  if (!entry) return;
  previewProcesses.delete(conversationId);
  try {
    if (!entry.proc.killed) {
      entry.proc.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          if (!entry.proc.killed) entry.proc.kill('SIGKILL');
        } catch {}
      }, 1000);
      if (typeof (timer as any).unref === 'function') (timer as any).unref();
    }
  } catch {}
}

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
