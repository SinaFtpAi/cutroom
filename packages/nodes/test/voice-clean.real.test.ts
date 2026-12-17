import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { VoiceCleanParams } from '../src/voice-clean.js';
import { createVoiceCleanNode } from '../src/voice-clean.js';

/**
 * Repository root, resolved from this test file (`packages/nodes/test/`).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Real-world fixtures root (`plan/testing.md` section 5): reel 15 under
 * the Studio checkout by default, never copied into this repository.
 */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/**
 * Reel 15 paths, relative to the fixtures root, from
 * `fixtures.manifest.yaml`: the raw extracted voice and the stored
 * cleaned file the Studio chain produced from it.
 */
const reel15AudioPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/audio/R15.wav',
);
const reel15CleanedPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/audio/R15-clean.wav',
);

/**
 * Excerpt window in seconds: the first take of reel 15 sits inside it
 * (takes.yaml line 1 starts at 9.48 s), and 20 s keeps one DeepFilterNet
 * chunk while still measuring a stable integrated loudness.
 */
const EXCERPT_START_SECONDS = 10;
const EXCERPT_LENGTH_SECONDS = 20;

/**
 * Whether the frozen voiceclean project can import its ML stack.
 *
 * The DeepFilterNet deps are regular dependencies (the frozen
 * bridge command takes no `--extra`), so this probe exercises the
 * torchaudio backend shim in `denoise.py` before importing
 * `df.enhance`, exactly as a real clean does. A checkout synced
 * without them still cannot run a real clean; the case then skips
 * individually like any other `@real` case whose fixture is absent.
 *
 * @returns True when the shimmed `df.enhance` and `torch` import.
 */
function deepFilterAvailable(): boolean {
  const result = spawnSync(
    'uv',
    [
      'run',
      '--frozen',
      '--project',
      'py/tools/voiceclean',
      'python',
      '-c',
      'from voiceclean.denoise import _ensure_torchaudio_backend; _ensure_torchaudio_backend(); import df.enhance, torch',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), '.cache/cutwright/uv-cache'),
      },
    },
  );
  return result.status === 0;
}

const fixturesPresent = existsSync(reel15AudioPath) && existsSync(reel15CleanedPath);
const engineAvailable = fixturesPresent && deepFilterAvailable();

/**
 * Runs a command expecting success and returns its stderr text.
 *
 * @param executable - Program to run, such as `ffmpeg`.
 * @param args - Arguments for the program.
 * @param label - Short label used in failure messages.
 * @returns The command stderr, where ffmpeg reports loudness.
 */
function runOk(executable: string, args: readonly string[], label: string): string {
  const result = spawnSync(executable, [...args], { encoding: 'utf8', timeout: 300_000 });
  expect(result.status, `${label} failed: ${result.stderr}`).toBe(0);
  return result.stderr;
}

/**
 * Cuts one excerpt of a media file to a wav in the output folder.
 *
 * @param sourcePath - Media file to trim.
 * @param excerptPath - Destination wav path.
 */
function cutExcerpt(sourcePath: string, excerptPath: string): void {
  runOk(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-y',
      '-ss',
      String(EXCERPT_START_SECONDS),
      '-t',
      String(EXCERPT_LENGTH_SECONDS),
      '-i',
      sourcePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-c:a',
      'pcm_f32le',
      excerptPath,
    ],
    `ffmpeg excerpt of ${sourcePath}`,
  );
}

/**
 * Narrows an unknown JSON value to a plain record for loudnorm reads.
 *
 * @param value - Value to check.
 * @param label - Name used in failure messages.
 * @returns The record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, got: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Measures integrated loudness (LUFS) through ffmpeg's loudnorm analysis.
 *
 * @param filePath - Audio file to measure.
 * @returns The integrated loudness number the loudnorm pass reports.
 */
function integratedLoudnessLufs(filePath: string): number {
  const stderr = runOk(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      filePath,
      '-vn',
      '-af',
      'loudnorm=I=-14:TP=-1:LRA=11:print_format=json',
      '-f',
      'null',
      '-',
    ],
    `ffmpeg loudnorm of ${filePath}`,
  );
  const jsonStart = stderr.indexOf('{');
  const jsonEnd = stderr.lastIndexOf('}');
  expect(jsonStart, 'loudnorm printed no JSON measurement').toBeGreaterThanOrEqual(0);
  expect(jsonEnd).toBeGreaterThan(jsonStart);
  const measurement = asRecord(
    JSON.parse(stderr.slice(jsonStart, jsonEnd + 1)) as unknown,
    'loudnorm measurement',
  );
  const integrated = Number(measurement.input_i);
  expect(Number.isFinite(integrated), 'loudnorm input_i must be a number').toBe(true);
  return integrated;
}

/**
 * Fake locks that resolve immediately, for the node context.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds the asset record for the excerpt file fed to the node.
 *
 * @param filePath - Excerpt wav path.
 * @returns An audio asset for the file, hashed like a store asset.
 */
function audioAssetFor(filePath: string): Asset {
  const bytes = readFileSync(filePath);
  return {
    key: createHash('sha256').update(bytes).digest('hex'),
    type: 'audio',
    path: filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: statSync(filePath).size,
    producedBy: { node: 'excerpt', kind: 'ffmpeg', kindVersion: '1', inputs: [] },
  };
}

describe('voice-clean against reel 15 (@real, task P2.09)', () => {
  it.skipIf(!fixturesPresent || !engineAvailable)(
    'cleans a reel 15 excerpt to the stored loudness within 0.2 LU',
    async () => {
      const realParent = join(homedir(), '.cache/cutwright/real');
      mkdirSync(realParent, { recursive: true });
      const workDir = mkdtempSync(join(realParent, 'voice-clean-'));
      const excerptPath = join(workDir, 'raw-excerpt.wav');
      const storedExcerptPath = join(workDir, 'stored-excerpt.wav');
      cutExcerpt(reel15AudioPath, excerptPath);
      cutExcerpt(reel15CleanedPath, storedExcerptPath);

      const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-voice-clean-real-'));
      const params: VoiceCleanParams = { loudnorm: false };
      const record =
        (level: string) =>
        (message: string): void => {
          process.stderr.write(`voice-clean ${level}: ${message}\n`);
        };
      const log: Logger = {
        debug: record('debug'),
        info: record('info'),
        warn: record('warn'),
        error: record('error'),
      };
      const findings: Finding[] = [];
      const context: NodeContext<VoiceCleanParams> = {
        params,
        inputs: { audio: audioAssetFor(excerptPath) },
        tmpDir: join(scratchDir, 'tmp'),
        outDir: join(scratchDir, 'out'),
        rate: { num: 30, den: 1 },
        log,
        signal: new AbortController().signal,
        findings: {
          add: (finding: Finding): void => {
            findings.push(finding);
          },
        },
        locks: fakeLocks,
      };

      const assets = await createVoiceCleanNode().execute(context);
      const cleanedPath = assets.cleaned.path;
      expect(existsSync(cleanedPath)).toBe(true);
      expect(findings.filter((finding) => finding.severity === 'error')).toEqual([]);

      const cleanedLoudness = integratedLoudnessLufs(cleanedPath);
      const storedLoudness = integratedLoudnessLufs(storedExcerptPath);
      writeFileSync(
        join(workDir, 'report.txt'),
        [
          `excerpt: ${String(EXCERPT_START_SECONDS)}s + ${String(EXCERPT_LENGTH_SECONDS)}s`,
          `raw excerpt: ${excerptPath}`,
          `stored excerpt: ${storedExcerptPath}`,
          `cleaned output: ${cleanedPath}`,
          `cleaned loudness LUFS: ${String(cleanedLoudness)}`,
          `stored loudness LUFS: ${String(storedLoudness)}`,
          `difference LU: ${String(Math.abs(cleanedLoudness - storedLoudness))}`,
          '',
        ].join('\n'),
        'utf8',
      );
      expect(Math.abs(cleanedLoudness - storedLoudness)).toBeLessThanOrEqual(0.2);
    },
    600_000,
  );
});
