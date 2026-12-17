import { readFile, lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { UsageWindow, UsageWindowKind } from '../adapter.js';
import { asRecord, numberField, parseJsonObject, stringField } from './cli-parsers.js';

/**
 * Cache labels the kit usage popup writes, mapped to contract windows.
 * `5-hour` and `weekly` are the labels `scripts/usage.py` stores.
 */
const CACHE_WINDOW_KINDS: Readonly<Record<string, UsageWindowKind>> = {
  '5-hour': '5h',
  '5h': '5h',
  day: 'day',
  weekly: 'week',
  week: 'week',
};

/**
 * Reads usage windows from one kit usage-cache JSON text
 * (`{updated, windows:[{label, percent, resets_at}]}` with epoch-second
 * times), the files `scripts/usage.py` statusline writes for Claude and
 * agy. Percent-used becomes `used` against a limit of 100. Unreadable
 * caches and malformed entries yield no windows, never an exception.
 *
 * @param text - Cache file content.
 * @param account - Account name to stamp on each window.
 * @param provider - Adapter name to stamp on each window.
 * @returns The valid windows, in cache order.
 */
export function usageWindowsFromCache(
  text: string,
  account: string,
  provider: string,
): UsageWindow[] {
  const root = parseJsonObject(text);
  if (root === undefined) {
    return [];
  }
  const updated = numberField(root, 'updated');
  const sampledAt =
    updated === undefined ? new Date().toISOString() : new Date(updated * 1000).toISOString();
  const rawWindows: unknown = root.windows;
  if (!Array.isArray(rawWindows)) {
    return [];
  }
  const windows: UsageWindow[] = [];
  for (const raw of rawWindows) {
    const entry = asRecord(raw);
    if (entry === undefined) {
      continue;
    }
    const label = stringField(entry, 'label');
    const window = label === undefined ? undefined : CACHE_WINDOW_KINDS[label];
    const percent = numberField(entry, 'percent');
    const resetsAtEpoch = numberField(entry, 'resets_at');
    if (window === undefined || percent === undefined || resetsAtEpoch === undefined) {
      continue;
    }
    windows.push({
      account,
      provider,
      window,
      used: percent,
      limit: 100,
      resetsAt: new Date(resetsAtEpoch * 1000).toISOString(),
      sampledAt,
    });
  }
  return windows;
}

/**
 * Reads one usage-cache file when present, returning no windows when it
 * is missing or unreadable. A cache is a convenience sample, so absence
 * is a normal state before a tool's first turn, not an error.
 *
 * @param path - Cache file path.
 * @param account - Account name to stamp on each window.
 * @param provider - Adapter name to stamp on each window.
 * @returns The cached windows, or an empty list.
 */
export async function usageWindowsFromCacheFile(
  path: string,
  account: string,
  provider: string,
): Promise<UsageWindow[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  return usageWindowsFromCache(text, account, provider);
}

/**
 * The default kit usage-cache folder: `agent-kit/usage` under
 * `XDG_STATE_HOME`, or `~/.local/state` when that is unset. This is the
 * folder `scripts/usage.py` writes its per-account caches into.
 *
 * @param stateDir - State home override from adapter options, when given.
 * @param homeDir - User home used when no state home is known.
 * @returns The usage cache folder path.
 */
export function usageCacheDir(stateDir: string | undefined, homeDir: string): string {
  const base = stateDir ?? process.env.XDG_STATE_HOME ?? join(homeDir, '.local', 'state');
  return join(base, 'agent-kit', 'usage');
}

/**
 * Account names that mean the CLI's own signed-in default profile, so no
 * profile folder switch applies. Anything else names a profile folder
 * the user created (`.claude-<name>`, `.codex-<name>`, `.agy-<name>`),
 * the convention the kit account tooling uses.
 */
const DEFAULT_ACCOUNTS: ReadonlySet<string> = new Set(['', 'default', 'main']);

/**
 * Whether an account name means the CLI's own signed-in default
 * profile (`''`, `default` or `main`), so no profile folder applies.
 * The kit writes the default Claude usage cache as `claude-default.json`
 * and this package treats `main` as default for runs, so all three
 * names must resolve the same way everywhere.
 *
 * @param account - Account name from the ladder step.
 * @returns Whether the account is the default profile.
 */
export function isDefaultAccount(account: string): boolean {
  return DEFAULT_ACCOUNTS.has(account);
}

/**
 * Finds the existing profile folder for a named account, for example
 * `~/.claude-work` for account `work`. Returns `undefined` for the
 * default profile and when the folder does not exist, so the CLI keeps
 * its own default sign-in instead of failing on a missing profile.
 *
 * @param homeDir - User home folder.
 * @param account - Account name from the ladder step.
 * @param prefix - Profile folder prefix including the dot, for example `.claude-`.
 * @returns The profile folder path, or `undefined` to use the default.
 */
export async function existingProfileDir(
  homeDir: string,
  account: string,
  prefix: string,
): Promise<string | undefined> {
  if (DEFAULT_ACCOUNTS.has(account)) {
    return undefined;
  }
  const profile = join(homeDir, `${prefix}${account}`);
  try {
    const info = await stat(profile);
    return info.isDirectory() ? profile : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The expected profile folder of a named account when it does not
 * exist, for example `~/.claude-work` for account `work`. A named
 * ladder account with no folder must fail the run (and sample no
 * usage) instead of silently falling back to the default sign-in,
 * which would burn and meter the wrong account. Returns `undefined`
 * for the default profile, which needs no folder.
 *
 * @param homeDir - User home folder.
 * @param account - Account name from the ladder step.
 * @param prefix - Profile folder prefix including the dot, for example `.claude-`.
 * @returns The missing profile folder path, or `undefined` when the account may run.
 */
export async function missingNamedProfile(
  homeDir: string,
  account: string,
  prefix: string,
): Promise<string | undefined> {
  if (DEFAULT_ACCOUNTS.has(account)) {
    return undefined;
  }
  const existing = await existingProfileDir(homeDir, account, prefix);
  return existing === undefined ? join(homeDir, `${prefix}${account}`) : undefined;
}

/**
 * Command prefixes no sandbox agent may run, copied from the kit's
 * write-mode deny list (`scripts/worker_access.py` `DENIED_COMMANDS`):
 * history-rewriting and publishing git verbs plus privilege and remote
 * tools. Deny beats allow on every CLI that takes these rules.
 */
export const KIT_DENIED_COMMANDS: readonly string[] = [
  'git commit',
  'git push',
  'git reset',
  'git checkout',
  'git switch',
  'git stash',
  'git clean',
  'git rebase',
  'git merge',
  'git branch -D',
  'git worktree',
  'git tag',
  'sudo',
  'su',
  'ssh',
  'scp',
  'rsync',
  'docker',
  'kubectl',
  'gh',
  'glab',
];

/** Git verbs denied in `git -C <sandbox> <verb>` form, mirroring the kit list. */
const KIT_DENIED_GIT_VERBS: readonly string[] = [
  'commit',
  'push',
  'reset',
  'checkout',
  'switch',
  'stash',
  'clean',
  'rebase',
  'merge',
  'branch -D',
  'worktree',
  'tag',
];

/**
 * Every denied command prefix for one sandbox: the kit list plus each
 * denied verb addressed at the sandbox with `git -C`, which the plain
 * prefixes do not cover. Claude and agy both take prefix rules, so
 * this one list feeds `--disallowedTools` and agy `permissions.deny`.
 *
 * @param sandboxDir - Job sandbox folder.
 * @returns Denied command prefixes, in kit order.
 */
export function deniedCommandPrefixes(sandboxDir: string): string[] {
  return [
    ...KIT_DENIED_COMMANDS,
    ...KIT_DENIED_GIT_VERBS.map((verb) => `git -C ${sandboxDir} ${verb}`),
  ];
}

/**
 * The kit accounts state folder (`agent-kit/accounts` under the state
 * home), holding `codex-accounts.json`, the map from Codex
 * `creator_account_id` values to account names that
 * `scripts/accounts.py` maintains.
 *
 * @param stateDir - State home override from adapter options, when given.
 * @param homeDir - User home used when no state home is known.
 * @returns The accounts state folder path.
 */
export function kitAccountsDir(stateDir: string | undefined, homeDir: string): string {
  const base = stateDir ?? process.env.XDG_STATE_HOME ?? join(homeDir, '.local', 'state');
  return join(base, 'agent-kit', 'accounts');
}

/**
 * Whether a signal has aborted by now, read through a helper so a second
 * read after an await is not narrowed away by an earlier check.
 *
 * @param signal - Signal to read.
 * @returns Whether the signal has aborted.
 */
export function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Guards a folder path that an adapter walks (for example Codex session
 * folders) so a missing folder is an empty list, not an exception.
 *
 * @param candidate - Folder path to check.
 * @returns Whether the path is an existing directory.
 */
export async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await lstat(candidate)).isDirectory();
  } catch {
    return false;
  }
}
