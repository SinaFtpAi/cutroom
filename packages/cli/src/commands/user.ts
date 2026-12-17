import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { AuthService, FileAccountStore } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Environment variable carrying a new account password (never printed). */
export const USER_PASSWORD_ENV = 'CUTWRIGHT_USER_PASSWORD';

/** Environment variable overriding the dev account file path. */
export const ACCOUNTS_FILE_ENV = 'CUTWRIGHT_ACCOUNTS_FILE';

/**
 * Environment variable naming the server state directory. The
 * production units set it to `/srv/cutwright/state`, outside every
 * release folder, so accounts and sessions survive upgrades and
 * rollbacks never resurrect revoked sessions (fix round).
 */
export const STATE_DIR_ENV = 'CUTWRIGHT_STATE_DIR';

/**
 * Resolves the account file: `CUTWRIGHT_ACCOUNTS_FILE` when set, else
 * `<CUTWRIGHT_STATE_DIR>/accounts.json` when that env var is set, else
 * `<workspace>/.cutwright/accounts.json` (gitignored with `.cutwright/`).
 * The same resolution serves `cutwright serve` and `cutwright user`, so
 * accounts added here can sign in there, and the production units
 * pin the state directory outside the release symlink.
 *
 * @param context - Run context (cwd, optional workspace, environment).
 * @returns The absolute accounts file path.
 */
export function accountsFileFor(context: CommandContext): string {
  const configured = context.env[ACCOUNTS_FILE_ENV];
  if (typeof configured === 'string' && configured !== '') {
    return configured;
  }
  const stateDir = context.env[STATE_DIR_ENV];
  if (typeof stateDir === 'string' && stateDir !== '') {
    return join(stateDir, 'accounts.json');
  }
  const root = context.workspaceDir ?? context.cwd;
  return join(root, '.cutwright', 'accounts.json');
}

/**
 * Builds the auth service over the dev account file for one command.
 *
 * @param context - Run context.
 * @returns A service backed by the file store.
 */
function userService(context: CommandContext): AuthService {
  return new AuthService(new FileAccountStore(accountsFileFor(context)));
}

/**
 * Reads the new password from `CUTWRIGHT_USER_PASSWORD`; a missing or
 * empty value is a finding, never a prompt, so scripts stay headless
 * and the secret never reaches argv or the terminal.
 *
 * @param context - Run context carrying the environment.
 * @param command - Envelope command name for the outcome.
 * @returns The password, or an outcome to return instead.
 */
function passwordFromEnvironment(
  context: CommandContext,
  command: string,
): string | CommandOutcome {
  const password = context.env[USER_PASSWORD_ENV];
  if (typeof password !== 'string' || password === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: 'No password given.',
          hint: `Set ${USER_PASSWORD_ENV} in the environment for this command; the value is never printed.`,
        }),
      ],
    };
  }
  return password;
}

/**
 * Turns a thrown auth error into the command outcome (`CR-E9507`
 * unknown user, `CR-E9508` name taken, from `@cutwright/server`).
 *
 * @param error - The thrown value.
 * @param command - Envelope command name.
 * @returns The outcome carrying the finding.
 */
function outcomeForError(error: unknown, command: string): CommandOutcome {
  if (error instanceof CutwrightError) {
    return { command, findings: [error.finding] };
  }
  throw error;
}

/**
 * `cutwright user add <name>`: creates one dev account (role viewer,
 * the safe default until a role flag or factory config exists) with
 * the password from `CUTWRIGHT_USER_PASSWORD`.
 *
 * @param name - Sign-in name for the new account.
 * @param context - Run context (environment, workspace).
 * @returns The outcome: the public user view, or the finding.
 */
export async function userAddCommand(
  name: string,
  context: CommandContext,
): Promise<CommandOutcome> {
  if (name.trim() === '') {
    return {
      command: 'user add',
      findings: [
        finding('CR-E9505', {
          message: 'Invalid request: name is required.',
          hint: 'Run cutwright user add <name> with the sign-in name as the argument.',
        }),
      ],
    };
  }
  const password = passwordFromEnvironment(context, 'user add');
  if (typeof password !== 'string') {
    return password;
  }
  try {
    const user = await userService(context).createUser({
      name,
      displayName: name,
      password,
      role: 'viewer',
      isAdmin: false,
    });
    return {
      command: 'user add',
      result: {
        id: user.id,
        name: user.name,
        displayName: user.displayName,
        role: user.role,
        isAdmin: user.isAdmin,
        disabled: user.disabledAt !== null,
      },
      findings: [],
      humanLines: [`created user ${user.name} (role viewer)`],
    };
  } catch (error) {
    return outcomeForError(error, 'user add');
  }
}

/**
 * `cutwright user list`: every dev account as a public view (names and
 * roles only, never password hashes).
 *
 * @param context - Run context (environment, workspace).
 * @returns The outcome: the public user list.
 */
export async function userListCommand(context: CommandContext): Promise<CommandOutcome> {
  const users = await userService(context).listUsers();
  return {
    command: 'user list',
    result: users,
    findings: [],
    humanLines:
      users.length === 0
        ? ['no users yet']
        : users.map((user) => `${user.name} (role ${user.role}${user.isAdmin ? ', admin' : ''})`),
  };
}

/**
 * `cutwright user password <name>`: replaces one account's password
 * with `CUTWRIGHT_USER_PASSWORD` and signs its old sessions out.
 *
 * @param name - Sign-in name to update.
 * @param context - Run context (environment, workspace).
 * @returns The outcome: confirmation, or `CR-E9507` when unknown.
 */
export async function userPasswordCommand(
  name: string,
  context: CommandContext,
): Promise<CommandOutcome> {
  const password = passwordFromEnvironment(context, 'user password');
  if (typeof password !== 'string') {
    return password;
  }
  try {
    await userService(context).setPasswordByName(name, password);
    return {
      command: 'user password',
      result: { name, passwordChanged: true },
      findings: [],
      humanLines: [`password changed for ${name}`],
    };
  } catch (error) {
    return outcomeForError(error, 'user password');
  }
}
