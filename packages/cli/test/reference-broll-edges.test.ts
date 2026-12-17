import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CliIO } from '../src/index.js';
import { runCli } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Edge tests for `cutwright reference` and `cutwright broll` (task P7.12):
 * the refusal and tool-failure branches the happy-path tests do not
 * reach. Each test pins the finding code and exit code a user sees when
 * a flag, an input or the tool output is wrong.
 */

/** Bridge options type the fake tool runner receives. */
type ToolOptions = Parameters<NonNullable<CliIO['toolRunner']>>[0];

/** Builds a runner that answers every operation with one fixed result. */
function fixedRunner(
  answer: (options: ToolOptions) => ReturnType<NonNullable<CliIO['toolRunner']>>,
): NonNullable<CliIO['toolRunner']> {
  return (options) => answer(options);
}

/** Builds a runner that reports success but writes no output file. */
function emptySuccessRunner(): NonNullable<CliIO['toolRunner']> {
  return fixedRunner(() => Promise.resolve({ ok: true, outputs: {}, findings: [] }));
}

/** Builds a runner that reports failure without a finding. */
function failedRunner(): NonNullable<CliIO['toolRunner']> {
  return fixedRunner(() => Promise.resolve({ ok: false, outputs: {}, findings: [] }));
}

/** Envelope findings of the latest run in one capture. */
function codes(captured: ReturnType<typeof captureCli>): string[] {
  const lines = captured
    .stdoutText()
    .split('\n')
    .filter((line) => line.trim() !== '');
  return parseEnvelopeJson(lines[lines.length - 1] ?? '').findings.map((item) => item.code);
}

describe('reference refusals', () => {
  it('refuses an unsafe --name and a bad height before calling the tool', async () => {
    const workspaceDir = makeTempDir('cutwright-reference-edge-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const calls: ToolOptions[] = [];
      const runner: NonNullable<CliIO['toolRunner']> = (options) => {
        calls.push(options);
        return Promise.resolve({ ok: true, outputs: {}, findings: [] });
      };
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const badName = await runCli(
        ['reference', 'fetch', 'https://example.com/v', '--name', '../evil', '--json'],
        captured.io,
      );
      expect(badName).toBe(2);
      const badHeight = await runCli(
        ['reference', 'fetch', 'https://example.com/v', '--max-height', '0', '--json'],
        captured.io,
      );
      expect(badHeight).toBe(2);
      expect(calls).toEqual([]);
      expect(codes(captured)).toContain('CR-E8001');
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('maps a fetch tool failure and a malformed record to a process finding', async () => {
    const workspaceDir = makeTempDir('cutwright-reference-edge-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const failed = captureCli({ cwd: workspaceDir, toolRunner: failedRunner() });
      expect(
        await runCli(['reference', 'fetch', 'https://example.com/v', '--json'], failed.io),
      ).toBe(1);
      expect(codes(failed)).toContain('CR-E2001');

      const malformed: NonNullable<CliIO['toolRunner']> = () =>
        Promise.resolve({
          ok: true,
          outputs: {
            video: join(workspaceDir, 'video.mp4'),
            record: join(workspaceDir, 'record.json'),
          },
          findings: [],
        });
      const malformedCaptured = captureCli({ cwd: workspaceDir, toolRunner: malformed });
      writeTextFile(join(workspaceDir, 'record.json'), '{}\n');
      expect(
        await runCli(
          ['reference', 'fetch', 'https://example.com/v', '--json'],
          malformedCaptured.io,
        ),
      ).toBe(1);
      expect(codes(malformedCaptured)).toContain('CR-E2001');
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses a bad crop or number flag before calling the tool', async () => {
    const dir = makeTempDir('cutwright-reference-edge-');
    try {
      writeTextFile(join(dir, 'clip.mkv'), 'bytes\n');
      const calls: ToolOptions[] = [];
      const runner: NonNullable<CliIO['toolRunner']> = (options) => {
        calls.push(options);
        return Promise.resolve({ ok: true, outputs: {}, findings: [] });
      };
      const captured = captureCli({ cwd: dir, toolRunner: runner });
      expect(
        await runCli(['reference', 'measure', 'clip.mkv', '--crop', '1,2', '--json'], captured.io),
      ).toBe(2);
      expect(
        await runCli(['reference', 'measure', 'clip.mkv', '--window', 'x', '--json'], captured.io),
      ).toBe(2);
      expect(
        await runCli(
          ['reference', 'measure', 'clip.mkv', '--scene-threshold', '2', '--json'],
          captured.io,
        ),
      ).toBe(2);
      expect(
        await runCli(['reference', 'measure', 'clip.mkv', '--window', '0', '--json'], captured.io),
      ).toBe(2);
      expect(
        await runCli(
          ['reference', 'measure', 'clip.mkv', '--crop', '0,0,0,0', '--json'],
          captured.io,
        ),
      ).toBe(2);
      expect(codes(captured)).toContain('CR-E8001');
      expect(calls).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  });

  it('refuses a missing labels file and maps a measure tool failure', async () => {
    const dir = makeTempDir('cutwright-reference-edge-');
    try {
      writeTextFile(join(dir, 'clip.mkv'), 'bytes\n');
      const failed = captureCli({ cwd: dir, toolRunner: failedRunner() });
      expect(
        await runCli(
          ['reference', 'measure', 'clip.mkv', '--labels', 'nope.json', '--json'],
          failed.io,
        ),
      ).toBe(1);
      expect(codes(failed)).toContain('CR-E8002');
      expect(
        await runCli(
          ['reference', 'measure', 'clip.mkv', '--labels', 'clip.mkv', '--json'],
          failed.io,
        ),
      ).toBe(1);
      expect(codes(failed)).toContain('CR-E2001');
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('broll refusals', () => {
  it('refuses folders that do not exist before calling the tool', async () => {
    const dir = makeTempDir('cutwright-broll-edge-');
    try {
      const calls: ToolOptions[] = [];
      const runner: NonNullable<CliIO['toolRunner']> = (options) => {
        calls.push(options);
        return Promise.resolve({ ok: true, outputs: {}, findings: [] });
      };
      const captured = captureCli({ cwd: dir, toolRunner: runner });
      expect(await runCli(['broll', 'index', 'nope', '--json'], captured.io)).toBe(1);
      expect(
        await runCli(['broll', 'search', 'typing', '--folder', 'nope', '--json'], captured.io),
      ).toBe(1);
      expect(calls).toEqual([]);
      expect(codes(captured)).toContain('CR-E8002');
    } finally {
      removeTempDir(dir);
    }
  });

  it('refuses an empty query and bad search flags', async () => {
    const dir = makeTempDir('cutwright-broll-edge-');
    try {
      mkdirSync(join(dir, 'library'), { recursive: true });
      const captured = captureCli({ cwd: dir, toolRunner: emptySuccessRunner() });
      expect(await runCli(['broll', 'search', '', '--json'], captured.io)).toBe(2);
      expect(
        await runCli(
          ['broll', 'search', 'typing', '--folder', 'library', '--top', '0', '--json'],
          captured.io,
        ),
      ).toBe(2);
      expect(
        await runCli(
          ['broll', 'search', 'typing', '--folder', 'library', '--duration', '0', '--json'],
          captured.io,
        ),
      ).toBe(2);
      expect(
        await runCli(
          ['broll', 'search', 'typing', '--folder', 'library', '--top', '21', '--json'],
          captured.io,
        ),
      ).toBe(2);
      expect(codes(captured)).toContain('CR-E8001');
    } finally {
      removeTempDir(dir);
    }
  });

  it('maps index and search tool failures and missing outputs to a process finding', async () => {
    const workspaceDir = makeTempDir('cutwright-broll-edge-');
    try {
      writeWorkspaceFixture(workspaceDir);
      mkdirSync(join(workspaceDir, 'library'), { recursive: true });
      const failed = captureCli({ cwd: workspaceDir, toolRunner: failedRunner() });
      expect(await runCli(['broll', 'index', 'library', '--json'], failed.io)).toBe(1);
      expect(codes(failed)).toContain('CR-E2001');
      expect(
        await runCli(['broll', 'search', 'typing', '--folder', 'library', '--json'], failed.io),
      ).toBe(1);

      const empty = captureCli({ cwd: workspaceDir, toolRunner: emptySuccessRunner() });
      expect(await runCli(['broll', 'index', 'library', '--json'], empty.io)).toBe(1);
      expect(codes(empty)).toContain('CR-E2001');
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('maps a malformed index and malformed search results to a process finding', async () => {
    const workspaceDir = makeTempDir('cutwright-broll-edge-');
    try {
      writeWorkspaceFixture(workspaceDir);
      mkdirSync(join(workspaceDir, 'library'), { recursive: true });
      const malformed: NonNullable<CliIO['toolRunner']> = (options) => {
        const path = join(
          options.outDir,
          options.operation === 'index' ? 'index.json' : 'search.json',
        );
        mkdirSync(options.outDir, { recursive: true });
        writeTextFile(path, '{}\n');
        return Promise.resolve({
          ok: true,
          outputs: { [options.operation === 'index' ? 'index' : 'results']: path },
          findings: [],
        });
      };
      const captured = captureCli({ cwd: workspaceDir, toolRunner: malformed });
      expect(await runCli(['broll', 'index', 'library', '--json'], captured.io)).toBe(1);
      expect(
        await runCli(['broll', 'search', 'typing', '--folder', 'library', '--json'], captured.io),
      ).toBe(1);
      expect(codes(captured)).toContain('CR-E2001');
    } finally {
      removeTempDir(workspaceDir);
    }
  });
});
