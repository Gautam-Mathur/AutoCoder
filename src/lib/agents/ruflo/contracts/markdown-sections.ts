/**
 * @fileoverview Exact, line-based markdown heading utilities shared by every stage validator.
 *
 * Headings are matched as complete lines (never as substrings) and ignore fenced code blocks,
 * so prose such as `The section "### Components" should exist.` or comments inside code fences
 * can never satisfy or corrupt a heading check.
 */

/**
 * Escapes regular expression metacharacters in a literal heading string.
 */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits a markdown heading specifier into its `#` depth level (0 if unprefixed) and text.
 */
function parseHeading(heading: string): { level: number; text: string } {
  const match = heading.trim().match(/^(#{1,6})\s+(.*?)\s*$/);
  if (!match) {
    return { level: 0, text: heading.trim() };
  }
  return { level: match[1].length, text: match[2] };
}

/**
 * Compiles a line-anchored regex matching an exact markdown heading (preserving level when specified).
 */
function buildHeadingRegex(heading: string): RegExp {
  const { level, text } = parseHeading(heading);
  // Collapse internal whitespace runs so minor spacing differences still match the canonical heading.
  const escapedText = escapeRegex(text).replace(/\s+/g, '\\s+');
  if (level === 0) {
    return new RegExp(`^(?:#{1,6}\\s+)?${escapedText}\\s*$`);
  }
  return new RegExp(`^#{${level}}\\s+${escapedText}\\s*$`);
}

/**
 * Normalizes CRLF line endings to LF and splits content into individual lines.
 */
function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Counts occurrences of an exact markdown heading outside fenced code blocks (` ``` ` / `~~~`).
 */
export function countHeading(content: string, heading: string): number {
  const regex = buildHeadingRegex(heading);
  const lines = splitLines(content);
  let inFence = false;
  let count = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    // Toggle fence tracking so headings inside example code blocks are never counted.
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && regex.test(trimmed)) {
      count++;
    }
  }
  return count;
}

/**
 * Returns `true` when at least one matching heading line exists outside fenced code blocks.
 */
export function hasHeading(content: string, heading: string): boolean {
  return countHeading(content, heading) > 0;
}

/**
 * Extracts the body of the first exact heading line until the next `#`, `##`, or `###` heading line.
 */
export function extractRequiredSection(content: string, heading: string): string {
  const regex = buildHeadingRegex(heading);
  const lines = splitLines(content);
  let startIdx = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && regex.test(trimmed)) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return '';

  let endIdx = lines.length;
  inFence = false;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    // Stop at the next top-level, H2, or H3 heading outside code fences (H4+ subheadings stay inside).
    if (!inFence && /^#{1,3}\s+/.test(trimmed)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join('\n').trim();
}

/**
 * Returns validation errors for missing and duplicate required headings.
 */
export function validateRequiredHeadings(
  stageLabel: string,
  content: string,
  headings: readonly string[]
): string[] {
  const errors: string[] = [];
  for (const heading of headings) {
    const count = countHeading(content, heading);
    if (count === 0) {
      errors.push(`${stageLabel} candidate output must contain "${heading}".`);
    } else if (count > 1) {
      errors.push(`${stageLabel} candidate output contains duplicate "${heading}" sections.`);
    }
  }
  return errors;
}
