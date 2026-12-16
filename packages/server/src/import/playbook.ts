import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import type { StationName } from '@cutroom/schema';

import { PLAYBOOK_RULE_SOURCE_CODE, PLAYBOOK_SHAPE_CODE } from './codes.js';

/** Heading pattern shared with the agent bundle reader (`agents/bundle.ts`). */
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Bullet rule inside a playbook section: `- rule`, `* rule` or `1. rule`. */
const RULE_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;

/** A rule source citation: `(source: <where the rule came from>)`. */
const SOURCE_PATTERN = /\(source:\s*[^)]+\)/;

/** One bullet rule found inside a markdown section. */
export interface PlaybookRule {
  /** Rule text after the bullet marker. */
  text: string;
  /** 1-based line number of the rule in its file. */
  line: number;
}

/** One markdown section of a playbook or rubric, by heading title. */
export interface PlaybookSection {
  /** Heading title, trimmed, without the closing hashes. */
  title: string;
  /** Heading level (number of `#` characters). */
  level: number;
  /** 1-based line number of the heading in its file. */
  line: number;
  /** Bullet rules below the heading, in file order. */
  rules: PlaybookRule[];
  /** Non-blank, non-rule body lines below the heading. */
  bodyLines: string[];
}

/**
 * Splits markdown into sections by heading, collecting the bullet rules
 * and body lines under each heading. Bullets before the first heading
 * belong to no section and are ignored here; the shape check reports
 * the groups it cannot find.
 *
 * @param text - Markdown text to split.
 * @returns Sections in file order.
 */
export function parsePlaybookSections(text: string): PlaybookSection[] {
  const sections: PlaybookSection[] = [];
  let current: PlaybookSection | undefined;
  const lines = text.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    const heading = HEADING_PATTERN.exec(line);
    if (heading !== null) {
      current = {
        title: (heading[2] ?? '').trim(),
        level: (heading[1] ?? '').length,
        line: lineIndex + 1,
        rules: [],
        bodyLines: [],
      };
      sections.push(current);
      continue;
    }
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
  return sections;
}

/**
 * Extracts the raw text of the section titled `title` (heading line plus
 * body, up to the next heading of the same or a higher level), mirroring
 * `playbookSectionFor` in the agent bundle reader but returning
 * undefined when the section is absent instead of the whole text.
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

/** Input of {@link checkPlaybookShape}. */
export interface PlaybookShapeInput {
  /** Format label for messages, such as `demo-fa/story`. */
  label: string;
  /** Station line the playbook must group its rules under. */
  stations: readonly StationName[];
  /** Full playbook text. */
  playbookText: string;
  /** Playbook file path, for finding locations. */
  playbookPath: string;
  /** Rubric text: `rubric.md` content, or the playbook `rubric` section. */
  rubricText: string;
  /** Whether the rubric came from a standalone `rubric.md` file. */
  rubricFromFile: boolean;
  /** Rubric file path, for finding locations. */
  rubricPath: string;
}

/**
 * Checks one playbook against the shape spec F-82/P11.14: rules grouped
 * under one heading per station on the format's station line (each
 * group holding at least one rule), a source citation on every rule,
 * and a rubric section per station. Structural breaks are errors
 * (`CR-E9638`) and block an import; a rule without a source is a
 * warning (`CR-W9638`) so the demo playbooks written before the shape
 * landed import cleanly of errors while P11.15 adds their citations.
 * A standalone `rubric.md` must carry a section per station; without
 * one, the playbook's single `rubric` section stands in, as the judge
 * reads the whole rubric text either way.
 *
 * @param input - Playbook and rubric texts with their station line.
 * @returns Shape findings in file order: errors first per station, then
 *   source warnings, then rubric findings.
 */
export function checkPlaybookShape(input: PlaybookShapeInput): Finding[] {
  const findings: Finding[] = [];
  const sections = parsePlaybookSections(input.playbookText);
  const stationSet = new Set<string>(input.stations);

  // Unknown level-2+ groups usually mean a mistyped station heading,
  // which would otherwise hide the missing section it replaced.
  for (const section of sections) {
    if (section.level >= 2 && section.title !== 'rubric' && !stationSet.has(section.title)) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The playbook for ${input.label} has a '${section.title}' section, which is not a station on its line (${input.stations.join(', ')}) or the rubric.`,
          hint: `Rename the '${section.title}' heading in ${input.playbookPath} to a station name, or remove the section.`,
          location: { file: input.playbookPath, line: section.line },
          data: { section: section.title },
        }),
      );
    }
  }

  for (const station of input.stations) {
    const matches = sections.filter((section) => section.title === station);
    const [stationSection] = matches;
    if (matches.length === 0 || stationSection === undefined) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The playbook for ${input.label} has no '${station}' section.`,
          hint: `Add a '## ${station}' section with at least one rule to ${input.playbookPath}.`,
          location: { file: input.playbookPath },
          data: { station },
        }),
      );
      continue;
    }
    if (matches.length > 1) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The playbook for ${input.label} repeats the '${station}' section.`,
          hint: `Merge the repeated '${station}' sections in ${input.playbookPath} into one.`,
          location: { file: input.playbookPath, line: stationSection.line },
          data: { station },
        }),
      );
    }
    if (stationSection.rules.length === 0) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The '${station}' section of the ${input.label} playbook holds no rules.`,
          hint: `Add at least one '- rule' line under the '${station}' heading in ${input.playbookPath}.`,
          location: { file: input.playbookPath, line: stationSection.line },
          data: { station },
        }),
      );
      continue;
    }
    for (const rule of stationSection.rules) {
      if (!SOURCE_PATTERN.test(rule.text)) {
        findings.push(
          finding(PLAYBOOK_RULE_SOURCE_CODE, {
            message: `The ${input.label} playbook rule '${rule.text}' has no source.`,
            hint: `End the rule with (source: <where it came from>) in ${input.playbookPath}:${String(rule.line)}.`,
            location: { file: input.playbookPath, line: rule.line },
            data: { station, rule: rule.text },
          }),
        );
      }
    }
  }

  findings.push(...checkRubricShape(input));
  return findings;
}

/**
 * Checks the rubric side of the shape: a standalone `rubric.md` needs a
 * section per station on the line; without one, the playbook must carry
 * a non-empty `rubric` section.
 *
 * @param input - Playbook shape input.
 * @returns Rubric findings (errors only).
 */
function checkRubricShape(input: PlaybookShapeInput): Finding[] {
  if (input.rubricFromFile) {
    const rubricSections = parsePlaybookSections(input.rubricText);
    const findings: Finding[] = [];
    for (const station of input.stations) {
      const section = rubricSections.find((candidate) => candidate.title === station);
      if (section === undefined) {
        findings.push(
          finding(PLAYBOOK_SHAPE_CODE, {
            message: `The rubric for ${input.label} has no '${station}' section.`,
            hint: `Add a '## ${station}' section to ${input.rubricPath}.`,
            location: { file: input.rubricPath },
            data: { station },
          }),
        );
      } else if (section.rules.length === 0 && section.bodyLines.length === 0) {
        findings.push(
          finding(PLAYBOOK_SHAPE_CODE, {
            message: `The '${station}' rubric section for ${input.label} is empty.`,
            hint: `Write what the judge checks at the '${station}' station in ${input.rubricPath}.`,
            location: { file: input.rubricPath, line: section.line },
            data: { station },
          }),
        );
      }
    }
    return findings;
  }

  const playbookSections = parsePlaybookSections(input.playbookText);
  const rubricSection = playbookSections.find((section) => section.title === 'rubric');
  if (rubricSection === undefined) {
    return [
      finding(PLAYBOOK_SHAPE_CODE, {
        message: `The playbook for ${input.label} has no rubric: neither a rubric.md nor a 'rubric' section.`,
        hint: `Add a rubric.md with one section per station, or a '## rubric' section, beside ${input.playbookPath}.`,
        location: { file: input.playbookPath },
        data: { format: input.label },
      }),
    ];
  }
  if (rubricSection.rules.length === 0 && rubricSection.bodyLines.length === 0) {
    return [
      finding(PLAYBOOK_SHAPE_CODE, {
        message: `The 'rubric' section of the ${input.label} playbook is empty.`,
        hint: `Write what the judge checks in the 'rubric' section of ${input.playbookPath}.`,
        location: { file: input.playbookPath, line: rubricSection.line },
        data: { format: input.label },
      }),
    ];
  }
  return [];
}
