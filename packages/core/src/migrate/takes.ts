import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { loadYaml, loadYamlWithSchema } from '@cutwright/schema';

import { finding } from '../findings.js';
import type { Finding } from '../findings.js';
import { toCoreFindings } from './cut.js';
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
/** Finding code for a choices file that is not valid JSON or has the wrong shape. */
const CHOICES_INPUT_CODE = 'CR-E3701';

/** Seconds a saved pick may sit outside its take's range and still match. */
const PICK_TOLERANCE_S = 0.15;

/**
 * Options for {@link readOldTakes}.
 */
export interface ReadOldTakesOptions {
  /**
   * The one source folder to read from (audit #5b m3): when set, only
   * this folder is read, never its `edit/` neighbour, so a mixed
   * layout cannot pair takes from one folder with a cut from another.
   */
  sourceDir?: string;
}

/**
 * Reads `takes.yaml` and, when present, `choices.json` from an old edit
 * folder, and turns the saved picks into explicit take assignments.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @param options - Source folder pinned by the cut reader's
 *   `resolveMigrateSourceDir`.
 * @returns The mapped takes or every finding that stopped the read.
 */
export async function readOldTakes(
  oldDir: string,
  options: ReadOldTakesOptions = {},
): Promise<TakesMigrationResult> {
  const dir = options.sourceDir ?? (await resolveEditDir(oldDir));
  const takesText = await readText(join(dir, 'takes.yaml'));
  if (!takesText.ok) {
    return takesText;
  }
  const loadedTakes = loadYamlWithSchema(takesText.text, OldTakesSchema, {
    file: 'takes.yaml',
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loadedTakes.ok) {
    return { ok: false, findings: toCoreFindings(loadedTakes.findings) };
  }
  const takes = loadedTakes.data;
  // The raw document is parsed again only to report keys the schema
  // strips; loadYamlWithSchema already proved the syntax is valid.
  const rawParsed = loadYaml(takesText.text, {
    file: 'takes.yaml',
    env: {},
    envAllowedKeyPaths: [],
  });
  const raw = isRecord(rawParsed.data) ? rawParsed.data : {};
  const report: MigrationReportEntry[] = [];
  reportUnknownTakesKeys(raw, report);
  for (const key of [
    'key',
    'port',
    'proxy',
    'handles',
    'region_pad',
    'intro',
    'source',
    'transcript',
  ]) {
    if ((takes as Record<string, unknown>)[key] !== undefined) {
      report.push({
        file: 'takes.yaml',
        key,
        reason: 'Old takes-file setting has no edit spec field; the edit reads it from the preset.',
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
    return { ok: false, findings: savedPicks.findings };
  }
  const choices = savedPicks?.ok === true ? savedPicks.choices : undefined;
  const assignments = mapAssignments(takes, choices, report);
  reportDroppedLines(takes, report);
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
 * Reports the takes.yaml line data the edit has no home for: the spoken
 * script text and the optional-line flag. Reporting them keeps the
 * migration lossless on paper instead of dropping them silently.
 *
 * @param takes - Parsed takes document.
 * @param report - Report list to append dropped line data to.
 */
function reportDroppedLines(takes: OldTakes, report: MigrationReportEntry[]): void {
  for (const line of takes.lines) {
    report.push({
      file: 'takes.yaml',
      key: `lines.${line.id}.script`,
      reason:
        'Old script text has no edit spec field yet; add it to script.yaml when that migration lands.',
    });
    if (line.optional !== undefined) {
      report.push({
        file: 'takes.yaml',
        key: `lines.${line.id}.optional`,
        reason: 'Old optional-line flag has no edit spec field; carry it in the script notes.',
      });
    }
  }
}

/**
 * Reports top-level takes.yaml keys the schema does not declare, such as
 * the old picker `questions` block, so a key with no edit home is never
 * dropped without a trace.
 *
 * @param raw - Parsed takes document, before schema stripping.
 * @param report - Report list to append unknown keys to.
 */
function reportUnknownTakesKeys(
  raw: Record<string, unknown>,
  report: MigrationReportEntry[],
): void {
  const known = new Set([
    'title',
    'key',
    'port',
    'source',
    'proxy',
    'transcript',
    'handles',
    'region_pad',
    'intro',
    'lines',
  ]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      report.push({
        file: 'takes.yaml',
        key,
        reason: 'Old key has no edit spec field; carry it in the preset or the reel notes.',
      });
    }
  }
}

/**
 * Narrows a value to a string-keyed record.
 *
 * @param value - Value to narrow.
 * @returns True for plain objects.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * Parses choices.json, turning invalid JSON or a wrong shape into a
 * registered choices-input finding, the same code and wording family
 * `cutwright picks` uses for the same file.
 *
 * @param text - choices.json text.
 * @returns The parsed choices, or the finding that stopped the read.
 */
function parseChoices(
  text: string,
):
  | { ok: true; choices: z.infer<typeof OldChoicesSchema>['lines'] }
  | { ok: false; findings: Finding[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      findings: [
        finding(CHOICES_INPUT_CODE, {
          message: 'The saved choices in choices.json are not valid JSON.',
          hint: 'Save the choices again on the picks page, or fix the JSON, then run cutwright migrate again.',
          location: { file: 'choices.json' },
        }),
      ],
    };
  }
  const validation = OldChoicesSchema.safeParse(parsed);
  if (!validation.success) {
    return {
      ok: false,
      findings: [
        finding(CHOICES_INPUT_CODE, {
          message: 'The saved choices in choices.json do not have the expected shape.',
          hint: 'Save the choices again on the picks page, or report the reel so the migration learns its shape.',
          location: { file: 'choices.json' },
          data: { issues: validation.error.issues },
        }),
      ],
    };
  }
  return { ok: true, choices: validation.data.lines };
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
 * Reads one text file that must exist.
 *
 * @param path - Absolute path.
 * @returns The text, or a finding.
 */
async function readText(
  path: string,
): Promise<{ ok: true; text: string } | { ok: false; findings: Finding[] }>;
/**
 * Reads one optional text file; absence returns undefined, not a finding.
 *
 * @param path - Absolute path.
 * @param options - `optional: true` accepts a missing file.
 * @returns The text, undefined when absent, or a finding.
 */
async function readText(
  path: string,
  options: { optional: true },
): Promise<{ ok: true; text: string | undefined } | { ok: false; findings: Finding[] }>;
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
          hint: 'Check the file path and its permissions, then run cutwright migrate again.',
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
