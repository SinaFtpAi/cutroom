/**
 * Playbook and rubric rule editing for proposal approval (P13.08). The
 * heading contract is identical to the station bundle extractor
 * `playbookSectionFor` in `@cutwright/server`: the same heading regex, an
 * exact trimmed station title (case-sensitive), the same section
 * boundaries where deeper subheadings stay inside, and the same fallback
 * of the whole document when no exact station heading exists.
 */

/** Heading pattern used by the station bundle extractor; trailing hashes are allowed. */
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** One matched markdown heading. */
interface HeadingMatch {
  /** Heading level, 1 for `#` through 6 for `######`. */
  level: number;
  /** Trimmed heading title exactly as the extractor compares it. */
  title: string;
}

/**
 * Matches one line as a markdown heading under the extractor contract.
 *
 * @param line - One line of playbook text.
 * @returns Level and trimmed title, or undefined when the line is not a heading.
 */
function matchHeading(line: string): HeadingMatch | undefined {
  const match = HEADING_PATTERN.exec(line);
  if (match === null) {
    return undefined;
  }
  return {
    level: (match[1] ?? '').length,
    title: (match[2] ?? '').trim(),
  };
}

/**
 * Finds the first heading whose trimmed title is exactly the station name.
 *
 * @param lines - Normalised playbook lines.
 * @param station - Station name to match exactly.
 * @returns Heading index and level, or undefined when no exact heading exists.
 */
function findStationHeading(
  lines: readonly string[],
  station: string,
): { headingIndex: number; level: number } | undefined {
  for (const [lineIndex, line] of lines.entries()) {
    const heading = matchHeading(line);
    if (heading?.title === station) {
      return { headingIndex: lineIndex, level: heading.level };
    }
  }
  return undefined;
}

/**
 * Finds where the station section ends: the next heading of the same or a
 * higher level, or the end of the document. Deeper subheadings stay inside.
 *
 * @param lines - Normalised playbook lines.
 * @param headingIndex - Index of the station heading line.
 * @param level - Heading level of the station heading.
 * @returns Exclusive end index of the station section.
 */
function stationSectionEnd(lines: readonly string[], headingIndex: number, level: number): number {
  for (let lineIndex = headingIndex + 1; lineIndex < lines.length; lineIndex += 1) {
    const heading = matchHeading(lines[lineIndex] ?? '');
    if (heading !== undefined && heading.level <= level) {
      return lineIndex;
    }
  }
  return lines.length;
}

/**
 * Formats a rule as one markdown bullet without double-prefixing it.
 *
 * @param rule - Rule text from the proposal change.
 * @returns The bullet line text.
 */
function ruleBullet(rule: string): string {
  const trimmed = rule.trim();
  return trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`;
}

/**
 * Inserts a bullet at the end of the station section, before any trailing
 * blank lines that belong to the gap before the next heading.
 *
 * @param lines - Mutable normalised playbook lines.
 * @param headingIndex - Index of the station heading line.
 * @param sectionEnd - Exclusive end index of the station section.
 * @param bullet - Bullet line to insert.
 */
function insertSectionBullet(
  lines: string[],
  headingIndex: number,
  sectionEnd: number,
  bullet: string,
): void {
  let insertAt = sectionEnd;
  while (insertAt > headingIndex + 1 && (lines[insertAt - 1] ?? '').trim() === '') {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, bullet);
}

/**
 * Appends a bullet at the end of the whole document, used for global
 * rules and for the extractor's whole-playbook fallback when no exact
 * station heading exists.
 *
 * @param normalized - Normalised document text.
 * @param bullet - Bullet line to append.
 * @returns The edited document with a trailing newline.
 */
function appendAtEnd(normalized: string, bullet: string): string {
  if (normalized.trim() === '') {
    return `${bullet}\n`;
  }
  return `${normalized.endsWith('\n') ? normalized : `${normalized}\n`}${bullet}\n`;
}

/**
 * Appends one rule bullet to a playbook or rubric. Without a station, or
 * when the document has no exact station heading, it goes at the end of
 * the whole document, matching `playbookSectionFor`'s whole-playbook
 * fallback. Under an exact station heading it goes inside that section.
 *
 * @param document - Current playbook or rubric text.
 * @param station - Station whose exact heading receives the rule, or undefined for a global rule.
 * @param rule - Rule text to add as a bullet.
 * @returns The edited document with a trailing newline.
 */
export function appendRule(document: string, station: string | undefined, rule: string): string {
  const normalized = document.replace(/\r\n?/gu, '\n');
  const bullet = ruleBullet(rule);
  if (station === undefined) {
    return appendAtEnd(normalized, bullet);
  }
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const heading = findStationHeading(lines, station);
  if (heading === undefined) {
    return appendAtEnd(normalized, bullet);
  }
  const sectionEnd = stationSectionEnd(lines, heading.headingIndex, heading.level);
  insertSectionBullet(lines, heading.headingIndex, sectionEnd, bullet);
  return `${lines.join('\n')}\n`;
}
