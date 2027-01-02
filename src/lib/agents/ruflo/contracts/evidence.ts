/**
 * @fileoverview Deterministic workspace source-evidence indexing and prompt formatting.
 *
 * Computes workspace hashes from non-control-plane VirtualFile records and packages
 * authorized source files with stable `EV-NNN` IDs, SHA-256 digests, and line-numbered
 * excerpts for grounded Security and Reviewer audits.
 */
import { listAllVirtualFileRecords, listProjectVirtualFileRecords } from '../vfs';
import { createContentHash } from './fingerprints';
import { isControlPlaneArtifact, normalizeProjectPath } from '../workspace-policy';

/**
 * Single indexed workspace source file included in an audit evidence bundle.
 */
export interface SourceEvidenceItem {
  id: string;
  filePath: string;
  sha256: string;
  lineCount: number;
  byteLength: number;
  excerpt: string;
  /** True when only a windowed subset of lines fit within the evidence budget. */
  partial?: boolean;
}

/**
 * Complete deterministic snapshot of workspace source evidence bound to `workspaceHash`.
 */
export interface SourceEvidenceBundle {
  workspaceHash: string;
  generatedAt: string;
  fileCount: number;
  /** True when at least one file was windowed instead of included in full. */
  hasPartialExcerpts?: boolean;
  items: SourceEvidenceItem[];
}

/**
 * Computes a deterministic workspace fingerprint from non-control-plane VirtualFile records.
 */
export async function computeEvidenceWorkspaceHash(conversationId: string): Promise<string> {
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

/**
 * Formats a numbered head/tail window for an oversized evidence file so audit
 * stages always see explicit line ranges and know remaining lines require `read_file`.
 */
function buildWindowedEvidenceExcerpt(filePath: string, numberedLines: string[], maxChars: number): {
  excerpt: string;
  partial: boolean;
} {
  const joined = numberedLines.join('\n');
  if (joined.length <= maxChars) {
    return { excerpt: joined, partial: false };
  }

  const totalLines = numberedLines.length;
  const headBudget = Math.floor(maxChars * 0.65);
  const tailBudget = Math.max(160, maxChars - headBudget - 160);

  const head: string[] = [];
  let headChars = 0;
  for (let i = 0; i < numberedLines.length; i++) {
    if (headChars + numberedLines[i].length + 1 > headBudget && head.length > 0) break;
    head.push(numberedLines[i]);
    headChars += numberedLines[i].length + 1;
  }

  const tail: string[] = [];
  let tailChars = 0;
  for (let i = numberedLines.length - 1; i >= head.length; i--) {
    if (tailChars + numberedLines[i].length + 1 > tailBudget && tail.length > 0) break;
    tail.unshift(numberedLines[i]);
    tailChars += numberedLines[i].length + 1;
  }

  const tailStart = totalLines - tail.length + 1;
  const marker =
    tail.length > 0 && tailStart > head.length + 1
      ? `[WINDOWED: lines 1-${head.length} and ${tailStart}-${totalLines} of ${totalLines} for "${filePath}"; retrieve remaining lines with read_file]`
      : `[WINDOWED: lines 1-${head.length} of ${totalLines} for "${filePath}"; retrieve remaining lines with read_file]`;

  return {
    excerpt: tail.length > 0 ? `${head.join('\n')}\n\n${marker}\n\n${tail.join('\n')}` : `${head.join('\n')}\n\n${marker}`,
    partial: true,
  };
}

/**
 * Builds a deterministic source evidence bundle for Security and Reviewer stages.
 * Every authorized project file is indexed with a stable EV-NNN identifier, SHA-256 hash,
 * line count, and budget-aware windowed source excerpt prioritizing failing/flagged files.
 */
export async function buildWorkspaceEvidenceBundle(
  conversationId: string,
  authorizedFiles?: Iterable<string>,
  maxExcerptCharsPerFile: number = 4000,
  options?: {
    priorityFiles?: Iterable<string>;
    maxTotalChars?: number;
  }
): Promise<SourceEvidenceBundle> {
  const records = await listAllVirtualFileRecords(conversationId);

  const authorizedSet = authorizedFiles
    ? new Set(Array.from(authorizedFiles).map((f) => normalizeProjectPath(f)))
    : null;
  const prioritySet = options?.priorityFiles
    ? new Set(Array.from(options.priorityFiles).map((f) => normalizeProjectPath(f).toLowerCase()))
    : new Set<string>();

  // Exclude control-plane artifacts and unauthorized paths, then sort priority-first + lexicographically.
  const projectRecords = records
    .map((r) => ({
      normPath: normalizeProjectPath(r.filePath),
      content: r.content || '',
    }))
    .filter((r) => {
      if (isControlPlaneArtifact(r.normPath)) return false;
      if (authorizedSet && authorizedSet.size > 0 && !authorizedSet.has(r.normPath)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aPrio = prioritySet.has(a.normPath.toLowerCase()) ? 0 : 1;
      const bPrio = prioritySet.has(b.normPath.toLowerCase()) ? 0 : 1;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return a.normPath.localeCompare(b.normPath);
    });

  const workspaceHash = await computeEvidenceWorkspaceHash(conversationId);
  let remainingTotalChars = options?.maxTotalChars ?? Math.max(maxExcerptCharsPerFile * Math.max(1, projectRecords.length), 16000);
  let hasPartialExcerpts = false;

  const items: SourceEvidenceItem[] = projectRecords.map((rec, idx) => {
    const id = `EV-${String(idx + 1).padStart(3, '0')}`;
    const sha256 = createContentHash(rec.content);
    const lines = rec.content.split('\n');
    const numberedLines = lines.map((line, i) => `${i + 1}: ${line}`);

    const perFileAllowance = Math.min(maxExcerptCharsPerFile, Math.max(256, remainingTotalChars));
    const { excerpt, partial } = buildWindowedEvidenceExcerpt(rec.normPath, numberedLines, perFileAllowance);
    if (partial) hasPartialExcerpts = true;
    remainingTotalChars = Math.max(0, remainingTotalChars - excerpt.length);

    return {
      id,
      filePath: rec.normPath,
      sha256,
      lineCount: lines.length,
      byteLength: Buffer.byteLength(rec.content, 'utf8'),
      excerpt,
      partial,
    };
  });

  return {
    workspaceHash,
    generatedAt: new Date().toISOString(),
    fileCount: items.length,
    hasPartialExcerpts,
    items,
  };
}

/**
 * Formats a SourceEvidenceBundle into a deterministic markdown block for Security and Reviewer context.
 */
export function formatEvidenceBundleForPrompt(bundle: SourceEvidenceBundle): string {
  const header = [
    `=== DETERMINISTIC WORKSPACE SOURCE EVIDENCE (Workspace Hash: ${bundle.workspaceHash}) ===`,
    `Total Project Files: ${bundle.fileCount}${bundle.hasPartialExcerpts ? ' (contains PARTIAL windowed excerpts — do not claim full-file audit without read_file)' : ''}`,
    `Evidence Index:`,
    ...bundle.items.map(
      (item) => `- [${item.id}] \`${item.filePath}\` (lines: ${item.lineCount}, sha256: ${item.sha256.slice(0, 12)}${item.partial ? ', PARTIAL' : ''})`
    ),
    '',
  ].join('\n');

  const blocks = bundle.items.map(
    (item) =>
      `--- EVIDENCE [${item.id}] FILE: ${item.filePath} (sha256: ${item.sha256}${item.partial ? ', PARTIAL WINDOW' : ''}) ---\n${item.excerpt}`
  );

  return `${header}\n${blocks.join('\n\n')}`;
}
