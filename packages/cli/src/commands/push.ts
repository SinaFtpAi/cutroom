import { resolve } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { Actor } from '@cutwright/schema';
import { pushEdit } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';
import { versionServiceForCli } from './export.js';

/** Environment variable naming the pushing user (`user:<name>` author). */
export const PUSH_USER_ENV = 'CUTWRIGHT_USER_NAME';

/**
 * Arguments of {@link pushCommand}: the pulled edit folder or workspace
 * folder to push (the current directory when omitted).
 */
export interface PushArgs {
  /** Folder as typed; defaults to the current directory. */
  dir?: string | undefined;
}

/**
 * Resolves the version author for a CLI push: `user:<CUTWRIGHT_USER_NAME>`
 * when the environment names a user, else the generic `user:cli`.
 *
 * @param context - Run context with the environment.
 * @returns A valid version actor.
 */
function pushActor(context: CommandContext): Actor {
  const name = context.env[PUSH_USER_ENV]?.trim();
  const actor: Actor = name !== undefined && name !== '' ? `user:${name}` : 'user:cli';
  return actor;
}

/**
 * `cutwright push [dir]`: reads the one pulled edit folder under `dir` and
 * writes its edited `edit.yaml` back as a new version. A base version
 * that is no longer the edit's latest version is refused with
 * `CR-E9631`, so two writers never silently overwrite each other.
 *
 * @param args - Optional folder argument.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: the new version, or the finding.
 */
export async function pushCommand(
  args: PushArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'push';
  const directory = resolve(context.cwd, args.dir ?? '.');
  try {
    const pushed = await pushEdit(versionServiceForCli(context), directory, {
      actor: pushActor(context),
    });
    const version = pushed.version;
    return {
      command,
      result: {
        editId: pushed.editId,
        baseVersionId: pushed.baseVersionId,
        versionId: version.id,
        parentId: version.parentId,
        specSha256: version.specSha256,
        author: version.author,
        reason: version.reason,
        createdAt: version.createdAt,
      },
      findings: [],
      humanLines: [
        `Pushed edit ${pushed.editId} as version ${version.id} (parent ${version.parentId ?? 'none'})`,
      ],
    };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}
