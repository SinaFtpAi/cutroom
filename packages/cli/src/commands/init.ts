import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { finding } from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { WORKSPACE_FILE_NAME } from './preset.js';

/** Finding code for a folder that already holds a workspace file. */
const WORKSPACE_EXISTS_CODE = 'CR-E8003';
/** Finding code for a file that cannot be written. */
const FILE_IO_CODE = 'CR-E8004';

/**
 * Derives a workspace name from a folder name: lowercased, with every run
 * of characters outside `[a-z0-9-]` folded to one dash, so the scaffolded
 * file always validates against the workspace schema's id shape.
 *
 * @param folderName - Base name of the target folder.
 * @returns A safe workspace name.
 */
function workspaceNameFromFolder(folderName: string): string {
  const folded = folderName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return folded === '' ? 'workspace' : folded;
}

/**
 * Builds the scaffolded `cutroom.workspace.yaml` content for one name: the
 * smallest workspace that passes `cutroom lint` (version, name, creators,
 * and the presets/blocks folders architecture section 3.1 names).
 *
 * @param name - Workspace name derived from the folder.
 * @returns The file content, ending with a newline.
 */
function scaffoldWorkspaceYaml(name: string): string {
  // Serialized with the YAML library, never by interpolation: a
  // numeric-looking name such as `123` stays a quoted string that
  // parses back as a string, so the scaffolded workspace passes lint
  // (R5b P1 major 11).
  return stringifyYamlValue({
    version: 1,
    name,
    creators: [],
    paths: { presets: 'presets', blocks: 'blocks' },
  });
}

/**
 * Runs `cutroom init [dir]`: creates the folder when needed and scaffolds
 * a valid `cutroom.workspace.yaml` plus its `presets/` and `blocks/`
 * folders. An existing workspace file is never overwritten. The file is
 * written to a temp path and renamed into place, so an interrupted init
 * cannot leave a half-written workspace behind.
 *
 * @param args - Optional target folder (the cwd when omitted).
 * @param context - Run context (cwd the folder resolves against).
 * @returns The outcome: the created paths, or the finding that stopped it.
 */
export function initCommand(args: { dir?: string }, context: CommandContext): CommandOutcome {
  const command = 'init';
  const directory = resolve(context.cwd, args.dir ?? '.');
  const workspaceFile = join(directory, WORKSPACE_FILE_NAME);
  if (existsSync(workspaceFile)) {
    return {
      command,
      findings: [
        finding(WORKSPACE_EXISTS_CODE, {
          message: `A workspace already exists at ${workspaceFile}.`,
          hint: 'Choose another folder, or run cutroom lint in the folder that already has a workspace.',
          location: { file: workspaceFile },
          data: { path: workspaceFile },
        }),
      ],
    };
  }

  const name = workspaceNameFromFolder(basename(directory));
  const tempFile = `${workspaceFile}.tmp`;
  try {
    mkdirSync(join(directory, 'presets'), { recursive: true });
    mkdirSync(join(directory, 'blocks'), { recursive: true });
    writeFileSync(tempFile, scaffoldWorkspaceYaml(name), 'utf8');
    renameSync(tempFile, workspaceFile);
  } catch (error) {
    // The temp path is the only thing that may be left behind; remove it
    // so a failed init leaves the folder as it found it, then report the
    // failure as a finding instead of a stack trace.
    try {
      rmSync(tempFile, { force: true });
    } catch {
      // Best-effort cleanup only: the write finding below is the report.
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create the workspace in ${directory}: ${detail}`,
          hint: 'Check the folder path and its permissions, then run cutroom init again.',
          location: { file: workspaceFile },
          data: { path: workspaceFile },
        }),
      ],
    };
  }

  return {
    command,
    result: { name, directory, workspace: workspaceFile },
    findings: [],
    humanLines: [`Created workspace ${name} at ${workspaceFile}`],
  };
}
