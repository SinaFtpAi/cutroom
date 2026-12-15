import { existsSync } from 'node:fs';
import { access, mkdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import {
  finding,
  readOldCaptions,
  readOldCut,
  readOldScenes,
  readOldSound,
  readOldTakes,
} from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';
import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * Arguments of `cutroom migrate <old-edit-dir>`.
 */
export interface MigrateCommandArgs {
  /** Reel folder or its old `edit` folder. */
  path: string;
  /** Preset name to write into the edit; defaults to `base/reel`. */
  preset?: string;
}

/** Extra names the migration writes beside `edit.yaml`. */
export interface MigrateOutput {
  /** Absolute path of the written edit spec. */
  editPath: string;
  /** Absolute path of the written migration report. */
  reportPath: string;
  /** How many segments the edit carries. */
  segments: number;
  /** How many unmapped items the report lists. */
  unmapped: number;
}

/** Finding code for a path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';

/**
 * Runs `cutroom migrate <old-edit-dir>`: reads an old Studio reel folder
 * (`cut.yaml` or its variants, `takes.yaml`, `choices.json`, camera,
 * grade and matte blocks) and writes `edit.yaml` plus a migration report
 * of everything that could not be mapped. The output is written under a
 * temporary name and renamed on success, so an interrupted migration
 * never leaves a half-written edit (constitution C4).
 *
 * @param args - Old folder path and optional preset name.
 * @param context - CLI working directory.
 * @returns The outcome with the written paths and unmapped count.
 */
export async function migrateCommand(
  args: MigrateCommandArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'migrate';
  const oldDir = resolve(context.cwd, args.path);
  if (!existsSync(oldDir)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Path not found: ${oldDir}.`,
          hint: 'Point cutroom migrate at the old reel folder or its edit folder.',
          location: { file: oldDir },
        }),
      ],
    };
  }
  const cutResult = await readOldCut(oldDir);
  if (!cutResult.ok) {
    return { command, findings: cutResult.findings };
  }
  const takesResult = await readOldTakes(oldDir);
  if (!takesResult.ok) {
    return { command, findings: takesResult.findings };
  }
  const { migration: cutMigration } = cutResult;
  const { migration: takesMigration } = takesResult;
  const segmentIds = cutMigration.edit.segments.map((segment) => segment.id);
  const captionsResult = await readOldCaptions(oldDir, segmentIds);
  if (!captionsResult.ok) {
    return { command, findings: captionsResult.findings };
  }
  const soundResult = await readOldSound(oldDir);
  if (!soundResult.ok) {
    return { command, findings: soundResult.findings };
  }
  const scenesResult = await readOldScenes(oldDir, segmentIds);
  if (!scenesResult.ok) {
    return { command, findings: scenesResult.findings };
  }
  const { migration: captionsMigration } = captionsResult;
  const { migration: soundMigration } = soundResult;
  const { migration: scenesMigration } = scenesResult;
  // Architecture section 3.3 freezes edit.yaml at the edit root and the
  // generated files under edit/: an old reel whose cut lives in edit/
  // still migrates to <reel>/edit.yaml, never <reel>/edit/edit.yaml.
  const editRoot = resolveEditRoot(cutMigration.sourceDir);
  const title = takesMigration.title ?? basename(editRoot);
  const choicesPath = join(editRoot, 'edit', 'choices.json');
  const edit = {
    version: 1 as const,
    kind: 'reel' as const,
    preset: args.preset ?? 'base/reel',
    title,
    sources: cutMigration.edit.sources,
    ...(existsSync(choicesPath) ? { choices: 'edit/choices.json' } : {}),
    ...(takesMigration.assignments.length > 0
      ? { takes: { from: takesMigration.assignments } }
      : {}),
    ...(captionsMigration.overrides === undefined
      ? {}
      : { captions: { overrides: captionsMigration.overrides } }),
    ...(scenesMigration.cues.length === 0 ? {} : { cues: scenesMigration.cues }),
    ...(soundMigration.sound === undefined ? {} : { sound: soundMigration.sound }),
    segments: cutMigration.edit.segments,
    ...(cutMigration.edit.overrides === undefined
      ? {}
      : { overrides: cutMigration.edit.overrides }),
  };
  const report = [
    ...cutMigration.report,
    ...takesMigration.report,
    ...captionsMigration.report,
    ...soundMigration.report,
    ...scenesMigration.report,
  ];
  const editPath = join(editRoot, 'edit.yaml');
  const reportPath = join(editRoot, 'edit', 'migration-report.json');
  try {
    await mkdir(join(editRoot, 'edit'), { recursive: true });
    await writeAtomic(editPath, stringifyYamlValue(edit));
    await writeAtomic(
      reportPath,
      `${JSON.stringify({ source: cutMigration.chosenFile, unmapped: report }, null, 2)}\n`,
    );
  } catch (error) {
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot write the migrated edit in ${editRoot}.`,
          hint: 'Check the folder permissions and free space, then run cutroom migrate again.',
          location: { file: editRoot },
          data: { error: error instanceof Error ? error.message : String(error) },
        }),
      ],
    };
  }
  const result: MigrateOutput = {
    editPath,
    reportPath,
    segments: edit.segments.length,
    unmapped: report.length,
  };
  return {
    command,
    result,
    findings: scenesMigration.findings,
    humanLines: [
      `Wrote ${editPath} with ${String(result.segments)} segments and ${String(scenesMigration.cues.length)} cues.`,
      `Migration report: ${reportPath} (${String(result.unmapped)} unmapped items).`,
    ],
  };
}

/**
 * Resolves the edit root from the folder holding the old cut files: the
 * parent when those files sit in an `edit/` folder, otherwise the folder
 * itself.
 *
 * @param sourceDir - Absolute folder the chosen old cut file was read from.
 * @returns The folder that holds `edit.yaml`.
 */
function resolveEditRoot(sourceDir: string): string {
  return basename(sourceDir) === 'edit' ? dirname(sourceDir) : sourceDir;
}

/**
 * Writes one text file atomically: a sibling temporary file renamed over
 * the final name, so a crash never leaves a partial file (C4).
 *
 * @param path - Final absolute path.
 * @param text - File content.
 */
async function writeAtomic(path: string, text: string): Promise<void> {
  const temporaryPath = `${path}.tmp-${String(process.pid)}`;
  await writeFile(temporaryPath, text, 'utf8');
  await rename(temporaryPath, path);
  await access(path);
}
