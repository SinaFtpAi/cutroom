import { basename, extname } from 'node:path';

import { z } from 'zod';

import { loadYaml, loadYamlWithSchema } from '@cutwright/schema';
import type { EditSound, SfxCue } from '@cutwright/schema';

import { isPlainRecord } from '../plain-record.js';
import { toCoreFindings } from './cut.js';
import type { MigrationReportEntry } from './cut.js';
import { readOldTextFile } from './captions.js';
import type { Finding } from '../findings.js';

/**
 * The old music-bed block of `sfx-src.yaml` and `sfx.yaml`. The mix
 * settings below the file have no edit spec field: they live in the
 * preset mix node, so the migration reports each one instead of
 * dropping it silently.
 */
export const OldBedSchema = z
  .object({
    file: z.string().min(1),
    under_voice_lu: z.number().optional(),
    highpass_hz: z.number().optional(),
    eq_300_db: z.number().optional(),
    eq_3k_db: z.number().optional(),
    dips: z.array(z.tuple([z.number(), z.number(), z.number()])).optional(),
  })
  .describe('Old music bed: the file and its mix settings.');

/**
 * The old loudness master block, carried by the old mix script and the
 * preset's loudness node in Cutwright.
 */
export const OldMasterSchema = z
  .object({
    limiter: z.number().optional(),
    lufs: z.number().optional(),
    true_peak: z.number().optional(),
  })
  .describe('Old loudness master: limiter, target LUFS and true peak.');

/**
 * One old sound effect: its name, library file, gain, and either the
 * output frames `sfx.yaml` carries or the source seconds `sfx-src.yaml`
 * carries.
 */
export const OldSfxCueSchema = z
  .object({
    name: z.string().optional(),
    file: z.string().min(1),
    rel_db: z.number(),
    at: z
      .array(z.number().int().nonnegative())
      .describe('Output timeline frames the cue lands on.')
      .optional(),
    at_src: z
      .array(z.number().nonnegative())
      .describe('Source seconds the cue lands on.')
      .optional(),
  })
  .describe('Old sound effect: name, file, gain and its times.');

/**
 * The old sound file (`sfx-src.yaml` or `sfx.yaml`), the subset the
 * migration reads. Unknown keys are reported, so the schema stays
 * permissive on purpose.
 */
export const OldSoundSchema = z
  .object({
    bed: OldBedSchema.optional(),
    master: OldMasterSchema.optional(),
    cues: z.array(OldSfxCueSchema).optional(),
  })
  .describe('Old sound file: music bed, loudness master and anchored effects.');

/**
 * Inferred old sound document type.
 */
export type OldSound = z.infer<typeof OldSoundSchema>;

/**
 * Result of reading the old sound files: the edit sound block and
 * everything the migration could not map.
 */
export interface SoundMigration {
  /** Music bed and anchored effects, absent when the reel has no sound files. */
  sound?: EditSound;
  /** Unmapped or dropped items, in file order. */
  report: MigrationReportEntry[];
}

/**
 * Result of reading the old sound: the migration or the findings that
 * stopped it.
 */
export type SoundMigrationResult =
  { ok: true; migration: SoundMigration } | { ok: false; findings: Finding[] };

/** Bed keys that become the edit bed path. */
const BED_MAPPED_KEYS = new Set(['file']);
/** Top-level keys the migration reads. */
const SOUND_MAPPED_KEYS = new Set(['bed', 'master', 'cues']);
/** Nested keys the bed schema declares; any other key is reported and dropped. */
const BED_KNOWN_KEYS = new Set(Object.keys(OldBedSchema.shape));
/** Nested keys the master schema declares; any other key is reported and dropped. */
const MASTER_KNOWN_KEYS = new Set(Object.keys(OldMasterSchema.shape));
/** Nested keys the cue schema declares; any other key is reported and dropped. */
const CUE_KNOWN_KEYS = new Set(Object.keys(OldSfxCueSchema.shape));

/** Report reason for a top-level sound key the schema strips. */
const UNKNOWN_SOUND_KEY_REASON =
  'Old sound key has no edit spec field; carry it in the preset mix node.';
/** Report reason for a bed key the bed schema strips. */
const UNKNOWN_BED_KEY_REASON = 'Old bed key has no edit spec field; put it in the preset mix node.';
/** Report reason for a master key the master schema strips. */
const UNKNOWN_MASTER_KEY_REASON =
  'Old loudness master key has no edit spec field; put it in the preset loudness node or the export preset.';
/** Report reason for a cue key the cue schema strips. */
const UNKNOWN_CUE_KEY_REASON =
  'Old sound cue key has no edit spec field; carry it in the preset mix node.';

/**
 * Reads `sfx-src.yaml` and `sfx.yaml` and maps the bed and the cues.
 * `sfx.yaml` is the generated per-variant file, so its output-frame
 * anchors win when both files exist; `sfx-src.yaml` supplies the bed
 * mix settings and the source-second anchors when the generated file is
 * absent. Every cue keeps its library file as the sound's stem, because
 * the `sfx` node resolves sounds by stem from the workspace `sound/sfx`
 * library, and every mix setting with no edit field is reported.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @returns The mapped sound block or every finding that stopped the read.
 */
export async function readOldSound(oldDir: string): Promise<SoundMigrationResult> {
  const generated = await readOldTextFile(oldDir, 'sfx.yaml', { optional: true });
  if (!generated.ok) {
    return generated;
  }
  const source = await readOldTextFile(oldDir, 'sfx-src.yaml', { optional: true });
  if (!source.ok) {
    return source;
  }
  const parsedGenerated = parseSoundFile(generated.file);
  if (!parsedGenerated.ok) {
    return { ok: false, findings: parsedGenerated.findings };
  }
  const parsedSource = parseSoundFile(source.file);
  if (!parsedSource.ok) {
    return { ok: false, findings: parsedSource.findings };
  }
  const generatedSound = parsedGenerated.sound;
  const sourceSound = parsedSource.sound;
  if (generatedSound === undefined && sourceSound === undefined) {
    return { ok: true, migration: { report: [] } };
  }
  const report: MigrationReportEntry[] = [];
  reportUnknownSoundKeys(generated.file, parsedGenerated.raw, report);
  reportUnknownSoundKeys(source.file, parsedSource.raw, report);
  // The bed and master describe the same mix in both files; the source
  // file wins because it carries every old mix setting the report names.
  const bed = sourceSound?.bed ?? generatedSound?.bed;
  reportBedMix(generated.file?.name, generatedSound?.bed, report);
  if (sourceSound?.bed !== undefined) {
    reportBedMix(source.file?.name, sourceSound.bed, report);
  }
  reportMaster(generated.file?.name, generatedSound?.master, report);
  if (sourceSound?.master !== undefined) {
    reportMaster(source.file?.name, sourceSound.master, report);
  }
  const generatedCues = generatedSound?.cues ?? [];
  const sourceCues = sourceSound?.cues ?? [];
  const useGenerated = generatedCues.length > 0;
  if (useGenerated && sourceCues.length > 0) {
    report.push({
      file: source.file?.name ?? 'sfx-src.yaml',
      key: 'cues',
      reason:
        'Frame-space cues from sfx.yaml were used; the source-second cues in sfx-src.yaml were not.',
    });
  }
  const cues = useGenerated ? generatedCues : sourceCues;
  const cueFileName = (useGenerated ? generated.file?.name : source.file?.name) ?? 'sfx.yaml';
  const sfx: SfxCue[] = [];
  cues.forEach((cue, index) => {
    const times = useGenerated ? (cue.at ?? []) : (cue.at_src ?? []);
    report.push({
      file: cueFileName,
      key: `cues[${String(index)}]`,
      reason:
        `Old cue '${cue.name ?? cue.file}' keeps '${cue.file}' only as the sound name '${soundStem(cue.file)}'; ` +
        'place the sample in the workspace sound/sfx library and credit it in its credits.txt and asset_sources.',
    });
    for (const time of times) {
      sfx.push({
        at: useGenerated ? { frame: time } : { seconds: time },
        sound: soundStem(cue.file),
        gain_db: cue.rel_db,
      });
    }
  });
  const sound: EditSound = {
    ...(bed === undefined ? {} : { bed: { path: bed.file } }),
    ...(sfx.length === 0 ? {} : { sfx }),
  };
  return {
    ok: true,
    migration: {
      report,
      ...(bed === undefined && sfx.length === 0 ? {} : { sound }),
    },
  };
}

/**
 * Parses one optional sound file, returning its validated data and raw
 * document for unknown-key reporting.
 *
 * @param file - File that was read, or undefined when absent.
 * @returns The parsed sound and raw document, or the loader findings.
 */
function parseSoundFile(
  file: { name: string; text: string } | undefined,
):
  | { ok: true; sound?: OldSound; raw?: Record<string, unknown> }
  | { ok: false; findings: Finding[] } {
  if (file === undefined) {
    return { ok: true };
  }
  const loaded = loadYamlWithSchema(file.text, OldSoundSchema, {
    file: file.name,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings) };
  }
  // The raw document is parsed again only to report keys the schema
  // strips; loadYamlWithSchema already proved the syntax is valid.
  const rawParsed = loadYaml(file.text, { file: file.name, env: {}, envAllowedKeyPaths: [] });
  return {
    ok: true,
    sound: loaded.data,
    raw: isPlainRecord(rawParsed.data) ? rawParsed.data : {},
  };
}

/**
 * Reports sound keys the schemas do not declare at the top level and
 * inside `bed`, `master` and each cue, so a key with no edit home is
 * never dropped without a trace before the mix reporting runs.
 *
 * @param file - File read, or undefined when absent.
 * @param raw - Parsed document before schema stripping.
 * @param report - Report list to append unknown keys to.
 */
function reportUnknownSoundKeys(
  file: { name: string } | undefined,
  raw: Record<string, unknown> | undefined,
  report: MigrationReportEntry[],
): void {
  if (file === undefined || raw === undefined) {
    return;
  }
  for (const key of Object.keys(raw)) {
    if (!SOUND_MAPPED_KEYS.has(key)) {
      report.push({
        file: file.name,
        key,
        reason: UNKNOWN_SOUND_KEY_REASON,
      });
      continue;
    }
    const value = raw[key];
    if (key === 'bed' && isPlainRecord(value)) {
      reportUnknownNestedKeys(
        file.name,
        'bed',
        value,
        BED_KNOWN_KEYS,
        UNKNOWN_BED_KEY_REASON,
        report,
      );
    } else if (key === 'master' && isPlainRecord(value)) {
      reportUnknownNestedKeys(
        file.name,
        'master',
        value,
        MASTER_KNOWN_KEYS,
        UNKNOWN_MASTER_KEY_REASON,
        report,
      );
    } else if (key === 'cues' && Array.isArray(value)) {
      value.forEach((cue, index) => {
        if (isPlainRecord(cue)) {
          reportUnknownNestedKeys(
            file.name,
            `cues[${String(index)}]`,
            cue,
            CUE_KNOWN_KEYS,
            UNKNOWN_CUE_KEY_REASON,
            report,
          );
        }
      });
    }
  }
}

/**
 * Reports keys of one nested sound object that its schema strips, so an
 * unknown nested setting never disappears before the mix report runs.
 *
 * @param file - File name reported for each key.
 * @param prefix - Key path of the nested object, such as `bed` or `cues[0]`.
 * @param value - Raw nested object before schema stripping.
 * @param known - Keys the nested schema declares.
 * @param reason - Why the key has no edit field.
 * @param report - Report list to append unknown keys to.
 */
function reportUnknownNestedKeys(
  file: string,
  prefix: string,
  value: Record<string, unknown>,
  known: ReadonlySet<string>,
  reason: string,
  report: MigrationReportEntry[],
): void {
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      report.push({
        file,
        key: `${prefix}.${key}`,
        reason,
      });
    }
  }
}

/**
 * Reports the bed mix settings that have no edit spec field.
 *
 * @param file - File the bed was read from, when one was read.
 * @param bed - Parsed bed.
 * @param report - Report list to append unmapped settings to.
 */
function reportBedMix(
  file: string | undefined,
  bed: OldSound['bed'],
  report: MigrationReportEntry[],
): void {
  if (bed === undefined || file === undefined) {
    return;
  }
  for (const key of Object.keys(bed)) {
    if (BED_MAPPED_KEYS.has(key)) {
      continue;
    }
    // An empty dips list is already the default: reporting it would be noise.
    if (key === 'dips' && Array.isArray(bed.dips) && bed.dips.length === 0) {
      continue;
    }
    report.push({
      file,
      key: `bed.${key}`,
      reason: 'Old bed mix setting has no edit spec field; put it in the preset mix node.',
    });
  }
}

/**
 * Reports the old loudness master settings, which belong to the preset's
 * loudness node and export preset in Cutwright.
 *
 * @param file - File the master was read from, when one was read.
 * @param master - Parsed master block.
 * @param report - Report list to append unmapped settings to.
 */
function reportMaster(
  file: string | undefined,
  master: OldSound['master'],
  report: MigrationReportEntry[],
): void {
  if (master === undefined || file === undefined) {
    return;
  }
  for (const key of Object.keys(master)) {
    report.push({
      file,
      key: `master.${key}`,
      reason: 'Old loudness master setting moved to the preset loudness node or the export preset.',
    });
  }
}

/**
 * The library sound name of an old cue file: its base name without its
 * extension, which is how the workspace `sound/sfx` library resolves a
 * sound. Old paths stay in the migration report.
 *
 * @param file - Old cue file path.
 * @returns The sound stem.
 */
function soundStem(file: string): string {
  return basename(file, extname(file));
}
