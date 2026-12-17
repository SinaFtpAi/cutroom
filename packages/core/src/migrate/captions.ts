import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { loadYamlWithSchema } from '@cutwright/schema';
import type { CaptionOverrideGroup, CaptionsOverrides } from '@cutwright/schema';

import { finding } from '../findings.js';
import type { Finding } from '../findings.js';
import { toCoreFindings } from './cut.js';
import type { MigrationReportEntry } from './cut.js';

/**
 * One stored legacy caption group: the transcript word count the group
 * takes, the display text, and optional `[phrase, swatch]` highlights.
 */
export const OldCaptionGroupSchema = z.union([
  z.tuple([z.number().int().nonnegative(), z.string()]),
  z.tuple([
    z.number().int().nonnegative(),
    z.string(),
    z
      .array(z.tuple([z.string().trim().min(1), z.string().trim().min(1)]))
      .describe('Highlighted phrase and its preset swatch name.'),
  ]),
]);

/**
 * The legacy captions file (`captions.yaml`): one key per segment id,
 * in the order of the transcript. Alternate openings of other cut
 * variants may be present, so the caller filters by the chosen cut.
 */
export const OldCaptionsSchema = z
  .record(z.string().min(1), z.array(OldCaptionGroupSchema))
  .describe('Legacy captions: stored groups keyed by segment id.');

/**
 * Result of reading `captions.yaml`: the edit caption overrides and
 * everything the migration could not map.
 */
export interface CaptionsMigration {
  /** Per-segment overrides, absent when no stored group belongs to the chosen cut. */
  overrides?: CaptionsOverrides;
  /** Unmapped or dropped items, in file order. */
  report: MigrationReportEntry[];
}

/**
 * Result of reading the old captions: the migration or the findings
 * that stopped it.
 */
export type CaptionsMigrationResult =
  { ok: true; migration: CaptionsMigration } | { ok: false; findings: Finding[] };

/** Finding code for a file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';

/**
 * One text file of an old edit folder, and where it was found.
 */
export interface OldTextFile {
  /** File name as the report names it, such as `captions.yaml`. */
  name: string;
  /** Absolute path that was read. */
  path: string;
  /** File text. */
  text: string;
}

/**
 * Reads one part-2 migration file from an old reel folder or its `edit`
 * folder. The readers of `captions.yaml`, `sfx.yaml` and `sfx-src.yaml`
 * share this one lookup, so they agree on where an old edit keeps its
 * files; the older `cut.yaml` and `takes.yaml` readers keep their own
 * copies until a follow-up unifies every migrate reader.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @param name - File name to read, such as `captions.yaml`.
 * @param options - `optional: true` returns no file when it is absent.
 * @returns The file, no file when optional and absent, or a file-IO finding.
 */
export async function readOldTextFile(
  oldDir: string,
  name: string,
  options: { optional?: boolean } = {},
): Promise<{ ok: true; file?: OldTextFile } | { ok: false; findings: Finding[] }> {
  for (const dir of [join(oldDir, 'edit'), oldDir]) {
    const path = join(dir, name);
    try {
      return { ok: true, file: { name, path, text: await readFile(path, 'utf8') } };
    } catch (error) {
      if (isMissing(error)) {
        continue;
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
  return options.optional === true ? { ok: true } : missingFileFinding(oldDir, name);
}

/**
 * Builds the file-IO finding for a required migration file that is absent.
 *
 * @param oldDir - Folder searched.
 * @param name - File name that was not found.
 * @returns The finding wrapped in the failure result shape.
 */
function missingFileFinding(oldDir: string, name: string): { ok: false; findings: Finding[] } {
  return {
    ok: false,
    findings: [
      finding(FILE_IO_CODE, {
        message: `Cannot read ${join(oldDir, 'edit', name)} or ${join(oldDir, name)}.`,
        hint: 'Check the file path and its permissions, then run cutwright migrate again.',
        location: { file: join(oldDir, 'edit', name) },
      }),
    ],
  };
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

/**
 * Reads `captions.yaml` and maps every stored group of the chosen cut to
 * an edit caption override. Groups stored for another cut variant are
 * dropped and reported, because an override for a segment the edit does
 * not carry would fail compile (CR-E4601) instead of migrating.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @param segmentIds - Segment ids of the chosen cut, in edit order.
 * @returns The mapped overrides or every finding that stopped the read.
 */
export async function readOldCaptions(
  oldDir: string,
  segmentIds: readonly string[],
): Promise<CaptionsMigrationResult> {
  const read = await readOldTextFile(oldDir, 'captions.yaml', { optional: true });
  if (!read.ok) {
    return read;
  }
  if (read.file === undefined) {
    return { ok: true, migration: { report: [] } };
  }
  const loaded = loadYamlWithSchema(read.file.text, OldCaptionsSchema, {
    file: read.file.name,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings) };
  }
  const chosen = new Set(segmentIds);
  const overrides: CaptionsOverrides = {};
  const report: MigrationReportEntry[] = [];
  for (const [segmentId, groups] of Object.entries(loaded.data)) {
    if (!chosen.has(segmentId)) {
      report.push({
        file: read.file.name,
        key: segmentId,
        reason:
          'Caption override names a segment outside the chosen cut; the stored groups belong to another variant.',
      });
      continue;
    }
    overrides[segmentId] = groups.map(mapCaptionGroup);
  }
  return {
    ok: true,
    migration: {
      report,
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    },
  };
}

/**
 * Converts one stored legacy group to an edit caption override group:
 * no highlights stays a two-value tuple, and highlights become the
 * group's `{ highlight: { phrase: swatch } }` option.
 *
 * @param group - Stored group as `[count, text]` or `[count, text, highlights]`.
 * @returns The edit override group.
 */
function mapCaptionGroup(group: z.infer<typeof OldCaptionGroupSchema>): CaptionOverrideGroup {
  if (group.length === 2 || group[2].length === 0) {
    return [group[0], group[1]];
  }
  const highlight: Record<string, string> = {};
  for (const [phrase, swatch] of group[2]) {
    highlight[phrase] = swatch;
  }
  return [group[0], group[1], { highlight }];
}
