import { execFile } from 'node:child_process';
import { copyFile, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import { GIT_MIRROR_CODE } from '../versions/codes.js';

/** Files staged per `git add` call, well under the OS argument limit. */
const GIT_ADD_BATCH_SIZE = 200;

/** Outcome of mirroring one export into a git repository. */
export interface GitMirrorResult {
  /** Mirror working tree path as configured. */
  path: string;
  /** New commit SHA, or null when the export made no change. */
  commit: string | null;
  /** Whether the export changed the mirror and committed it. */
  changed: boolean;
  /** Whether the commit was pushed to the mirror's `origin` remote. */
  pushed: boolean;
}

/** One finished git invocation. */
interface GitOutput {
  /** Exit code, 0 on success. */
  code: number;
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

/**
 * Builds the finding for a failed mirror operation without ever quoting
 * a remote URL (it may carry credentials).
 *
 * @param mirrorPath - Configured mirror path.
 * @param detail - What failed, without a URL.
 * @param cause - Underlying error, when known.
 * @returns The CutwrightError.
 */
function mirrorError(mirrorPath: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(GIT_MIRROR_CODE, {
    message: `The git mirror at ${mirrorPath} ${detail}.`,
    hint: 'Point export.git_mirror at a writable git working tree, or leave it null to skip the mirror.',
    data: { mirrorPath },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Runs one git subcommand in a directory without a shell.
 *
 * @param args - Git arguments.
 * @param cwd - Directory to run in.
 * @returns Exit code and output streams.
 */
function runGit(args: readonly string[], cwd: string): Promise<GitOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      [...args],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === 'number') {
          resolvePromise({ code: error.code, stdout, stderr });
          return;
        }
        rejectPromise(error instanceof Error ? error : new Error('git could not run'));
      },
    );
  });
}

/**
 * Builds a cause for a non-zero git exit without quoting stderr, because
 * git may echo a remote URL carrying credentials there.
 *
 * @param args - Git arguments that failed.
 * @param code - Exit code reported by git.
 * @returns An Error naming only the git subcommand and exit code.
 */
function gitExitError(args: readonly string[], code: number): Error {
  return new Error(`git ${args[0] ?? 'command'} exited with code ${String(code)}`);
}

/**
 * Runs one git subcommand whose non-zero exit is expected, mapping spawn
 * failures and timeouts to `CR-E9635` with their cause.
 *
 * @param args - Git arguments.
 * @param cwd - Mirror working tree.
 * @param detail - What failed, for the finding.
 * @returns Exit code and output streams.
 * @throws {CutwrightError} `CR-E9635` when git cannot spawn or times out.
 */
async function runGitResult(
  args: readonly string[],
  cwd: string,
  detail: string,
): Promise<GitOutput> {
  try {
    return await runGit(args, cwd);
  } catch (error) {
    throw mirrorError(cwd, detail, error);
  }
}

/**
 * Runs one git subcommand that must exit zero, mapping spawn failures,
 * timeouts and non-zero exits to `CR-E9635` with their cause.
 *
 * @param args - Git arguments.
 * @param cwd - Mirror working tree.
 * @param detail - What failed, for the finding.
 * @returns The successful git output.
 * @throws {CutwrightError} `CR-E9635` when git cannot spawn, times out or exits non-zero.
 */
async function runGitChecked(
  args: readonly string[],
  cwd: string,
  detail: string,
): Promise<GitOutput> {
  const output = await runGitResult(args, cwd, detail);
  if (output.code !== 0) {
    throw mirrorError(cwd, detail, gitExitError(args, output.code));
  }
  return output;
}

/**
 * Mirrors one plain-file export into a git working tree and commits it,
 * pushing to the mirror's `origin` remote when one is configured
 * (`factory.md` section 2, `architecture.md` section 17 `git_mirror`).
 * Only the exported text files are staged; stale tracked files under
 * the managed folders are removed so the mirror equals the export.
 *
 * @param exportDir - Export directory holding the finished plain files.
 * @param mirrorPath - Git working tree configured as the mirror.
 * @param files - Relative POSIX file paths written by the export.
 * @param now - Export time used in the commit message.
 * @returns The commit and push outcome.
 */
export async function mirrorExportToGit(
  exportDir: string,
  mirrorPath: string,
  files: readonly string[],
  now: Date,
): Promise<GitMirrorResult> {
  const insideArgs = ['rev-parse', '--is-inside-work-tree'];
  const inside = await runGitResult(insideArgs, mirrorPath, 'is not a git working tree');
  if (!(inside.code === 0 && inside.stdout.trim() === 'true')) {
    throw mirrorError(
      mirrorPath,
      'is not a git working tree',
      inside.code === 0
        ? new Error('git rev-parse did not confirm a work tree')
        : gitExitError(insideArgs, inside.code),
    );
  }

  // Copy the export files over the mirror working tree first.
  for (const relativePath of files) {
    const source = join(exportDir, ...relativePath.split('/'));
    const target = join(mirrorPath, ...relativePath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }

  const listed = await runGitChecked(
    ['ls-files', '-z'],
    mirrorPath,
    'could not list its tracked files',
  );
  const expected = new Set(files);
  const managedRoots = ['presets/', 'formats/', 'creators/', 'cutwright.workspace.yaml'];
  const tracked = listed.stdout.split('\0').filter((path) => path !== '');
  for (const path of tracked) {
    if (!managedRoots.some((root) => path === root || path.startsWith(root))) {
      continue;
    }
    if (!expected.has(path)) {
      await unlink(join(mirrorPath, ...path.split('/'))).catch(() => undefined);
      await runGitChecked(
        ['rm', '--quiet', '--ignore-unmatch', '--', path],
        mirrorPath,
        'could not remove a stale tracked file',
      );
    }
  }

  for (let start = 0; start < files.length; start += GIT_ADD_BATCH_SIZE) {
    const batch = files.slice(start, start + GIT_ADD_BATCH_SIZE);
    await runGitChecked(['add', '--', ...batch], mirrorPath, 'could not stage the exported files');
  }

  const stagedArgs = ['diff', '--cached', '--quiet'];
  const staged = await runGitResult(stagedArgs, mirrorPath, 'could not check its staged changes');
  if (staged.code !== 0 && staged.code !== 1) {
    throw mirrorError(
      mirrorPath,
      'could not check its staged changes',
      gitExitError(stagedArgs, staged.code),
    );
  }

  let commit: string | null = null;
  let changed = false;
  if (staged.code === 1) {
    await runGitChecked(
      [
        '-c',
        'user.name=Cutwright',
        '-c',
        'user.email=cutwright@localhost',
        'commit',
        '--quiet',
        '-m',
        `Nightly export ${now.toISOString()}`,
      ],
      mirrorPath,
      'could not commit the export',
    );
    const head = await runGitChecked(
      ['rev-parse', 'HEAD'],
      mirrorPath,
      'could not read its new commit',
    );
    commit = head.stdout.trim();
    changed = true;
  }

  let pushed = false;
  const remote = await runGitResult(
    ['remote', 'get-url', 'origin'],
    mirrorPath,
    'could not read its origin remote',
  );
  if (remote.code === 0) {
    let shouldPush = changed;
    if (!shouldPush) {
      // Retry a commit left ahead by an earlier failed push; the remote
      // tracking ref stayed behind when that push failed.
      const ahead = await runGitChecked(
        ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'],
        mirrorPath,
        'could not check whether its branch is ahead of origin',
      );
      shouldPush = Number.parseInt(ahead.stdout.trim(), 10) > 0;
    }
    if (shouldPush) {
      const branchArgs = ['symbolic-ref', '--quiet', '--short', 'HEAD'];
      const branch = await runGitResult(branchArgs, mirrorPath, 'could not read its branch');
      const branchName = branch.code === 0 ? branch.stdout.trim() : '';
      if (branchName === '') {
        throw mirrorError(
          mirrorPath,
          'is on a detached HEAD and cannot push',
          branch.code === 0
            ? new Error('HEAD is not on a branch')
            : gitExitError(branchArgs, branch.code),
        );
      }
      const pushArgs = ['push', '--quiet', 'origin', `HEAD:refs/heads/${branchName}`];
      await runGitChecked(pushArgs, mirrorPath, 'could not push the export to its origin remote');
      pushed = true;
    }
  }
  return { path: mirrorPath, commit, changed, pushed };
}
