import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { parseLoudnormMeasurement, probeMedia } from '@cutwright/media';
import { describe, expect, it } from 'vitest';

import { LoudnessParamsSchema, loudnessNode } from '../src/loudness.js';
import type { LoudnessParams } from '../src/loudness.js';
import { MixParamsSchema, mixNode } from '../src/mix.js';
import type { MixParams } from '../src/mix.js';

/**
 * Real-world mix and loudness check (task P6.04, `@real`; Done when):
 * reel 15 (`creators/sina/reels/15-twenty-times-faster`) mixes and
 * masters to the preset bound. The picture is a synthetic colour
 * carrier at the reel's 2967 frames and 30 fps; the soundtrack is
 * the reel's finished `edit/voice.wav` and the bed is its looped
 * `audio/music/bed.wav`, placed with the bed block of the reel's
 * generated `edit/sfx.yaml` (13 LU under the voice, 40 Hz highpass,
 * EQ at 300 Hz -3 dB and 3 kHz -2 dB, no dips) and mastered with its
 * master block (limiter 0.89, -14 LUFS, -1.5 dBTP). The finished
 * file must measure -14 LUFS within 0.5 LU and at most -1.5 dBTP
 * under a fresh loudnorm pass. Output lands under
 * `~/.cache/cutwright/real/mix/`; fixtures are never copied in.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** The reel's finished voice track (98.9 s, 2967 frames at 30 fps). */
const voicePath = join(reel15Dir, 'edit/voice.wav');
/** The reel's looped music bed. */
const bedPath = join(reel15Dir, 'audio/music/bed.wav');
/** Whether both reel 15 tracks are on this machine. */
const fixturesPresent = existsSync(voicePath) && existsSync(bedPath);
/** Cache folder for real-test outputs. */
const realCacheDir = join(homedir(), '.cache/cutwright/real/mix');
/** Exact frame count of reel 15 (`edit/timeline.json`: 2967 frames at 30 fps). */
const REEL15_FRAME_COUNT = 2967;
/** Reel 15 duration in seconds (2967 frames at 30 fps). */
const REEL15_SECONDS = 98.9;

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateMedia(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 600_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-real-key`,
    type,
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'composite', kind: 'composite', kindVersion: '1', inputs: [] },
  };
}

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds recording log and findings sinks for one node context.
 *
 * @returns The logger, the findings array and the captured log lines.
 */
function recordingSinks(): { log: Logger; findings: Finding[]; logs: string[] } {
  const logs: string[] = [];
  const findings: Finding[] = [];
  const record =
    (levelMessage: string) =>
    (message: string): void => {
      logs.push(`${levelMessage}: ${message}`);
    };
  return {
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    findings,
    logs,
  };
}

/**
 * Measures a finished file with a fresh loudnorm pass, so the
 * mastered output is proven at the preset bound, not assumed.
 *
 * @param path - Media file to measure.
 * @returns The parsed loudnorm measurement.
 */
function measureFinished(path: string): ReturnType<typeof parseLoudnormMeasurement> {
  const run = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-i',
      path,
      '-vn',
      '-af',
      'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 600_000 },
  );
  expect(run.status, `loudness measure failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return parseLoudnormMeasurement(run.stderr.split('\n'));
}

describe('reel 15 mix and loudness (@real)', () => {
  it.skipIf(!fixturesPresent)(
    'mixes and masters reel 15 to -14 LUFS within 0.5 LU and at most -1.5 dBTP',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'cutwright-mix-real-'));
      const signal = new AbortController().signal;
      try {
        // The colour carrier carries the reel voice at its timeline
        // rate and length, so the mix node sees reel-shaped input.
        const carrierPath = join(workDir, 'carrier.mp4');
        generateMedia(
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            `color=c=blue:s=320x240:r=30:d=${String(REEL15_SECONDS)}`,
            '-i',
            voicePath,
            '-map',
            '0:v',
            '-map',
            '1:a',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'pcm_s16le',
            '-ac',
            '2',
            '-shortest',
            carrierPath,
          ],
          'reel 15 carrier',
        );
        mkdirSync(realCacheDir, { recursive: true });
        const mixTmpDir = join(workDir, 'mix-tmp');
        mkdirSync(mixTmpDir, { recursive: true });
        const mixSinks = recordingSinks();
        const mixContext: NodeContext<MixParams> = {
          params: MixParamsSchema.parse({
            underVoiceLu: 13,
            highpassHz: 40,
            eqBands: [
              { frequencyHz: 300, gainDb: -3 },
              { frequencyHz: 3000, gainDb: -2 },
            ],
            dips: [],
          }),
          inputs: {
            video: fileAsset(carrierPath, 'video'),
            bed: fileAsset(bedPath, 'audio'),
          },
          tmpDir: mixTmpDir,
          outDir: join(workDir, 'mix-out'),
          rate: { num: 30, den: 1 },
          log: mixSinks.log,
          signal,
          findings: {
            add: (findingToAdd: Finding): void => {
              mixSinks.findings.push(findingToAdd);
            },
          },
          locks: fakeLocks,
        };
        const mixed = await mixNode.execute(mixContext);
        expect(mixed.video.type).toBe('video');
        const mixedProbe = await probeMedia(mixed.video.path, { signal });
        expect(Number(mixedProbe.durationFrames)).toBe(REEL15_FRAME_COUNT);

        const loudnessTmpDir = join(workDir, 'loudness-tmp');
        mkdirSync(loudnessTmpDir, { recursive: true });
        const loudnessSinks = recordingSinks();
        const loudnessContext: NodeContext<LoudnessParams> = {
          params: LoudnessParamsSchema.parse({
            master: { lufs: -14, truePeakDb: -1.5, limiter: 0.89 },
          }),
          inputs: { video: mixed.video },
          tmpDir: loudnessTmpDir,
          outDir: join(workDir, 'loudness-out'),
          rate: { num: 30, den: 1 },
          log: loudnessSinks.log,
          signal,
          findings: {
            add: (findingToAdd: Finding): void => {
              loudnessSinks.findings.push(findingToAdd);
            },
          },
          locks: fakeLocks,
        };
        const mastered = await loudnessNode.execute(loudnessContext);
        expect(mastered.video.type).toBe('video');
        const report = JSON.parse(readFileSync(mastered.report.path, 'utf8')) as {
          integratedLufs: number;
          truePeakDb: number;
          loudnessRange: number;
        };
        // The report and an independent measurement must both land
        // at the preset bound, and the mastered file must keep the
        // reel frame count.
        expect(Math.abs(report.integratedLufs + 14)).toBeLessThanOrEqual(0.5);
        expect(report.truePeakDb).toBeLessThanOrEqual(-1.5);
        expect(Number.isFinite(report.loudnessRange)).toBe(true);
        const finished = measureFinished(mastered.video.path);
        expect(Math.abs(finished.measuredIntegratedLufs + 14)).toBeLessThanOrEqual(0.5);
        expect(finished.measuredTruePeakDb).toBeLessThanOrEqual(-1.5);
        const masteredProbe = await probeMedia(mastered.video.path, { signal });
        expect(Number(masteredProbe.durationFrames)).toBe(REEL15_FRAME_COUNT);
        // Keep the mastered file as real-test evidence under the
        // standard real cache folder (outside the repo).
        spawnSync('cp', [mastered.video.path, join(realCacheDir, 'reel15-mix.mov')]);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
