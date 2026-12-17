import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

import {
  extractMarkdownSection,
  flattenMarkdownSections,
  parseMarkdownSections,
} from '../markdown.js';
import type { MarkdownRule, MarkdownSection } from '../markdown.js';
import { PLAYBOOK_SHAPE_CODE } from './codes.js';

/** A rule source citation: `(source: <where the rule came from>)`. */
const SOURCE_PATTERN = /\(source:\s*[^)]+\)/;

/** One bullet rule found inside a markdown section. */
export type PlaybookRule = MarkdownRule;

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
 * Parses markdown into flat sections by heading, collecting the bullet
 * rules and body lines under each heading. Built on the shared markdown
 * parser so the shape checker and the bundle reader share one heading
 * convention.
 *
 * @param text - Markdown text to parse.
 * @returns Sections in file order.
 */
export function parsePlaybookSections(text: string): PlaybookSection[] {
  return flattenMarkdownSections(parseMarkdownSections(text)).map((section) => ({
    title: section.title,
    level: section.level,
    line: section.line,
    rules: section.rules,
    bodyLines: section.bodyLines,
  }));
}

export { extractMarkdownSection };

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
 * Collects every section outside the playbook's `rubric` subtree, so
 * nested station rubric headings never count as playbook station groups.
 *
 * @param roots - Root sections of the playbook.
 * @returns Sections before the rubric subsection excluded.
 */
function collectRuleSections(roots: readonly MarkdownSection[]): MarkdownSection[] {
  const collected: MarkdownSection[] = [];
  const visit = (sections: readonly MarkdownSection[]): void => {
    for (const section of sections) {
      collected.push(section);
      if (section.title !== 'rubric') {
        visit(section.children);
      }
    }
  };
  visit(roots);
  return collected;
}

/**
 * Finds the playbook's `rubric` section anywhere in the heading tree.
 *
 * @param roots - Root sections of the playbook.
 * @returns The first `rubric` section, or undefined.
 */
function findRubricSection(roots: readonly MarkdownSection[]): MarkdownSection | undefined {
  return flattenMarkdownSections(roots).find((section) => section.title === 'rubric');
}

/**
 * Checks one playbook against the shape spec F-82/P11.14: rules grouped
 * under one heading per station on the format's station line (each
 * group holding at least one rule), a source citation on every station
 * rule, and one rubric section per station in either `rubric.md` or the
 * playbook `rubric` section. Every shape break is an error (`CR-E9638`)
 * and blocks the import; the demo playbooks carry citations and
 * per-station rubric sections so they import with zero findings.
 *
 * @param input - Playbook and rubric texts with their station line.
 * @returns Shape findings in file order.
 */
export function checkPlaybookShape(input: PlaybookShapeInput): Finding[] {
  const findings: Finding[] = [];
  const roots = parseMarkdownSections(input.playbookText);
  const sections = collectRuleSections(roots);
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
    findings.push(...checkStationSection(input, sections, station));
  }

  findings.push(...checkRubricShape(input, roots));
  return findings;
}

/**
 * Checks one station group in the playbook: present once, non-empty and
 * every rule carrying a source citation.
 *
 * @param input - Playbook shape input.
 * @param sections - Playbook sections outside the rubric subtree.
 * @param station - Station whose group is checked.
 * @returns Findings for this station.
 */
function checkStationSection(
  input: PlaybookShapeInput,
  sections: readonly MarkdownSection[],
  station: StationName,
): Finding[] {
  const matches = sections.filter((section) => section.title === station);
  const stationSection = matches[0];
  if (stationSection === undefined) {
    return [
      finding(PLAYBOOK_SHAPE_CODE, {
        message: `The playbook for ${input.label} has no '${station}' section.`,
        hint: `Add a '## ${station}' section with at least one rule to ${input.playbookPath}.`,
        location: { file: input.playbookPath },
        data: { station },
      }),
    ];
  }
  const findings: Finding[] = [];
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
    return findings;
  }
  for (const rule of stationSection.rules) {
    if (!SOURCE_PATTERN.test(rule.text)) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The ${input.label} playbook rule '${rule.text}' has no source.`,
          hint: `End the rule with (source: <where it came from>) in ${input.playbookPath}:${String(rule.line)}.`,
          location: { file: input.playbookPath, line: rule.line },
          data: { station, rule: rule.text },
        }),
      );
    }
  }
  return findings;
}

/**
 * Checks that every station on the line has one non-empty rubric section,
 * in both `rubric.md` (when present) and the playbook `rubric` section
 * (when present). The playbook rubric entries are nested headings under
 * `## rubric`; a shared bullet list no longer satisfies the shape.
 *
 * @param input - Playbook shape input.
 * @param roots - Root sections of the playbook.
 * @returns Rubric findings (errors only).
 */
function checkRubricShape(input: PlaybookShapeInput, roots: MarkdownSection[]): Finding[] {
  const findings: Finding[] = [];
  const playbookRubric = findRubricSection(roots);
  if (input.rubricFromFile) {
    const rubricSections = flattenMarkdownSections(parseMarkdownSections(input.rubricText));
    findings.push(...checkRubricStations(input, rubricSections, input.rubricPath, 'rubric.md'));
    if (playbookRubric !== undefined) {
      findings.push(
        ...checkRubricStations(
          input,
          playbookRubric.children,
          input.playbookPath,
          `playbook 'rubric' section`,
        ),
      );
    }
    return findings;
  }
  if (playbookRubric === undefined) {
    return [
      finding(PLAYBOOK_SHAPE_CODE, {
        message: `The playbook for ${input.label} has no rubric: neither a rubric.md nor a 'rubric' section.`,
        hint: `Add a rubric.md with one section per station, or a '## rubric' section with a '### <station>' subsection per station, beside ${input.playbookPath}.`,
        location: { file: input.playbookPath },
        data: { format: input.label },
      }),
    ];
  }
  findings.push(
    ...checkRubricStations(
      input,
      playbookRubric.children,
      input.playbookPath,
      `playbook 'rubric' section`,
    ),
  );
  return findings;
}

/**
 * Checks one rubric source for a single non-empty section per station.
 *
 * @param input - Playbook shape input with station line and label.
 * @param sections - Candidate rubric sections from one rubric source.
 * @param filePath - File holding the rubric, for finding locations.
 * @param sourceName - Human name of the rubric source for messages.
 * @returns Findings for missing, duplicate and empty station sections.
 */
function checkRubricStations(
  input: PlaybookShapeInput,
  sections: readonly MarkdownSection[],
  filePath: string,
  sourceName: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const station of input.stations) {
    const matches = sections.filter((candidate) => candidate.title === station);
    const section = matches[0];
    if (section === undefined) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The ${sourceName} for ${input.label} has no '${station}' section.`,
          hint: `Add a '${sourceName === 'rubric.md' ? '##' : '###'} ${station}' section to ${filePath}.`,
          location: { file: filePath },
          data: { station },
        }),
      );
      continue;
    }
    if (matches.length > 1) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The ${sourceName} for ${input.label} repeats the '${station}' section.`,
          hint: `Merge the repeated '${station}' rubric sections in ${filePath} into one.`,
          location: { file: filePath, line: section.line },
          data: { station },
        }),
      );
      continue;
    }
    if (section.rules.length === 0 && section.bodyLines.length === 0) {
      findings.push(
        finding(PLAYBOOK_SHAPE_CODE, {
          message: `The '${station}' rubric section for ${input.label} is empty.`,
          hint: `Write what the judge checks at the '${station}' station in ${filePath}.`,
          location: { file: filePath, line: section.line },
          data: { station },
        }),
      );
    }
  }
  return findings;
}
