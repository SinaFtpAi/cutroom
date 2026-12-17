/** Heading pattern shared by playbook parsing and section extraction. */
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Bullet rule inside a markdown section: `- rule`, `* rule` or `1. rule`. */
const RULE_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;

/** One bullet rule found inside a markdown section. */
export interface MarkdownRule {
  /** Rule text after the bullet marker. */
  text: string;
  /** 1-based line number of the rule in its file. */
  line: number;
}

/** One heading-delimited markdown section with its nested subsections. */
export interface MarkdownSection {
  /** Heading title, trimmed, without the closing hashes. */
  title: string;
  /** Heading level (number of `#` characters). */
  level: number;
  /** 1-based line number of the heading in its file. */
  line: number;
  /** Bullet rules directly below the heading, in file order. */
  rules: MarkdownRule[];
  /** Non-blank, non-rule body lines directly below the heading. */
  bodyLines: string[];
  /** Subheadings nested below this heading, in file order. */
  children: MarkdownSection[];
}

/**
 * Splits markdown into a heading tree, collecting the bullet rules and
 * body lines directly under each heading. Bullets before the first
 * heading belong to no section and are ignored here; callers report the
 * groups they cannot find.
 *
 * @param text - Markdown text to split.
 * @returns Root sections in file order.
 */
export function parseMarkdownSections(text: string): MarkdownSection[] {
  const roots: MarkdownSection[] = [];
  const openSections: MarkdownSection[] = [];
  const lines = text.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    const heading = HEADING_PATTERN.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? '').length;
      while (
        openSections.length > 0 &&
        (openSections[openSections.length - 1]?.level ?? 0) >= level
      ) {
        openSections.pop();
      }
      const section: MarkdownSection = {
        title: (heading[2] ?? '').trim(),
        level,
        line: lineIndex + 1,
        rules: [],
        bodyLines: [],
        children: [],
      };
      const parent = openSections[openSections.length - 1];
      if (parent === undefined) {
        roots.push(section);
      } else {
        parent.children.push(section);
      }
      openSections.push(section);
      continue;
    }
    const current = openSections[openSections.length - 1];
    if (current === undefined) {
      continue;
    }
    const rule = RULE_PATTERN.exec(line);
    if (rule !== null) {
      current.rules.push({ text: (rule[1] ?? '').trim(), line: lineIndex + 1 });
    } else if (line.trim() !== '') {
      current.bodyLines.push(line.trim());
    }
  }
  return roots;
}

/**
 * Flattens a markdown section tree in document order, including nested
 * subsections.
 *
 * @param roots - Root sections from {@link parseMarkdownSections}.
 * @returns Every section in file order.
 */
export function flattenMarkdownSections(roots: readonly MarkdownSection[]): MarkdownSection[] {
  const flat: MarkdownSection[] = [];
  const visit = (sections: readonly MarkdownSection[]): void => {
    for (const section of sections) {
      flat.push(section);
      visit(section.children);
    }
  };
  visit(roots);
  return flat;
}

/**
 * Extracts the raw text of the first section titled `title` (heading
 * line plus body, up to the next heading of the same or a higher level).
 * Shared by the playbook shape checker, the importer and the agent
 * bundle reader so the heading convention cannot drift.
 *
 * @param text - Full markdown text.
 * @param title - Section heading title to extract.
 * @returns The section text with a trailing newline, or undefined.
 */
export function extractMarkdownSection(text: string, title: string): string | undefined {
  const lines = text.split('\n');
  let sectionStart = -1;
  let sectionLevel = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const heading = HEADING_PATTERN.exec(lines[lineIndex] ?? '');
    if (heading === null) {
      continue;
    }
    const headingLevel = (heading[1] ?? '').length;
    const headingTitle = (heading[2] ?? '').trim();
    if (sectionStart < 0) {
      if (headingTitle === title) {
        sectionStart = lineIndex;
        sectionLevel = headingLevel;
      }
    } else if (headingLevel <= sectionLevel) {
      const section = lines.slice(sectionStart, lineIndex).join('\n');
      return section.endsWith('\n') ? section : `${section}\n`;
    }
  }
  if (sectionStart < 0) {
    return undefined;
  }
  const section = lines.slice(sectionStart).join('\n');
  return section.endsWith('\n') ? section : `${section}\n`;
}
