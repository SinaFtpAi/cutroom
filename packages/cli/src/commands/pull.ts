import { resolve } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { pullEdit } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';
import { versionServiceForCli } from './export.js';

/**
 * Arguments of {@link pullCommand}: the edit to pull and the destination
 * workspace folder (the current directory when omitted).
 */
export interface PullArgs {
  /** Edit id on the server data store. */
  editId: string;
  /** Destination folder as typed; defaults to the current directory. */
  dir?: string | undefined;
}

/**
 * `cutwright pull <edit-id> [dir]`: writes one edit and its format into a
 * standalone folder in the `spec.md` section 1.1 layout, recording the
 * pulled version in `.cutwright/pull.json` so a later push can detect a
 * stale base. Media never lands in the folder.
 *
 * @param args - Edit id and optional destination folder.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: pulled paths and version, or the finding.
 */
export async function pullCommand(
  args: PullArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'pull';
  const directory = resolve(context.cwd, args.dir ?? '.');
  try {
    const pulled = await pullEdit(versionServiceForCli(context), args.editId, directory);
    return {
      command,
      result: {
        editId: pulled.editId,
        versionId: pulled.versionId,
        specSha256: pulled.specSha256,
        editFolder: pulled.editFolder,
        directory: pulled.directory,
        files: pulled.files,
      },
      findings: [],
      humanLines: [
        `Pulled edit ${pulled.editId} at version ${pulled.versionId} into ${pulled.editFolder}`,
      ],
    };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}
