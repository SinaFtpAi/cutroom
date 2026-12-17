import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMMANDS } from '../src/commands.js';
import type { CliIO } from '../src/index.js';
import { runCli } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Tests for `cutwright reference fetch` and `cutwright reference measure`
 * (task P7.12, F-69): fetch lands one video with its metadata and
 * thumbnail in the workspace `references/` folder (never in an edit)
 * and refuses to overwrite; measure prints cut frames from the Python
 * reference tool. The bridge runner is faked, so no network or yt-dlp
 * is touched; the real Python tools are covered by their pytest suites.
 */

/** Bridge options type the fake tool runner receives. */
type ToolOptions = Parameters<NonNullable<CliIO['toolRunner']>>[0];
/** Bridge result type the fake tool runner returns. */
type ToolResult = Awaited<ReturnType<NonNullable<CliIO['toolRunner']>>>;

/** File name the fetched reference lands under in `references/`. */
const REFERENCE_NAME = 'reel-clip.mp4';
/** Bytes the fake fetch downloads. */
const REFERENCE_BYTES = 'fake video bytes\n';
/** Measure report the fake measure tool writes. */
const MEASURE_REPORT = {
  file: '/tmp/clip.mkv',
  video: { width: 64, height: 64, fps: 25, duration: 2, hasAudio: true },
  cuts: [
    { frame: 15, time: 0.6 },
    { frame: 35, time: 1.4 },
  ],
  motionEnergy: [{ frame: 15, time: 0.6, energy: 120.5 }],
  audioOnsets: [{ frame: 25, time: 1, rmsDb: -12.5 }],
  labels: [
    {
      label: 'cut_one',
      expectedTime: 0.6,
      expectedFrame: 15,
      status: 'matched',
      observedTime: 0.6,
      observedFrame: 15,
      errorFrames: 0,
      note: 'single onset within window',
    },
  ],
  previews: [],
} as const;

/**
 * Builds a fake reference bridge runner that records its calls and serves
 * the canned fetch/measure answers from the tool's output folders.
 *
 * @returns The runner plus the options it was called with.
 */
function fakeReferenceRunner(): {
  runner: NonNullable<CliIO['toolRunner']>;
  calls: ToolOptions[];
} {
  const calls: ToolOptions[] = [];
  const runner = (options: ToolOptions): Promise<ToolResult> => {
    calls.push(options);
    mkdirSync(options.outDir, { recursive: true });
    if (options.operation === 'fetch') {
      const videoPath = join(options.outDir, REFERENCE_NAME);
      writeTextFile(videoPath, REFERENCE_BYTES);
      const metadataPath = join(options.outDir, 'reel-clip.info.json');
      writeTextFile(metadataPath, '{"id": "reel-clip"}\n');
      const thumbnailPath = join(options.outDir, 'reel-clip.jpg');
      writeTextFile(thumbnailPath, 'fake jpeg bytes\n');
      const recordPath = join(options.outDir, 'reference.json');
      writeTextFile(
        recordPath,
        `${JSON.stringify({
          url: 'https://example.com/reel-clip',
          name: 'reel-clip',
          video: REFERENCE_NAME,
          metadata: 'reel-clip.info.json',
          thumbnail: 'reel-clip.jpg',
        })}\n`,
      );
      return Promise.resolve({
        ok: true,
        outputs: {
          video: videoPath,
          metadata: metadataPath,
          thumbnail: thumbnailPath,
          record: recordPath,
        },
        findings: [],
      });
    }
    if (options.operation === 'measure') {
      const reportPath = join(options.outDir, 'report.json');
      writeTextFile(reportPath, `${JSON.stringify(MEASURE_REPORT)}\n`);
      const markdownPath = join(options.outDir, 'beat_sheet.md');
      writeTextFile(markdownPath, '# Reference Beat Sheet\n');
      return Promise.resolve({
        ok: true,
        outputs: { report: reportPath, markdown: markdownPath },
        findings: [],
      });
    }
    return Promise.reject(new Error(`unexpected operation ${options.operation}`));
  };
  return { runner, calls };
}

describe('cutwright reference (command table)', () => {
  it('lists reference fetch <url> and reference measure <file>', () => {
    const fetch = COMMANDS.find((item) => item.name === 'reference fetch');
    const measure = COMMANDS.find((item) => item.name === 'reference measure');
    expect(fetch?.args).toContain('<url>');
    expect(measure?.args).toContain('<file>');
  });
});

describe('cutwright reference fetch', () => {
  it('lands the video, metadata and thumbnail in the workspace references folder', async () => {
    const workspaceDir = makeTempDir('cutwright-reference-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner, calls } = fakeReferenceRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(
        ['reference', 'fetch', 'https://example.com/reel-clip', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tool).toBe('reference');
      expect(calls[0]?.operation).toBe('fetch');
      expect(calls[0]?.params).toMatchObject({ url: 'https://example.com/reel-clip' });
      const landed = join(workspaceDir, 'references', REFERENCE_NAME);
      expect(pathExists(landed)).toBe(true);
      expect(readTextFile(landed)).toBe(REFERENCE_BYTES);
      expect(pathExists(join(workspaceDir, 'references', 'reel-clip.info.json'))).toBe(true);
      expect(pathExists(join(workspaceDir, 'references', 'reel-clip.jpg'))).toBe(true);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('reference fetch');
      const result = resultRecord(envelope);
      expect(result.file).toBe(`references/${REFERENCE_NAME}`);
      expect(result.name).toBe('reel-clip');
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses to overwrite an existing reference file', async () => {
    const workspaceDir = makeTempDir('cutwright-reference-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const landed = join(workspaceDir, 'references', REFERENCE_NAME);
      writeTextFile(landed, 'old video already here\n');
      const { runner } = fakeReferenceRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(
        ['reference', 'fetch', 'https://example.com/reel-clip', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(1);
      expect(readTextFile(landed)).toBe('old video already here\n');
      expect(pathExists(join(workspaceDir, 'references', 'reel-clip.jpg'))).toBe(false);
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses a non-http link before calling the tool', async () => {
    const workspaceDir = makeTempDir('cutwright-reference-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner, calls } = fakeReferenceRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(
        ['reference', 'fetch', 'file:///etc/passwd', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(2);
      expect(calls).toEqual([]);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses to fetch outside a workspace and never calls the tool', async () => {
    const emptyDir = makeTempDir('cutwright-reference-empty-');
    try {
      const { runner, calls } = fakeReferenceRunner();
      const captured = captureCli({ cwd: emptyDir, toolRunner: runner });
      const exitCode = await runCli(
        ['reference', 'fetch', 'https://example.com/reel-clip', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(1);
      expect(calls).toEqual([]);
    } finally {
      removeTempDir(emptyDir);
    }
  });
});

describe('cutwright reference measure', () => {
  it('prints the measured cuts with their frames', async () => {
    const dir = makeTempDir('cutwright-reference-measure-');
    try {
      const clipPath = join(dir, 'clip.mkv');
      writeTextFile(clipPath, 'fake clip bytes\n');
      const { runner, calls } = fakeReferenceRunner();
      const captured = captureCli({ cwd: dir, toolRunner: runner });
      const exitCode = await runCli(['reference', 'measure', 'clip.mkv', '--json'], captured.io);
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tool).toBe('reference');
      expect(calls[0]?.operation).toBe('measure');
      expect(calls[0]?.inputs).toEqual({ video: clipPath });
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('reference measure');
      const result = resultRecord(envelope);
      const cuts = result.cuts as Record<string, unknown>[];
      expect(cuts.map((cut) => cut.frame)).toEqual([15, 35]);
    } finally {
      removeTempDir(dir);
    }
  });

  it('refuses a missing file before calling the tool', async () => {
    const dir = makeTempDir('cutwright-reference-measure-');
    try {
      const { runner, calls } = fakeReferenceRunner();
      const captured = captureCli({ cwd: dir, toolRunner: runner });
      const exitCode = await runCli(['reference', 'measure', 'nope.mkv', '--json'], captured.io);
      expect(exitCode).toBe(2);
      expect(calls).toEqual([]);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E8002');
    } finally {
      removeTempDir(dir);
    }
  });
});
