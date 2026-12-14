import { join, resolve } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { ExportService, FileVersionStore, VersionService } from '@cutroom/server';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Environment variable naming the CLI datastore file (dev seam). */
export const DATA_FILE_ENV = 'CUTROOM_DATA_FILE';

/** Environment variable naming the configured git mirror working tree. */
export const EXPORT_GIT_MIRROR_ENV = 'CUTROOM_EXPORT_GIT_MIRROR';

/**
 * Resolves the JSON datastore shared by the CLI pull, push and export
 * commands: `CUTROOM_DATA_FILE` when set, else
 * `<workspace>/.cutroom/datastore.json` (gitignored with `.cutroom/`).
 * Development seam until the PostgreSQL stores land, matching the
 * accounts file of `cutroom serve --dev`.
 *
 * @param context - Run context (cwd, optional workspace, environment).
 * @returns The absolute datastore file path.
 */
export function cliDataFile(context: CommandContext): string {
  const configured = context.env[DATA_FILE_ENV]?.trim();
  if (configured !== undefined && configured !== '') {
    return resolve(context.cwd, configured);
  }
  const root =
    context.workspaceDir === undefined ? context.cwd : resolve(context.cwd, context.workspaceDir);
  return join(root, '.cutroom', 'datastore.json');
}

/**
 * Builds the version service over the CLI datastore for one command.
 *
 * @param context - Run context.
 * @returns A service backed by the file store.
 */
export function versionServiceForCli(context: CommandContext): VersionService {
  return new VersionService({ store: new FileVersionStore(cliDataFile(context)) });
}

/** Arguments of {@link exportCommand}: optional `--dir` destination. */
export interface ExportArgs {
  /** Destination folder as typed; defaults to `./export`. */
  dir?: string | undefined;
}

/**
 * `cutroom export [--dir <path>]`: writes every format and edit as the
 * plain files of `spec.md` section 1.1, never media, and commits and
 * pushes them to the configured git mirror when
 * `CUTROOM_EXPORT_GIT_MIRROR` names one.
 *
 * @param args - Optional destination folder.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: written files, counts and mirror result, or the finding.
 */
export async function exportCommand(
  args: ExportArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'export';
  const directory = resolve(context.cwd, args.dir ?? 'export');
  const gitMirror = context.env[EXPORT_GIT_MIRROR_ENV]?.trim();
  try {
    const exporter = new ExportService({ versions: versionServiceForCli(context) });
    const exported = await exporter.exportAll({
      dir: directory,
      ...(gitMirror !== undefined && gitMirror !== '' ? { gitMirror } : {}),
    });
    return {
      command,
      result: {
        dir: exported.dir,
        files: exported.files,
        formats: exported.formats,
        edits: exported.edits,
        ...(exported.gitMirror !== undefined ? { gitMirror: exported.gitMirror } : {}),
      },
      findings: [],
      humanLines: [
        `Exported ${String(exported.formats)} formats and ${String(exported.edits)} edits to ${exported.dir} (${String(exported.files.length)} files)`,
      ],
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}
