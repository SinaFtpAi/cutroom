import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { loadYaml } from '@cutwright/schema';
import { ExportService, FileVersionStore, VersionService } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Environment variable naming the CLI datastore file (dev seam). */
export const DATA_FILE_ENV = 'CUTWRIGHT_DATA_FILE';

/** Environment variable naming the configured git mirror working tree. */
export const EXPORT_GIT_MIRROR_ENV = 'CUTWRIGHT_EXPORT_GIT_MIRROR';

/**
 * Resolves the JSON datastore shared by the CLI pull, push and export
 * commands: `CUTWRIGHT_DATA_FILE` when set, else
 * `<workspace>/.cutwright/datastore.json` (gitignored with `.cutwright/`).
 * Development seam until the PostgreSQL stores land, matching the
 * accounts file of `cutwright serve --dev`.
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
  return join(root, '.cutwright', 'datastore.json');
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

/** Arguments of {@link exportCommand}: optional `--dir` and `--config`. */
export interface ExportArgs {
  /** Destination folder as typed; defaults to `./export`. */
  dir?: string | undefined;
  /** Factory config file naming `export.dir` and `export.git_mirror`. */
  config?: string | undefined;
}

/** Narrows an unknown YAML value to a plain record, or undefined. */
function recordAt(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads one non-empty string key from a record, or undefined. */
function stringAt(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Reads the optional `export` block from a factory config. Returns the
 * destination and git mirror, an error outcome, or undefined when no
 * config path was given.
 *
 * @param configPath - `--config` value as typed, or undefined.
 * @param context - Run context (cwd).
 * @returns Resolved export settings, refusal outcome, or undefined.
 */
async function exportConfigFrom(
  configPath: string | undefined,
  context: CommandContext,
): Promise<
  { dir: string | undefined; gitMirror: string | null | undefined } | CommandOutcome | undefined
> {
  if (configPath === undefined) {
    return undefined;
  }
  const resolvedPath = resolve(context.cwd, configPath);
  let configText: string;
  try {
    configText = await readFile(resolvedPath, 'utf8');
  } catch {
    return {
      command: 'export',
      findings: [
        finding('CR-E9505', {
          message: `Could not read factory config at ${resolvedPath}.`,
          hint: 'Pass an existing factory.yaml with --config, or omit --config to use --dir.',
        }),
      ],
    };
  }
  const loaded = loadYaml(configText, { file: resolvedPath, env: {}, envAllowedKeyPaths: [] });
  if (loaded.findings.length > 0 || loaded.data === undefined) {
    return {
      command: 'export',
      findings: [
        finding('CR-E9505', {
          message: `Factory config at ${resolvedPath} is not valid YAML.`,
          hint: 'Fix the YAML syntax in the factory config, then run the export again.',
        }),
      ],
    };
  }
  const root = recordAt(loaded.data);
  if (root === undefined) {
    return {
      command: 'export',
      findings: [
        finding('CR-E9505', {
          message: 'Factory config must be a YAML mapping.',
          hint: 'Fix the factory config to a mapping with an export block.',
        }),
      ],
    };
  }
  if (root.export === undefined) {
    return { dir: undefined, gitMirror: undefined };
  }
  const exportBlock = recordAt(root.export);
  if (exportBlock === undefined) {
    return {
      command: 'export',
      findings: [
        finding('CR-E9505', {
          message: 'Factory config export must be a mapping.',
          hint: 'Set export to an object with dir and git_mirror.',
        }),
      ],
    };
  }
  let dir: string | undefined;
  if (exportBlock.dir !== undefined) {
    const configuredDir = stringAt(exportBlock, 'dir');
    if (configuredDir === undefined) {
      return {
        command: 'export',
        findings: [
          finding('CR-E9505', {
            message: 'Factory config export.dir must be a non-empty string.',
            hint: 'Set export.dir to the destination folder path.',
          }),
        ],
      };
    }
    dir = resolve(context.cwd, configuredDir);
  }
  let gitMirror: string | null | undefined;
  if (exportBlock.git_mirror !== undefined) {
    if (exportBlock.git_mirror === null) {
      gitMirror = null;
    } else {
      const configuredMirror = stringAt(exportBlock, 'git_mirror');
      if (configuredMirror === undefined) {
        return {
          command: 'export',
          findings: [
            finding('CR-E9505', {
              message: 'Factory config export.git_mirror must be a non-empty string or null.',
              hint: 'Set export.git_mirror to a git working tree path or null to skip the mirror.',
            }),
          ],
        };
      }
      gitMirror = configuredMirror;
    }
  }
  return { dir, gitMirror };
}

/**
 * `cutwright export [--dir <path>] [--config <file>]`: writes every format
 * and edit as the plain files of `spec.md` section 1.1, never media, and
 * commits and pushes them to the configured git mirror. The factory
 * config's `export.dir` and `export.git_mirror` supply defaults;
 * `--dir` overrides the destination, and `CUTWRIGHT_EXPORT_GIT_MIRROR`
 * remains a development override when no config sets the mirror.
 *
 * @param args - Optional destination folder and factory config path.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: written files, counts and mirror result, or the finding.
 */
export async function exportCommand(
  args: ExportArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'export';
  const fromConfig = await exportConfigFrom(args.config, context);
  if (fromConfig !== undefined && 'findings' in fromConfig) {
    return fromConfig;
  }
  const directory =
    args.dir !== undefined
      ? resolve(context.cwd, args.dir)
      : (fromConfig?.dir ?? resolve(context.cwd, 'export'));
  const envMirror = context.env[EXPORT_GIT_MIRROR_ENV]?.trim();
  const configuredMirror = fromConfig?.gitMirror;
  const gitMirror = configuredMirror === undefined ? envMirror : (configuredMirror ?? undefined);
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
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}
