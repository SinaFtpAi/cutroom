import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { loadYaml, loadYamlWithSchema } from '@cutwright/schema';
import type { Edit, LoadFinding, Segment, Shot } from '@cutwright/schema';

import { finding } from '../findings.js';
import type { Finding } from '../findings.js';

/**
 * One item the old cut format carried that `edit.yaml` has no home for,
 * or that was dropped while mapping.
 */
export interface MigrationReportEntry {
  /** Old file the item came from, as a path relative to the edit folder. */
  file: string;
  /** Key path inside that file, for example `camera.eye_F` or `segments[2].gap`. */
  key: string;
  /** What happened, in plain words. */
  reason: string;
}

/**
 * The legacy cut list (`cut.yaml`), the subset this migration reads.
 * Unknown keys are reported, so the schema stays permissive on purpose.
 */
export const OldCutSchema = z
  .object({
    source: z.string().min(1),
    voice: z.string().optional(),
    transcript: z.string().optional(),
    fps: z.number().positive().optional(),
    camera: z.record(z.string(), z.unknown()).optional(),
    grade: z.record(z.string(), z.unknown()).optional(),
    matte: z.record(z.string(), z.unknown()).optional(),
    segments: z
      .array(
        z.object({
          id: z.string().min(1),
          in: z.number().nonnegative(),
          out: z.number().nonnegative(),
          gap: z.number().optional(),
          shots: z
            .array(
              z.union([
                z.tuple([z.number(), z.enum(['F', 'S']), z.number().positive()]),
                z.tuple([
                  z.number(),
                  z.enum(['F', 'S']),
                  z.number().positive(),
                  z.number().positive(),
                  z.string(),
                ]),
              ]),
            )
            .optional(),
        }),
      )
      .min(1),
  })
  .describe('Legacy cut list: one source, camera, grade, matte and cut segments.');

/**
 * Inferred old cut type.
 */
export type OldCut = z.infer<typeof OldCutSchema>;

/**
 * Result of reading an old cut folder: the mapped edit fields, the cut
 * file chosen among the variants, and everything not mapped.
 */
export interface CutMigration {
  /** Edit without title/kind/preset, ready for the caller to complete. */
  edit: { sources: Edit['sources']; segments: Segment[]; overrides?: Record<string, unknown> };
  /** Cut file chosen, for example `cut.yaml` or `cut-b.yaml`. */
  chosenFile: string;
  /** Absolute folder the chosen cut file was read from. */
  sourceDir: string;
  /** Unmapped or dropped items, in file order. */
  report: MigrationReportEntry[];
}

/**
 * Result of reading one old cut folder: the migration or the findings
 * that stopped it.
 */
export type CutMigrationResult =
  { ok: true; migration: CutMigration } | { ok: false; findings: Finding[] };

/** Cut file names in preference order: a single cut, then variant B, then A. */
const CUT_FILE_NAMES = ['cut.yaml', 'cut-b.yaml', 'cut-a.yaml'] as const;

/** Base preset camera drift defaults the old values are compared against. */
const BASE_DRIFT_RATE = 0.005;
const BASE_DRIFT_CAP = 0.03;

/** Base preset matte edge defaults the old values are compared against. */
const BASE_ERODE_PX = 2;
const BASE_FEATHER_PX = 1.5;

/** Finding code for a path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';

/**
 * Options for {@link readOldCut}.
 */
export interface ReadOldCutOptions {
  /**
   * The one source folder to read from (audit #5b m3): when set, only
   * this folder is searched, never its `edit/` neighbour, so a mixed
   * layout cannot pair a cut from one folder with takes from another.
   */
  sourceDir?: string;
}

/**
 * Resolves the one source folder an old reel migration reads both the
 * cut and the takes from (audit #5b m3): the folder holding a cut
 * variant wins (the given folder first, then its `edit/` folder),
 * then the folder holding `takes.yaml`, then the given folder (so the
 * readers name their own missing-file findings). Callers pass the
 * result to both {@link readOldCut} and `readOldTakes` unchanged.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @returns The single folder both readers read from.
 */
export async function resolveMigrateSourceDir(oldDir: string): Promise<string> {
  const editDir = join(oldDir, 'edit');
  for (const dir of [oldDir, editDir]) {
    for (const name of CUT_FILE_NAMES) {
      if (await exists(join(dir, name))) {
        return dir;
      }
    }
  }
  if (await exists(join(editDir, 'takes.yaml'))) {
    return editDir;
  }
  return oldDir;
}

/**
 * Reads the newest available old cut file in an edit folder and maps it
 * to edit fields. A reel folder holding `edit/` is accepted too.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @param options - Source folder pinned by {@link resolveMigrateSourceDir}.
 * @returns The mapped cut or every finding that stopped the read.
 */
export async function readOldCut(
  oldDir: string,
  options: ReadOldCutOptions = {},
): Promise<CutMigrationResult> {
  const found = await findCutFile(options.sourceDir ?? oldDir, options.sourceDir !== undefined);
  if (!found.ok) {
    return found;
  }
  const text = await readYamlText(found.path);
  if (!text.ok) {
    return text;
  }
  const loaded = loadYamlWithSchema(text.text, OldCutSchema, {
    file: found.name,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings) };
  }
  const cut = loaded.data;
  // The raw document is parsed again only to report keys the schema
  // strips; loadYamlWithSchema already proved the syntax is valid.
  const rawParsed = loadYaml(text.text, {
    file: found.name,
    env: {},
    envAllowedKeyPaths: [],
  });
  const raw = isRecord(rawParsed.data) ? rawParsed.data : {};
  const report: MigrationReportEntry[] = [];
  reportChosenVariant(found, report);
  for (const other of CUT_FILE_NAMES) {
    if (other !== found.name && (await exists(join(found.dir, other)))) {
      report.push({
        file: other,
        key: 'variant',
        reason: 'Another cut variant exists; only the chosen one was migrated.',
      });
    }
  }
  reportUnmappedTopLevel(raw, cut, found.name, report);
  const overrides = mapPresetOverrides(cut, found.name, report);
  return {
    ok: true,
    migration: {
      edit: {
        sources: [{ id: 'A', path: cut.source }],
        segments: cut.segments.map((segment, index) => {
          const shots = mapShots(segment.shots, index, found.name, report);
          return {
            id: segment.id,
            source: 'A',
            in: segment.in,
            out: segment.out,
            ...(shots === undefined ? {} : { shots }),
          };
        }),
        ...(overrides === undefined ? {} : { overrides }),
      },
      chosenFile: found.name,
      sourceDir: found.dir,
      report,
    },
  };
}

/**
 * Reports which cut variant was read, when `cut.yaml` was absent.
 *
 * @param found - Chosen cut file.
 * @param report - Report list to append to.
 */
function reportChosenVariant(found: { name: string }, report: MigrationReportEntry[]): void {
  if (found.name !== 'cut.yaml') {
    report.push({
      file: found.name,
      key: 'variant',
      reason: 'Read as the cut variant because cut.yaml is absent.',
    });
  }
}

/**
 * Converts loader findings from `@cutwright/schema` into core findings by
 * adding the generated docs page for each code. The loader already
 * shapes its findings like core findings, including the line, column
 * and key path of a syntax or schema error, so nothing is re-wrapped.
 *
 * @param loadFindings - Findings from `loadYaml` or `loadYamlWithSchema`.
 * @returns The same findings as core `Finding` values.
 */
export function toCoreFindings(loadFindings: readonly LoadFinding[]): Finding[] {
  return loadFindings.map((item) => ({
    code: item.code,
    severity: item.severity,
    message: item.message,
    hint: item.hint,
    location: item.location,
    docs: `docs/findings/${item.code}.md`,
    ...(item.data === undefined ? {} : { data: item.data }),
  }));
}

/**
 * Turns old shot tuples into edit shots. Five-value tuples carry a zoom
 * end and a move name, which edit shots do not hold yet, so they are
 * reported and the start zoom is kept.
 *
 * @param shots - Old shot tuples, in source-time order.
 * @param segmentIndex - Segment index for report keys.
 * @param file - Chosen cut file name reported for every dropped value.
 * @param report - Report list to append dropped values to.
 * @returns Edit shots, or undefined when the segment has no shots.
 */
function mapShots(
  shots:
    | readonly (
        readonly [number, 'F' | 'S', number] | readonly [number, 'F' | 'S', number, number, string]
      )[]
    | undefined,
  segmentIndex: number,
  file: string,
  report: MigrationReportEntry[],
): Shot[] | undefined {
  if (shots === undefined) return undefined;
  return shots.map((shot, shotIndex) => {
    if (shot.length === 5) {
      report.push({
        file,
        key: `segments[${String(segmentIndex)}].shots[${String(shotIndex)}]`,
        reason: `Zoom end ${String(shot[3])} and move '${shot[4]}' have no edit shot field; only the start zoom is kept.`,
      });
    }
    return { at: shot[0], layout: shot[1], zoom: shot[2] };
  });
}

/**
 * Maps camera and matte values that differ from the base preset into a
 * preset override patch, and reports every value with no edit home.
 *
 * @param cut - Parsed old cut.
 * @param file - Chosen cut file name reported for every unmapped value.
 * @param report - Report list to append unmapped values to.
 * @returns Overrides keyed like preset sections, or undefined when none differ.
 */
function mapPresetOverrides(
  cut: OldCut,
  file: string,
  report: MigrationReportEntry[],
): Record<string, unknown> | undefined {
  const camera: Record<string, unknown> = {};
  const drift: Record<string, unknown> = {};
  const cameraBlock = cut.camera ?? {};
  for (const [key, value] of Object.entries(cameraBlock)) {
    if (key === 'drift_rate') {
      if (value !== BASE_DRIFT_RATE) {
        drift.rate = value;
      }
      continue;
    }
    if (key === 'drift_cap') {
      if (value !== BASE_DRIFT_CAP) {
        drift.cap = value;
      }
      continue;
    }
    report.push({
      file,
      key: `camera.${key}`,
      reason: 'Old camera key has no edit spec field; the preset camera reads it no longer.',
    });
  }
  if (Object.keys(drift).length > 0) {
    camera.drift = drift;
  }
  const matte: Record<string, unknown> = {};
  // A known matte key at its base default needs no override and is not
  // unmapped: the preset already carries that value.
  for (const [key, value] of Object.entries(cut.matte ?? {})) {
    if (key === 'erode_px') {
      if (value !== BASE_ERODE_PX) {
        matte.erode_px = value;
      }
      continue;
    }
    if (key === 'feather_px') {
      if (value !== BASE_FEATHER_PX) {
        matte.feather_px = value;
      }
      continue;
    }
    report.push({
      file,
      key: `matte.${key}`,
      reason: 'Old matte key has no edit spec field; put it in the creator preset.',
    });
  }
  for (const key of Object.keys(cut.grade ?? {})) {
    report.push({
      file,
      key: `grade.${key}`,
      reason: 'Per-reel grade value moved to the creator preset or the grade node settings.',
    });
  }
  const overrides: Record<string, unknown> = {};
  if (Object.keys(camera).length > 0) {
    overrides.camera = camera;
  }
  if (Object.keys(matte).length > 0) {
    overrides.matte = matte;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/**
 * Reports top-level old keys with no edit field, and per-segment gaps.
 *
 * @param raw - Parsed cut document, before schema stripping.
 * @param cut - Validated cut.
 * @param file - Chosen cut file name reported for every unmapped key.
 * @param report - Report list to append to.
 */
function reportUnmappedTopLevel(
  raw: Record<string, unknown>,
  cut: OldCut,
  file: string,
  report: MigrationReportEntry[],
): void {
  const mapped = new Set(['source', 'camera', 'matte', 'segments']);
  if (cut.grade !== undefined && Object.keys(cut.grade).length > 0) {
    mapped.add('grade');
  }
  for (const key of Object.keys(raw)) {
    if (!mapped.has(key)) {
      report.push({
        file,
        key,
        reason: 'Old key has no edit spec field; carry it in the preset or the reel notes.',
      });
    }
  }
  cut.segments.forEach((segment, index) => {
    if (segment.gap !== undefined) {
      report.push({
        file,
        key: `segments[${String(index)}].gap`,
        reason: 'Old per-segment gap is measured again by the tighten node from the preset.',
      });
    }
  });
}

/**
 * Finds the preferred old cut file in a reel folder or its edit folder.
 *
 * @param oldDir - Folder to search.
 * @param leafOnly - When true, search only `oldDir` itself (the pinned
 *   migration source folder), never `oldDir/edit`.
 * @returns The chosen path and name, or a path-not-found finding.
 */
async function findCutFile(
  oldDir: string,
  leafOnly = false,
): Promise<
  { ok: true; dir: string; name: string; path: string } | { ok: false; findings: Finding[] }
> {
  for (const dir of leafOnly ? [oldDir] : [oldDir, join(oldDir, 'edit')]) {
    for (const name of CUT_FILE_NAMES) {
      const path = join(dir, name);
      if (await exists(path)) {
        return { ok: true, dir, name, path };
      }
    }
  }
  return {
    ok: false,
    findings: [
      finding(PATH_NOT_FOUND_CODE, {
        message: `No old cut file found in ${oldDir}.`,
        hint: 'Point cutwright migrate at the old reel folder or its edit folder holding cut.yaml.',
        location: { file: oldDir },
      }),
    ],
  };
}

/**
 * Reads one YAML text file, turning I/O failures into findings.
 *
 * @param path - Absolute file path.
 * @returns The text, or a file-IO finding.
 */
async function readYamlText(
  path: string,
): Promise<{ ok: true; text: string } | { ok: false; findings: Finding[] }> {
  try {
    return { ok: true, text: await readFile(path, 'utf8') };
  } catch (error) {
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
 * Whether a path exists.
 *
 * @param path - Path to test.
 * @returns True when it exists.
 */
async function exists(path: string): Promise<boolean> {
  try {
    const { stat } = await import('node:fs/promises');
    await stat(path);
    return true;
  } catch {
    return false;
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
