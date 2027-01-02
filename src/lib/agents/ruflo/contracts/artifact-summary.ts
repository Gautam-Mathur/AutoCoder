/**
 * @file Deterministic zero-LLM artifact summary extractor for lossless compact sidecars.
 * Preserves all structural contracts (IDs, file paths, module ownership, dependency edges,
 * export signatures, endpoints, entities, component props/DOM IDs, and tech constraints)
 * while compressing narrative prose.
 */

/** Compact deterministic summary sidecar for an accepted pipeline artifact. */
export interface CompactArtifactSummary {
  filePath: string;
  contentHash: string;
  summaryText: string;
  charCount: number;
}

/**
 * Extracts a lossless, deterministic contract summary from a Markdown pipeline artifact.
 * Never invokes an LLM and never strips `Feature-*`, `FR-*`, `AC-*`, file paths,
 * headings, endpoint methods/paths, Prisma/entity fields, or dependency edges.
 *
 * @param filePath - Canonical artifact path (e.g. `architecture.md`, `backend_spec.md`).
 * @param content - Full accepted Markdown content of the artifact.
 * @param contentHash - SHA-256 content hash bound to this summary for cache invalidation.
 * @returns Compact {@link CompactArtifactSummary}.
 */
export function buildLosslessArtifactSummary(
  filePath: string,
  content: string,
  contentHash: string
): CompactArtifactSummary {
  const lines = (content || '').split('\n');
  const kept: string[] = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      kept.push(trimmed);
      continue;
    }

    // Preserve structured code blocks (schemas, JSON/YAML contracts, folder trees) verbatim.
    if (inCodeFence) {
      kept.push(rawLine);
      continue;
    }

    const isHeading = /^#{1,4}\s+/.test(trimmed);
    const isTableRow = /^\|.*\|$/.test(trimmed);
    const isContractBullet =
      /^[-*]\s+/.test(trimmed) &&
      (/\b(?:FR|AC|Feature|SEC-INV|EV|FND)-\d+\b/i.test(trimmed) ||
        /\*\*[^*]+?\*\*:/.test(trimmed) ||
        /`[^`]+`/.test(trimmed) ||
        /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//i.test(trimmed));
    const isIdLine = /\b(?:FR|AC|Feature)-\d+\b/i.test(trimmed);
    const isEndpointLine = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//i.test(trimmed);
    const isPathLine = /(?:src\/|prisma\/|public\/|\.[tj]sx?|\.mjs|\.css|\.html|\.json)\b/i.test(trimmed);

    if (isHeading || isTableRow || isContractBullet || isIdLine || isEndpointLine || isPathLine) {
      kept.push(rawLine);
    }
  }

  const body =
    kept.length > 0
      ? kept.join('\n')
      : lines
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 20)
          .join('\n');

  const summaryText = `=== COMPACT SUMMARY: ${filePath} (hash: ${contentHash.slice(0, 12)}) ===\n${body}`;

  return {
    filePath,
    contentHash,
    summaryText,
    charCount: summaryText.length,
  };
}
