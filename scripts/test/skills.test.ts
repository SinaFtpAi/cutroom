import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P11.10 (the skill command tester): the tester
 * extracts fenced `cutroom ...` commands from `skills/**\/SKILL.md` and
 * `references/*.md`, runs each one with `--json` from `examples/`, fails on
 * an unmarked non-zero exit, accepts a failure marked `# expect-fail`, and
 * is wired into `scripts/ci.sh`.
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Absolute path of the skill command tester under test. */
const scriptPath = join(repoRoot, 'scripts', 'test-skills.mjs');

/** Outcome of one script run, narrowed to the fields these tests assert on. */
interface ScriptRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** One invocation recorded by the fake `cutroom` executable. */
interface LoggedInvocation {
  argv: string[];
  cwd: string;
}

/** Scratch directories and files one test case runs the tester against. */
interface SkillFixture {
  rootDir: string;
  skillsDir: string;
  examplesDir: string;
  binPath: string;
  logPath: string;
}

/** Fake `cutroom` binary: logs argv and cwd, fails on `fail`, otherwise exits 0. */
const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CUTROOM_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
if (argv.includes('fail')) {
  process.stdout.write('fake stdout\\n');
  process.stderr.write('fake failure detail\\n');
  process.exit(7);
}
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`;

/**
 * Create a scratch skill tree, examples folder, and fake CLI binary.
 *
 * @returns Absolute paths for the fixture.
 */
function createFixture(): SkillFixture {
  const rootDir = mkdtempSync(join(tmpdir(), 'cutroom-test-skills-'));
  const skillsDir = join(rootDir, 'skills');
  const examplesDir = join(rootDir, 'examples');
  const binDir = join(rootDir, 'bin');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(examplesDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, 'cutroom');
  writeFileSync(binPath, FAKE_CLI_SOURCE, 'utf8');
  chmodSync(binPath, 0o755);
  return {
    rootDir,
    skillsDir,
    examplesDir,
    binPath,
    logPath: join(rootDir, 'invocations.log'),
  };
}

/**
 * Write one fixture file, creating its parent folders.
 *
 * @param rootDir - Fixture root directory.
 * @param relativePath - Path under the root.
 * @param content - File contents to write.
 */
function writeFixtureFile(rootDir: string, relativePath: string, content: string): void {
  const filePath = join(rootDir, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

/**
 * Run the skill command tester against a scratch fixture.
 *
 * @param fixture - Scratch fixture to point the tester at.
 * @param extraArgs - Extra script arguments (used for flag-error tests).
 * @returns The exit status and captured output.
 */
function runTester(fixture: SkillFixture, extraArgs: readonly string[] = []): ScriptRun {
  const result = spawnSync(
    process.execPath,
    [
      scriptPath,
      '--skills',
      fixture.skillsDir,
      '--examples',
      fixture.examplesDir,
      '--bin',
      fixture.binPath,
      ...extraArgs,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, FAKE_CUTROOM_LOG: fixture.logPath },
      timeout: 60_000,
    },
  );
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Parse one JSON line written by the fake CLI.
 *
 * @param line - Raw line from the invocation log.
 * @returns The narrowed invocation record.
 */
function parseInvocation(line: string): LoggedInvocation {
  const value: unknown = JSON.parse(line);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invocation log entry is not an object: ${line}`);
  }
  const record = value as Record<string, unknown>;
  const argv = record['argv'];
  const cwd = record['cwd'];
  if (
    !Array.isArray(argv) ||
    argv.some((item) => typeof item !== 'string') ||
    typeof cwd !== 'string'
  ) {
    throw new Error(`invocation log entry has the wrong shape: ${line}`);
  }
  return { argv: argv as string[], cwd };
}

/**
 * Read every invocation the fake CLI recorded during a test.
 *
 * @param fixture - Fixture holding the invocation log path.
 * @returns Recorded invocations in call order.
 */
function readInvocations(fixture: SkillFixture): LoggedInvocation[] {
  if (!existsSync(fixture.logPath)) {
    return [];
  }
  return readFileSync(fixture.logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map(parseInvocation);
}

describe('skill command tester (P11.10)', () => {
  it('runs only fenced SKILL.md and references/*.md commands with --json in examples/', () => {
    const fixture = createFixture();
    try {
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/SKILL.md',
        [
          '# Demo skill',
          '',
          'Inline `cutroom fail` is not a fenced command.',
          '',
          '```bash',
          'echo "not a cutroom command"',
          'cutroom schema edit',
          'cutroom schema preset --json',
          'cutroom report wrong "mention --json"',
          '```',
          '',
        ].join('\n'),
      );
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/references/guide.md',
        ['~~~sh', 'cutroom schema workspace', '~~~', ''].join('\n'),
      );
      writeFixtureFile(
        fixture.rootDir,
        'skills/nested/group/SKILL.md',
        ['```bash', 'cutroom fail # expect-fail', '```', ''].join('\n'),
      );
      // These files are outside the extraction glob and must not run: each
      // carries a failing unmarked command that would fail the tester.
      for (const excludedPath of [
        'skills/demo/notes.md',
        'skills/INDEX.md',
        'skills/demo/references/generated/deep.md',
      ]) {
        writeFixtureFile(
          fixture.rootDir,
          excludedPath,
          ['```bash', 'cutroom fail', '```', ''].join('\n'),
        );
      }

      const run = runTester(fixture);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout).toMatch(/skill commands: 5 commands in 3 files passed/);

      const invocations = readInvocations(fixture);
      expect(invocations).toHaveLength(5);
      for (const invocation of invocations) {
        expect(invocation.cwd).toBe(fixture.examplesDir);
        expect(invocation.argv.filter((arg) => arg === '--json')).toHaveLength(1);
      }

      const schemaEdit = invocations.find(
        (invocation) =>
          invocation.argv.includes('schema') && invocation.argv.includes('edit'),
      );
      expect(schemaEdit?.argv).toEqual(['--json', 'schema', 'edit']);

      const schemaPreset = invocations.find(
        (invocation) =>
          invocation.argv.includes('schema') && invocation.argv.includes('preset'),
      );
      expect(schemaPreset?.argv).toEqual(['schema', 'preset', '--json']);

      const report = invocations.find((invocation) =>
        invocation.argv.includes('report'),
      );
      expect(report?.argv).toEqual([
        '--json',
        'report',
        'wrong',
        'mention --json',
      ]);

      const schemaWorkspace = invocations.find((invocation) =>
        invocation.argv.includes('workspace'),
      );
      expect(schemaWorkspace?.argv).toEqual(['--json', 'schema', 'workspace']);

      const fail = invocations.find((invocation) =>
        invocation.argv.includes('fail'),
      );
      expect(fail?.argv).toEqual(['--json', 'fail']);
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  it('fails an unmarked non-zero exit naming the file, line and exit code', () => {
    const fixture = createFixture();
    try {
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/SKILL.md',
        ['# Demo', '', '```bash', 'cutroom fail', '```', ''].join('\n'),
      );

      const run = runTester(fixture);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('skills/demo/SKILL.md:4');
      expect(run.stderr).toContain('cutroom fail');
      expect(run.stderr).toContain('exit 7');
      expect(run.stderr).toContain('fake failure detail');
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  it('fails a line marked # expect-fail when the command exits 0', () => {
    const fixture = createFixture();
    try {
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/SKILL.md',
        ['# Demo', '', '```bash', 'cutroom ok # expect-fail', '```', ''].join('\n'),
      );

      const run = runTester(fixture);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('skills/demo/SKILL.md:4');
      expect(run.stderr).toContain('cutroom ok');
      expect(run.stderr).toContain('exited 0');
      expect(run.stderr).toContain('marked # expect-fail');
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  it('fails when no fenced cutroom commands exist', () => {
    const fixture = createFixture();
    try {
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/SKILL.md',
        ['# Demo', '', 'Only inline `cutroom schema edit` here.', ''].join('\n'),
      );

      const run = runTester(fixture);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('no fenced cutroom commands');
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  it('fails cleanly when a flag has no value', () => {
    const fixture = createFixture();
    try {
      writeFixtureFile(
        fixture.rootDir,
        'skills/demo/SKILL.md',
        ['```bash', 'cutroom ok', '```', ''].join('\n'),
      );

      const run = runTester(fixture, ['--skills']);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('--skills needs a value');
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  it('passes the committed skills against examples/', () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (result.error !== undefined) {
      throw result.error;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/skill commands: \d+ commands? in \d+ files? passed/);
  }, 180_000);

  it('is wired into scripts/ci.sh', () => {
    const ciScript = readFileSync(join(repoRoot, 'scripts', 'ci.sh'), 'utf8');
    expect(ciScript).toContain('node scripts/test-skills.mjs');
  });
});
