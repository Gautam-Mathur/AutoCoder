/**
 * @fileoverview Markdown section extraction and Blueprint `Specs Required` parsing helpers.
 */

/**
 * Extracts a Markdown section starting at a heading matching `sectionName` up to the
 * next heading of the same or higher level.
 *
 * @param content - Full Markdown document content.
 * @param sectionName - Target heading title (plain text, escaped for regex matching).
 * @returns Trimmed section text including its heading, or empty string if not found.
 */
export function extractMdSection(content: string, sectionName: string): string {
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerMatch = content.match(new RegExp(`(#{1,4})\\s*${escaped}`, 'i'));
  if (!headerMatch || headerMatch.index === undefined) return '';

  const headingLevel = headerMatch[1].length;
  const startIdx = headerMatch.index;
  const rest = content.substring(startIdx + headerMatch[0].length);

  // Stop before the next heading at level <= headingLevel so nested subheadings stay included
  const endPattern = new RegExp(`\\n#{1,${headingLevel}}\\s+[^#]`);
  const nextHeading = rest.match(endPattern);

  if (nextHeading && nextHeading.index !== undefined) {
    return content.substring(startIdx, startIdx + headerMatch[0].length + nextHeading.index).trim();
  }
  return content.substring(startIdx).trim();
}

/**
 * Parses `**Specs Required**: file#section, ...` entries from a Blueprint file section.
 *
 * @param blueprintSection - Markdown block for a single file in `blueprint.md`.
 * @returns Array of `{ file, section }` spec pointers, excluding `None` or incomplete entries.
 */
export function parseSpecsRequired(blueprintSection: string): Array<{ file: string; section: string }> {
  const match = blueprintSection.match(/\*\*Specs Required\*\*:\s*(.+)/i);
  if (!match || match[1].trim().toLowerCase() === 'none') {
    return [];
  }

  return match[1]
    .split(',')
    .map((entry) => {
      const parts = entry.trim().split('#');
      const file = parts[0]?.trim() || '';
      const section = parts[1]?.trim() || '';
      return { file, section };
    })
    .filter((e) => e.file && e.section);
}
