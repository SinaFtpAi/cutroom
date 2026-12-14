import { execFile } from 'node:child_process';
import { copyFile, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';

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
 * @returns The CutroomError.
 */
function mirrorError(mirrorPath: string, detail: string): CutroomError {
  return new CutroomError(
    finding(GIT_MIRROR_CODE, {
      message: `The git mirror at ${mirrorPath} ${detail}.`,
      hint: 'Point export.git_mirror at a writable git working tree, or leave it null to skip the mirror.',
      data: { mirrorPath },
    }),
  );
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
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], mirrorPath).catch(() => null);
  if (!(inside?.code === 0 && inside.stdout.trim() === 'true')) {
    throw mirrorError(mirrorPath, 'is not a git working tree');
  }

  // Copy the export files over the mirror working tree first.
  for (const relativePath of files) {
    const source = join(exportDir, ...relativePath.split('/'));
    const target = join(mirrorPath, ...relativePath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }

  const listed = await runGit(['ls-files', '-z'], mirrorPath);
  if (listed.code !== 0) {
    throw mirrorError(mirrorPath, 'could not list its tracked files');
  }
  const expected = new Set(files);
  const managedRoots = ['presets/', 'formats/', 'creators/', 'cutroom.workspace.yaml'];
  const tracked = listed.stdout.split('\0').filter((path) => path !== '');
  for (const path of tracked) {
    if (!managedRoots.some((root) => path === root || path.startsWith(root))) {
      continue;
    }
    if (!expected.has(path)) {
      await unlink(join(mirrorPath, ...path.split('/'))).catch(() => undefined);
      await runGit(['rm', '--quiet', '--ignore-unmatch', '--', path], mirrorPath);
    }
  }

  for (let start = 0; start < files.length; start += GIT_ADD_BATCH_SIZE) {
    const batch = files.slice(start, start + GIT_ADD_BATCH_SIZE);
    const added = await runGit(['add', '--', ...batch], mirrorPath);
    if (added.code !== 0) {
      throw mirrorError(mirrorPath, 'could not stage the exported files');
    }
  }

  const staged = await runGit(['diff', '--cached', '--quiet'], mirrorPath);
  if (staged.code === 0) {
    return { path: mirrorPath, commit: null, changed: false, pushed: false };
  }
  if (staged.code !== 1) {
    throw mirrorError(mirrorPath, 'could not check its staged changes');
  }

  const committed = await runGit(
    [
      '-c',
      'user.name=Cutroom',
      '-c',
      'user.email=cutroom@localhost',
      'commit',
      '--quiet',
      '-m',
      `Nightly export ${now.toISOString()}`,
    ],
    mirrorPath,
  );
  if (committed.code !== 0) {
    throw mirrorError(mirrorPath, 'could not commit the export');
  }
  const head = await runGit(['rev-parse', 'HEAD'], mirrorPath);
  if (head.code !== 0) {
    throw mirrorError(mirrorPath, 'could not read its new commit');
  }
  const commit = head.stdout.trim();

  let pushed = false;
  const remote = await runGit(['remote', 'get-url', 'origin'], mirrorPath);
  if (remote.code === 0) {
    const branch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], mirrorPath);
    const branchName = branch.code === 0 ? branch.stdout.trim() : '';
    if (branchName === '') {
      throw mirrorError(mirrorPath, 'is on a detached HEAD and cannot push');
    }
    const pushedResult = await runGit(
      ['push', '--quiet', 'origin', `HEAD:refs/heads/${branchName}`],
      mirrorPath,
    );
    if (pushedResult.code !== 0) {
      throw mirrorError(mirrorPath, 'could not push the export to its origin remote');
    }
    pushed = true;
  }
  return { path: mirrorPath, commit, changed: true, pushed };
}
