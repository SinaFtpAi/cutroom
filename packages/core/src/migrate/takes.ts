import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { loadYaml } from '@cutroom/schema';

import { finding } from '../findings.js';
import type { Finding } from '../findings.js';
import type { MigrationReportEntry } from './cut.js';

/**
 * One take in the old take-picker format.
 */
export const OldTakeSchema = z.object({
  start: z.number(),
  end: z.number(),
  pick: z.boolean().optional(),
  note: z.string().optional(),
});

/**
 * One script line of the old take-picker format.
 */
export const OldTakesLineSchema = z.object({
  id: z.string().min(1),
  script: z.string(),
  optional: z.boolean().optional(),
  takes: z.array(OldTakeSchema),
});

/**
 * The old take-picker input (`takes.yaml`), the subset the migration reads.
 */
export const OldTakesSchema = z.object({
  title: z.string().optional(),
  key: z.string().optional(),
  port: z.number().optional(),
  source: z.string().optional(),
  proxy: z.string().optional(),
  transcript: z.string().optional(),
  handles: z.number().optional(),
  region_pad: z.number().optional(),
  intro: z.string().optional(),
  lines: z.array(OldTakesLineSchema).min(1),
});

/**
 * Inferred old takes document type.
 */
export type OldTakes = z.infer<typeof OldTakesSchema>;

/**
 * One saved pick from the old picks page (`choices.json`).
 */
export const OldChoiceSchema = z.object({
  choice: z.string(),
  take: z.number().optional(),
  start: z.number().optional(),
  end: z.number().optional(),
  note: z.string().optional(),
});

/**
 * The old picks save file (`choices.json`).
 */
export const OldChoicesSchema = z.object({
  lines: z.record(z.string(), OldChoiceSchema),
});

/**
 * One explicit take assignment in the edit's `takes.from` list, keyed by
 * script line id: the picked take's source span in seconds.
 */
export interface MigratedTakeAssignment {
  line: string;
  take: number;
  start: number;
  end: number;
}

/**
 * Result of reading the old take files: the edit's title and explicit
 * assignments, plus everything not mapped.
 */
export interface TakesMigration {
  /** Reel title, from takes.yaml; absent when the file has none. */
  title?: string;
  /** Picked takes as explicit assignments, in line order. */
  assignments: MigratedTakeAssignment[];
  /** Unmapped or dropped items, in file order. */
  report: MigrationReportEntry[];
}

/**
 * Result of reading the old take files: the migration or its findings.
 */
export type TakesMigrationResult =
  { ok: true; migration: TakesMigration } | { ok: false; findings: Finding[] };

/** Finding code for a file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for a YAML syntax error or shape mismatch. */
const INVALID_YAML_CODE = 'CR-E1105';

/** Seconds a saved pick may sit outside its take's range and still match. */
const PICK_TOLERANCE_S = 0.15;

/**
 * Reads `takes.yaml` and, when present, `choices.json` from an old edit
 * folder, and turns the saved picks into explicit take assignments.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @returns The mapped takes or every finding that stopped the read.
 */
export async function readOldTakes(oldDir: string): Promise<TakesMigrationResult> {
  const dir = await resolveEditDir(oldDir);
  const takesText = await readText(join(dir, 'takes.yaml'));
  if (!takesText.ok) {
    return takesText;
  }
  if (takesText.text === undefined) {
    return invalidYaml('takes.yaml', []);
  }
  const takesTextValue = takesText.text;
  const loadedTakes = loadYaml(takesTextValue, {
    file: 'takes.yaml',
    env: {},
    envAllowedKeyPaths: [],
  });
  if (loadedTakes.findings.length > 0) {
    return invalidYaml('takes.yaml', loadedTakes.findings);
  }
  const takesValidation = OldTakesSchema.safeParse(loadedTakes.data);
  if (!takesValidation.success) {
    return invalidYaml('takes.yaml', takesValidation.error.issues);
  }
  const takes = takesValidation.data;
  const report: MigrationReportEntry[] = [];
  for (const key of ['key', 'port', 'proxy', 'handles', 'region_pad', 'intro']) {
    if ((takes as Record<string, unknown>)[key] !== undefined) {
      report.push({
        file: 'takes.yaml',
        key,
        reason: 'Old picks-page setting has no edit spec field; the picks page reads the preset.',
      });
    }
  }
  const choicesPath = join(dir, 'choices.json');
  const choicesText = await readText(choicesPath, { optional: true });
  if (!choicesText.ok) {
    return choicesText;
  }
  if (choicesText.text === undefined) {
    report.push({
      file: 'choices.json',
      key: 'lines',
      reason: 'No saved choices; takes.yaml picks were used as explicit assignments.',
    });
  }
  const savedPicks = choicesText.text === undefined ? undefined : parseChoices(choicesText.text);
  if (savedPicks !== undefined && !savedPicks.ok) {
    return invalidYaml('choices.json', savedPicks.issues);
  }
  const choices = savedPicks?.ok === true ? savedPicks.choices : undefined;
  const assignments = mapAssignments(takes, choices, report);
  return {
    ok: true,
    migration: {
      assignments,
      report,
      ...(takes.title === undefined ? {} : { title: takes.title }),
    },
  };
}

/**
 * Chooses explicit assignments: a saved pick wins when it names a take,
 * otherwise the take marked `pick: true` in takes.yaml is used.
 *
 * @param takes - Parsed takes document.
 * @param choices - Saved choices when choices.json was present.
 * @param report - Report list to append unmapped picks to.
 * @returns Assignments in line order.
 */
function mapAssignments(
  takes: OldTakes,
  choices: Readonly<Record<string, z.infer<typeof OldChoiceSchema>>> | undefined,
  report: MigrationReportEntry[],
): MigratedTakeAssignment[] {
  const assignments: MigratedTakeAssignment[] = [];
  for (const line of takes.lines) {
    const choice = choices?.[line.id];
    if (choice?.choice === 'take') {
      if (choice.start === undefined || choice.end === undefined) {
        report.push({
          file: 'choices.json',
          key: `lines.${line.id}`,
          reason: 'Saved pick has no time range; line left to auto matching.',
        });
        continue;
      }
      const start = choice.start;
      const end = choice.end;
      const match = matchTake(line, { ...choice, start, end });
      if (match === undefined) {
        report.push({
          file: 'choices.json',
          key: `lines.${line.id}`,
          reason:
            'Saved pick does not match any take range in takes.yaml; line left to auto matching.',
        });
        continue;
      }
      assignments.push({ line: line.id, take: match, start, end });
      continue;
    }
    if (choice !== undefined && choice.choice !== 'take') {
      report.push({
        file: 'choices.json',
        key: `lines.${line.id}`,
        reason: `Saved choice '${choice.choice}' has no edit spec meaning; line left out.`,
      });
      continue;
    }
    const pickedIndex = line.takes.findIndex((take) => take.pick === true);
    if (pickedIndex >= 0) {
      const picked = line.takes[pickedIndex];
      if (picked !== undefined) {
        assignments.push({
          line: line.id,
          take: pickedIndex + 1,
          start: picked.start,
          end: picked.end,
        });
      }
    }
  }
  return assignments;
}

/**
 * Finds which take of a line a saved pick names by its range.
 *
 * @param line - One takes.yaml line.
 * @param choice - Saved pick for that line.
 * @returns The 1-based take number, or undefined when no take matches.
 */
function matchTake(
  line: z.infer<typeof OldTakesLineSchema>,
  choice: z.infer<typeof OldChoiceSchema> & { start: number; end: number },
): number | undefined {
  const byNumber = choice.take === undefined ? undefined : line.takes[choice.take - 1];
  if (
    byNumber !== undefined &&
    withinTolerance(byNumber.start, choice.start) &&
    withinTolerance(byNumber.end, choice.end)
  ) {
    return choice.take;
  }
  const byRange = line.takes.findIndex(
    (take) => withinTolerance(take.start, choice.start) && withinTolerance(take.end, choice.end),
  );
  return byRange >= 0 ? byRange + 1 : undefined;
}

/**
 * Whether two source times agree within the pick tolerance.
 *
 * @param left - First time in seconds.
 * @param right - Second time in seconds.
 * @returns True when the difference is at most {@link PICK_TOLERANCE_S}.
 */
function withinTolerance(left: number, right: number): boolean {
  return Math.abs(left - right) <= PICK_TOLERANCE_S;
}

/**
 * Parses choices.json, turning a malformed shape into findings.
 *
 * @param text - choices.json text.
 * @returns The parsed choices or schema issues.
 */
function parseChoices(
  text: string,
):
  | { ok: true; choices: z.infer<typeof OldChoicesSchema>['lines'] }
  | { ok: false; issues: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, issues: [] };
  }
  const validation = OldChoicesSchema.safeParse(parsed);
  return validation.success
    ? { ok: true, choices: validation.data.lines }
    : { ok: false, issues: validation.error.issues };
}

/**
 * Builds the invalid-YAML findings for one old file.
 *
 * @param file - File name reported in the finding.
 * @param issues - Schema issues to carry as data.
 * @returns The stopped result.
 */
function invalidYaml(file: string, issues: unknown): { ok: false; findings: Finding[] } {
  return {
    ok: false,
    findings: [
      finding(INVALID_YAML_CODE, {
        message: `Old file ${file} does not have the expected shape.`,
        hint: 'Fix the file, or report the reel so the migration learns its shape.',
        location: { file },
        data: { issues },
      }),
    ],
  };
}

/**
 * Resolves the edit folder inside a reel folder when it holds takes.yaml.
 *
 * @param oldDir - Reel folder or its edit folder.
 * @returns The folder to read from.
 */
async function resolveEditDir(oldDir: string): Promise<string> {
  try {
    await readFile(join(oldDir, 'edit', 'takes.yaml'), 'utf8');
    return join(oldDir, 'edit');
  } catch {
    return oldDir;
  }
}

/**
 * Reads one text file, optionally accepting absence.
 *
 * @param path - Absolute path.
 * @param options - `optional` returns undefined instead of a finding.
 * @returns The text, undefined when optional and absent, or a finding.
 */
async function readText(
  path: string,
  options: { optional?: boolean } = {},
): Promise<{ ok: true; text: string | undefined } | { ok: false; findings: Finding[] }> {
  try {
    return { ok: true, text: await readFile(path, 'utf8') };
  } catch (error) {
    if (options.optional === true && isMissing(error)) {
      return { ok: true, text: undefined };
    }
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read ${path}.`,
          hint: 'Check the file path and its permissions, then run cutroom migrate again.',
          location: { file: path },
          data: { error: error instanceof Error ? error.message : String(error) },
        }),
      ],
    };
  }
}

/**
 * Whether a read error means the file does not exist.
 *
 * @param error - Caught error.
 * @returns True for ENOENT.
 */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
