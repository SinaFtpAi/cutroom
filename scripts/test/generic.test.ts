import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P14.08 part a, the generic check (constitution
 * C17): `scripts/check-generic.mjs` must fail on a banned word or private
 * path outside the excluded places, must never print the banned term it
 * matched, and must report SKIP (never PASS) when no banned list is named
 * by `CUTWRIGHT_BANNED_FILE`.
 *
 * Every fake banned term below is invented and assembled at runtime from
 * fragments, so this test file itself never carries a contiguous banned
 * string and stays green under the real check. The banned lists used by
 * the CLI tests live in a scratch folder outside the scratch repository,
 * exactly like the real list lives outside this repository.
 *
 * The checker module is loaded by URL and narrowed from `unknown` because
 * the strict TypeScript config cannot type a bare `.mjs` import (TS7016).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** One generic-check finding: where it is and which pattern, never the term. */
interface GenericFinding {
  filePath: string;
  lineNumber: number;
  patternIndex: number;
}

/** One parsed banned-list entry, narrowed to the fields tests assert on. */
interface BannedEntry {
  patternIndex: number;
  kind: string;
}

/** Narrowed type of the dynamically loaded `scripts/check-generic.mjs`. */
interface GenericCheckerModule {
  parseBannedList: (text: string) => {
    entries: BannedEntry[];
    errors: { lineNumber: number; reason: string }[];
  };
  isExcludedPath: (filePath: string) => boolean;
  scanText: (text: string, filePath: string, entries: BannedEntry[]) => GenericFinding[];
  scanPath: (filePath: string, entries: BannedEntry[]) => GenericFinding[];
}

/**
 * Join fragments into one runtime string. Fake banned terms are built this
 * way so no contiguous banned text ever appears in this source file.
 *
 * @param parts - The fragments to concatenate.
 * @returns The assembled runtime string (never staged by these tests).
 */
function assemble(...parts: string[]): string {
  return parts.join('');
}

/** Invented banned literal, assembled at runtime only. */
const fakeTerm = assemble('glo', 'bex');

/** Invented private path prefix used by the path-pattern cases. */
const fakePrivatePrefix = assemble('/srv/planted-', 'private');

/**
 * Load `scripts/check-generic.mjs` by URL and narrow its exports. Loading by
 * URL with a computed specifier avoids TS7016 for the untyped `.mjs` import
 * under the strict root tsconfig.
 *
 * @returns The narrowed checker module.
 */
async function loadGenericCheckerModule(): Promise<GenericCheckerModule> {
  const moduleUrl = new URL('../check-generic.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    throw new Error('check-generic.mjs module must be a plain object');
  }
  const record = loaded as Record<string, unknown>;
  const required = ['parseBannedList', 'isExcludedPath', 'scanText', 'scanPath'] as const;
  for (const name of required) {
    if (typeof record[name] !== 'function') {
      throw new Error(`check-generic.mjs must export a ${name} function`);
    }
  }
  return {
    parseBannedList: record.parseBannedList as GenericCheckerModule['parseBannedList'],
    isExcludedPath: record.isExcludedPath as GenericCheckerModule['isExcludedPath'],
    scanText: record.scanText as GenericCheckerModule['scanText'],
    scanPath: record.scanPath as GenericCheckerModule['scanPath'],
  };
}

/**
 * Parses a two-entry list (one fake literal, one fake private path regex)
 * through the real parser, for the scan cases below.
 *
 * @returns The parsed module and its entries.
 */
async function checkerWithFakeList(): Promise<{
  checker: GenericCheckerModule;
  entries: BannedEntry[];
}> {
  const checker = await loadGenericCheckerModule();
  const listText = [fakeTerm, `re:^${fakePrivatePrefix}/`].join('\n');
  const parsed = checker.parseBannedList(listText);
  expect(parsed.errors).toEqual([]);
  return { checker, entries: parsed.entries };
}

describe('parseBannedList', () => {
  it('parses literals and re: patterns, skipping blanks and comments', async () => {
    const checker = await loadGenericCheckerModule();
    const parsed = checker.parseBannedList(
      ['# a comment', '', `  ${fakeTerm}  `, `re:^${fakePrivatePrefix}/`, ''].join('\n'),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.entries.map((entry) => [entry.patternIndex, entry.kind])).toEqual([
      [1, 'literal'],
      [2, 'regex'],
    ]);
  });

  it('reports an invalid regex by line number without echoing the pattern', async () => {
    const checker = await loadGenericCheckerModule();
    const broken = assemble('re:(', 'globex');
    const parsed = checker.parseBannedList([fakeTerm, broken].join('\n'));
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.errors).toEqual([{ lineNumber: 2, reason: 'invalid-regex' }]);
    expect(JSON.stringify(parsed)).not.toContain(broken);
  });
});

describe('isExcludedPath', () => {
  it.each([
    'plan/tasks/P14.md',
    'plan/notes.txt',
    'fixtures.manifest.yaml',
    'tests/fixtures/fixtures.manifest.yaml',
    'packages/nodes/test/grade.real.test.ts',
    'py/tools/transcribe/tests/test_taraneh_ct2_int8_real.py',
    'scripts/fixtures.mjs',
    'scripts/test/fixtures.test.ts',
  ])('excludes %s', async (filePath) => {
    const checker = await loadGenericCheckerModule();
    expect(checker.isExcludedPath(filePath)).toBe(true);
  });

  it.each(['packages/core/src/index.ts', 'scripts/ci.sh', 'docs/guide.md', 'plan.txt'])(
    'does not exclude %s',
    async (filePath) => {
      const checker = await loadGenericCheckerModule();
      expect(checker.isExcludedPath(filePath)).toBe(false);
    },
  );
});

describe('scanText and scanPath', () => {
  it('flags a banned literal case-insensitively with file:line and pattern index only', async () => {
    const { checker, entries } = await checkerWithFakeList();
    const text = ['an innocent line', `made by ${fakeTerm.toUpperCase()} today`].join('\n');
    const findings = checker.scanText(text, 'docs/example.md', entries);
    expect(findings).toEqual([{ filePath: 'docs/example.md', lineNumber: 2, patternIndex: 1 }]);
    expect(JSON.stringify(findings)).not.toContain(fakeTerm);
  });

  it('matches a literal only on word edges, not inside a longer identifier', async () => {
    const { checker, entries } = await checkerWithFakeList();
    expect(
      checker.scanText(`x${fakeTerm}y\n${fakeTerm}_codes\n`, 'docs/example.md', entries),
    ).toEqual([]);
    expect(checker.scanText(`${fakeTerm}/reel\n`, 'docs/example.md', entries)).toEqual([
      { filePath: 'docs/example.md', lineNumber: 1, patternIndex: 1 },
    ]);
  });

  it('flags a private path pattern in text and in the file path itself', async () => {
    const { checker, entries } = await checkerWithFakeList();
    const textFindings = checker.scanText(
      `${fakePrivatePrefix}/reel-01.mp4 was here\n`,
      'docs/example.md',
      entries,
    );
    expect(textFindings).toEqual([{ filePath: 'docs/example.md', lineNumber: 1, patternIndex: 2 }]);
    const pathFindings = checker.scanPath('exports/video.mp4', entries);
    expect(pathFindings).toEqual([]);
    const matchingPath = checker.scanPath(`${fakePrivatePrefix}/reel-01.mp4`, entries);
    expect(matchingPath).toEqual([
      { filePath: `${fakePrivatePrefix}/reel-01.mp4`, lineNumber: 0, patternIndex: 2 },
    ]);
    expect(JSON.stringify(textFindings)).not.toContain(fakePrivatePrefix);
  });

  it('passes clean text and stays silent on excluded paths', async () => {
    const { checker, entries } = await checkerWithFakeList();
    expect(checker.scanText('nothing banned here\n', 'docs/example.md', entries)).toEqual([]);
    expect(checker.scanText(`by ${fakeTerm}\n`, 'plan/human-notes.md', entries)).toEqual([]);
    expect(checker.scanPath('plan/human-notes.md', entries)).toEqual([]);
  });
});

/** Absolute path of the checker script under test. */
const checkerScriptPath = resolve(repoRoot, 'scripts/check-generic.mjs');

/**
 * Runs one git command in a scratch repository, expecting success.
 *
 * @param repositoryDirectory - Scratch repository folder.
 * @param args - Git arguments.
 * @returns The command stdout.
 */
function runGit(repositoryDirectory: string, args: readonly string[]): string {
  const run = spawnSync('git', [...args], { cwd: repositoryDirectory, encoding: 'utf8' });
  expect(run.status, `git ${args.join(' ')} failed: ${run.stderr}`).toBe(0);
  return run.stdout;
}

/**
 * Creates a scratch area: one git repository plus a separate folder outside
 * it that holds the banned list, so the list never enters the repository.
 *
 * @returns The repository and banned-list file paths.
 */
function makeScratchArea(): { repositoryDirectory: string; bannedListPath: string } {
  const repositoryDirectory = mkdtempSync(join(tmpdir(), 'cutwright-generic-repo-'));
  const listDirectory = mkdtempSync(join(tmpdir(), 'cutwright-generic-list-'));
  runGit(repositoryDirectory, ['init', '-q']);
  runGit(repositoryDirectory, ['config', 'user.email', 'generic-test@example.invalid']);
  runGit(repositoryDirectory, ['config', 'user.name', 'Generic Test']);
  const bannedListPath = join(listDirectory, 'banned.txt');
  writeFileSync(bannedListPath, `${fakeTerm}\nre:^${fakePrivatePrefix}/\n`, 'utf8');
  return { repositoryDirectory, bannedListPath };
}

/**
 * Stages one file with the given repository-relative path and content.
 *
 * @param repositoryDirectory - Scratch repository folder.
 * @param relativePath - Path inside the repository (folders are created).
 * @param content - File content.
 */
function stageFile(repositoryDirectory: string, relativePath: string, content: string): void {
  const target = join(repositoryDirectory, relativePath);
  const run = spawnSync('mkdir', ['-p', dirname(target)], { encoding: 'utf8' });
  expect(run.status, `mkdir failed: ${run.stderr}`).toBe(0);
  writeFileSync(target, content, 'utf8');
  runGit(repositoryDirectory, ['add', relativePath]);
}

/**
 * Runs the checker CLI with a chosen `CUTWRIGHT_BANNED_FILE` value.
 *
 * @param repositoryDirectory - Scratch repository folder.
 * @param bannedListPath - Value for `CUTWRIGHT_BANNED_FILE`, or undefined to unset it.
 * @returns The checker exit code and combined output.
 */
function runCheckerWithBannedList(
  repositoryDirectory: string,
  bannedListPath: string | undefined,
): { status: number; output: string } {
  const run = spawnSync('node', [checkerScriptPath, '--staged'], {
    cwd: repositoryDirectory,
    encoding: 'utf8',
    timeout: 60_000,
    env:
      bannedListPath === undefined
        ? { ...process.env, CUTWRIGHT_BANNED_FILE: '', CI: '' }
        : { ...process.env, CUTWRIGHT_BANNED_FILE: bannedListPath, CI: '' },
  });
  return { status: run.status ?? -1, output: `${run.stdout}\n${run.stderr}` };
}

describe('node scripts/check-generic.mjs (scratch repositories)', () => {
  it('reports SKIP and never PASS when CUTWRIGHT_BANNED_FILE is not set', () => {
    const { repositoryDirectory } = makeScratchArea();
    try {
      stageFile(repositoryDirectory, 'example.txt', `by ${fakeTerm}\n`);
      const run = runCheckerWithBannedList(repositoryDirectory, undefined);
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain('SKIP');
      expect(run.output).not.toContain('generic check passed');
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('fails on a staged banned literal without printing the term', () => {
    const { repositoryDirectory, bannedListPath } = makeScratchArea();
    try {
      stageFile(repositoryDirectory, 'example.txt', `by ${fakeTerm}\n`);
      const run = runCheckerWithBannedList(repositoryDirectory, bannedListPath);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain('example.txt:1 banned-pattern-1');
      expect(run.output).not.toContain(fakeTerm);
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('passes a clean staged file and ignores banned text on excluded paths', () => {
    const { repositoryDirectory, bannedListPath } = makeScratchArea();
    try {
      stageFile(repositoryDirectory, 'example.txt', 'clean content\n');
      stageFile(repositoryDirectory, 'plan/human-notes.md', `by ${fakeTerm}\n`);
      stageFile(repositoryDirectory, 'fixtures.manifest.yaml', `fixtures: ${fakeTerm}\n`);
      const run = runCheckerWithBannedList(repositoryDirectory, bannedListPath);
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain('generic check passed');
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('fails when the named banned list cannot be read, without echoing its path', () => {
    const { repositoryDirectory } = makeScratchArea();
    try {
      stageFile(repositoryDirectory, 'example.txt', 'clean content\n');
      const missing = assemble('/definitely/missing-', 'banned-list.txt');
      const run = runCheckerWithBannedList(repositoryDirectory, missing);
      expect(run.status, run.output).toBe(1);
      expect(run.output).not.toContain('generic check passed');
      expect(run.output).not.toContain(missing);
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('fails when the named banned list holds no patterns', () => {
    const { repositoryDirectory, bannedListPath } = makeScratchArea();
    try {
      writeFileSync(bannedListPath, '# only a comment\n\n', 'utf8');
      stageFile(repositoryDirectory, 'example.txt', 'clean content\n');
      const run = runCheckerWithBannedList(repositoryDirectory, bannedListPath);
      expect(run.status, run.output).toBe(1);
      expect(run.output).not.toContain('generic check passed');
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });
});
