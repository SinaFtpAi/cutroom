import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { parseLoudnormMeasurement, probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  LOUDNESS_MEMORY_MB as INDEX_LOUDNESS_MEMORY_MB,
  LoudnessParamsSchema as IndexLoudnessParamsSchema,
  REQUIRED_LOUDNESS_TOLERANCES as INDEX_REQUIRED_TOLERANCES,
  applyTruePeakTrim as indexApplyTruePeakTrim,
  assertLoudnessOutput as indexAssertLoudnessOutput,
  buildLoudnessArgs as indexBuildLoudnessArgs,
  buildLoudnessMeasureArgs as indexBuildLoudnessMeasureArgs,
  createLoudnessNode as indexCreateLoudnessNode,
  loudnessNode as indexLoudnessNode,
} from '../src/index.js';
import {
  LOUDNESS_MEMORY_MB,
  REQUIRED_LOUDNESS_TOLERANCES,
  LoudnessParamsSchema,
  applyTruePeakTrim,
  assertLoudnessOutput,
  buildLoudnessArgs,
  buildLoudnessMeasureArgs,
  createLoudnessNode,
  loudnessNode,
} from '../src/loudness.js';
import type { LoudnessParams } from '../src/loudness.js';

/**
 * Tests for the `loudness` node kind (task P6.04): two-pass loudnorm
 * mastering of the mixed soundtrack to the preset master (integrated
 * loudness, true-peak ceiling, loudness range, limiter ceiling) with
 * linear mode, plus a JSON report of the mastered integrated
 * loudness, true peak and loudness range. Builder tests pin the
 * ffmpeg forms; execute tests master a quiet synthetic tone and read
 * the result back with a fresh loudnorm measurement and the node's
 * own report, so the -14 LUFS and -1.5 dBTP landing is proven, not
 * assumed.
 */

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Quiet tone video: 320x240 at 30 fps for 4 s (120 frames), 440 Hz at 0.05. */
let quietVideo = '';
/** Silent-audio video of the same shape, for the refusal proof. */
let silentVideo = '';
/** Video with no audio stream at all, for the refusal proof. */
let noAudioVideo = '';
/** Tone video at 24 fps, refused against the 30 fps timeline rate. */
let mismatchVideo = '';

/** Frame rate of every fixture, frames per second. */
const FIXTURE_FPS = 30;
/** Exact number of frames every fixture video holds. */
const FIXTURE_FRAME_COUNT = 120;

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateMedia(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-loudness-'));
  quietVideo = join(scratchDir, 'quiet.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=4',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0.05*sin(2*PI*440*t):d=4:s=48000:c=stereo',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      quietVideo,
    ],
    'quiet video',
  );
  silentVideo = join(scratchDir, 'silent.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=4',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=4',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      silentVideo,
    ],
    'silent video',
  );
  noAudioVideo = join(scratchDir, 'no-audio.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      noAudioVideo,
    ],
    'no-audio video',
  );
  mismatchVideo = join(scratchDir, 'mismatch.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=24:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:d=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-ac',
      '2',
      '-shortest',
      mismatchVideo,
    ],
    'mismatch video',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function videoAsset(path: string): Asset {
  return {
    key: 'video-asset-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'mix', kind: 'mix', kindVersion: '1', inputs: [] },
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
 * Builds a node context capturing log lines and findings.
 *
 * @param params - Validated loudness params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its sinks fill.
 */
function fakeContext(
  params: LoudnessParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<LoudnessParams>; logs: string[]; findings: Finding[]; tmpDir: string } {
  const logs: string[] = [];
  const findings: Finding[] = [];
  const record =
    (levelMessage: string) =>
    (message: string): void => {
      logs.push(`${levelMessage}: ${message}`);
    };
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  const root = mkdtempSync(join(tmpdir(), 'cutwright-loudness-case-'));
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  const context: NodeContext<LoudnessParams> = {
    params,
    inputs,
    tmpDir: join(root, 'tmp'),
    outDir: join(root, 'out'),
    rate: { num: FIXTURE_FPS, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
  return { context, logs, findings, tmpDir: join(root, 'tmp') };
}

/**
 * Runs a closure expected to throw a `CutwrightError` and returns it.
 *
 * @param run - Call expected to throw, or the rejected promise.
 * @returns The thrown error.
 */
async function thrownError(run: (() => unknown) | Promise<unknown>): Promise<CutwrightError> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Measures a finished file with a fresh loudnorm pass, so execute
 * tests can prove the mastered output landed near the target.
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
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `loudness measure failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return parseLoudnormMeasurement(run.stderr.split('\n'));
}

/**
 * Reads and parses the node's JSON report asset.
 *
 * @param path - Report file path.
 * @returns The report fields the tests assert on.
 */
function readReport(path: string): {
  integratedLufs: number;
  truePeakDb: number;
  loudnessRange: number;
} {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    integratedLufs: number;
    truePeakDb: number;
    loudnessRange: number;
  };
  return parsed;
}

describe('LoudnessParamsSchema', () => {
  it('defaults to the preset master of the base reel preset', () => {
    const params = LoudnessParamsSchema.parse({});
    expect(params.master.lufs).toBe(-14);
    expect(params.master.truePeakDb).toBe(-1.5);
    // The limiter is opt-in: only a master that names a ceiling (the
    // compiler always does) gets the alimiter stage.
    expect(params.master.limiter).toBeUndefined();
    expect(params.master.loudnessRange).toBe(11);
    expect(params.linear).toBe(true);
  });

  it('accepts the master shape the compiler emits for loudness', () => {
    const params = LoudnessParamsSchema.parse({
      master: { lufs: -14, truePeakDb: -1.5, limiter: 0.89 },
    });
    expect(params.master.lufs).toBe(-14);
    expect(params.master.loudnessRange).toBe(11);
  });

  it('rejects master values outside the audio-chain bands', () => {
    expect(() => LoudnessParamsSchema.parse({ master: { lufs: -3 } })).toThrow();
    expect(() => LoudnessParamsSchema.parse({ master: { truePeakDb: 1 } })).toThrow();
    expect(() => LoudnessParamsSchema.parse({ master: { limiter: 2 } })).toThrow();
    expect(() => LoudnessParamsSchema.parse({ master: { loudnessRange: 0 } })).toThrow();
    expect(() => LoudnessParamsSchema.parse({ bogus: true })).toThrow();
  });

  it('pins the report tolerances at the task bound', () => {
    expect(REQUIRED_LOUDNESS_TOLERANCES.integratedLufs).toBe(0.5);
    expect(REQUIRED_LOUDNESS_TOLERANCES.truePeakDb).toBeLessThanOrEqual(-1.5);
  });
});

describe('loudness builders', () => {
  const params = LoudnessParamsSchema.parse({ master: { limiter: 0.89 } });
  const measurement = {
    measuredIntegratedLufs: -40,
    measuredTruePeakDb: -26,
    measuredLoudnessRange: 2,
    measuredThresholdLufs: -50,
    targetOffsetDb: 26,
  };

  it('measures through the limiter to the null muxer with the JSON form', () => {
    const args = buildLoudnessMeasureArgs({ inputPath: '/media/mix.mov', params });
    const graph = args.join(' ');
    expect(graph).toContain('alimiter=limit=0.89:attack=2:release=60:level=disabled');
    expect(graph).toContain('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json');
    expect(graph).toContain('-f null');
  });

  it('applies the measurement with linear mode and the exact frame count', () => {
    const args = buildLoudnessArgs({
      inputPath: '/media/mix.mov',
      outputPath: '/media/loud.mov',
      params,
      frameCount: FIXTURE_FRAME_COUNT,
      frameRate: { num: FIXTURE_FPS, den: 1 },
      hasVideo: true,
      measurement,
    });
    const graph = args.join(' ');
    expect(graph).toContain('measured_I=-40');
    expect(graph).toContain('offset=26');
    expect(graph).toContain('linear=true');
    expect(graph).toContain('-c:v copy');
    expect(graph).toContain('-c:a pcm_f32le');
    expect(graph).toContain('-frames:v 120');
  });

  it('measures without the limiter for the report pass', () => {
    const graph = buildLoudnessMeasureArgs({
      inputPath: '/media/loud.mov',
      params,
      withLimiter: false,
    }).join(' ');
    expect(graph).not.toContain('alimiter=');
    expect(graph).toContain('print_format=json');
  });

  it('builds an audio-only apply without picture mapping', () => {
    const graph = buildLoudnessArgs({
      inputPath: '/media/mix.mov',
      outputPath: '/media/loud.mov',
      params,
      frameCount: FIXTURE_FRAME_COUNT,
      frameRate: { num: FIXTURE_FPS, den: 1 },
      hasVideo: false,
      measurement,
    }).join(' ');
    expect(graph).not.toContain('-c:v copy');
    expect(graph).not.toContain('-frames:v');
    expect(graph).toContain('aresample=48000');
  });

  it('omits the limiter when the master sets none and honours linear=false', () => {
    const noLimiter = LoudnessParamsSchema.parse({ master: { limiter: undefined }, linear: false });
    const graph = buildLoudnessArgs({
      inputPath: '/media/mix.mov',
      outputPath: '/media/loud.mov',
      params: noLimiter,
      frameCount: FIXTURE_FRAME_COUNT,
      frameRate: { num: FIXTURE_FPS, den: 1 },
      hasVideo: true,
      measurement,
    }).join(' ');
    expect(graph).not.toContain('alimiter=');
    expect(graph).toContain('linear=false');
  });
});

describe('applyTruePeakTrim', () => {
  it('pulls an over-ceiling file down to at most the true-peak target', async () => {
    const loudPath = join(scratchDir, 'loud-for-trim.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x240:r=30:d=4',
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.9*sin(2*PI*440*t):d=4:s=48000:c=stereo',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'pcm_s16le',
        '-shortest',
        loudPath,
      ],
      'loud video',
    );
    const targetTruePeakDb = -1.5;
    const before = measureFinished(loudPath);
    expect(before.measuredTruePeakDb).toBeGreaterThan(targetTruePeakDb);
    const trimDb = targetTruePeakDb - before.measuredTruePeakDb;
    expect(trimDb).toBeLessThan(0);
    const trimmedPath = join(scratchDir, 'loud-trimmed.mov');
    await applyTruePeakTrim(loudPath, trimmedPath, trimDb, true, new AbortController().signal);
    const after = measureFinished(trimmedPath);
    // A pure gain trim moves the true peak by the trim itself, so the
    // overshooting file must land at (not over) the ceiling; a no-op
    // trim would leave it well above the target.
    expect(after.measuredTruePeakDb).toBeLessThanOrEqual(targetTruePeakDb);
    expect(
      Math.abs(before.measuredTruePeakDb + trimDb - after.measuredTruePeakDb),
    ).toBeLessThanOrEqual(0.2);
    const probe = await probeMedia(trimmedPath);
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
  });

  it('refuses a zero, positive or non-finite trim gain with CR-E3003', async () => {
    for (const trimDb of [0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const error = await thrownError(
        applyTruePeakTrim(
          join(scratchDir, 'loud-for-trim.mp4'),
          join(scratchDir, 'loud-trim-refused.mov'),
          trimDb,
          false,
          new AbortController().signal,
        ),
      );
      expect(error.finding.code).toBe('CR-E3003');
      expect(error.finding.data).toMatchObject({ reason: 'true-peak-trim-invalid' });
    }
  });

  it('re-exports the same trim seam from the package index', () => {
    expect(indexApplyTruePeakTrim).toBe(applyTruePeakTrim);
  });
});

describe('loudness node kind', () => {
  it('declares the video-in, video-and-report-out contract', () => {
    expect(loudnessNode.kind).toBe('loudness');
    expect(loudnessNode.version).toBe('1');
    expect(loudnessNode.inputs).toEqual({ video: 'video' });
    expect(loudnessNode.outputs).toEqual({ video: 'video', report: 'json' });
    expect(loudnessNode.deterministic).toBe(true);
    expect(LOUDNESS_MEMORY_MB).toBe(1024);
    expect(loudnessNode.resources).toEqual({ heavy: true, memoryMb: 1024 });
  });

  it('re-exports the same values from the package index', () => {
    expect(indexLoudnessNode).toBe(loudnessNode);
    expect(indexCreateLoudnessNode).toBe(createLoudnessNode);
    expect(IndexLoudnessParamsSchema).toBe(LoudnessParamsSchema);
    expect(indexBuildLoudnessArgs).toBe(buildLoudnessArgs);
    expect(indexBuildLoudnessMeasureArgs).toBe(buildLoudnessMeasureArgs);
    expect(indexAssertLoudnessOutput).toBe(assertLoudnessOutput);
    expect(INDEX_LOUDNESS_MEMORY_MB).toBe(LOUDNESS_MEMORY_MB);
    expect(INDEX_REQUIRED_TOLERANCES).toBe(REQUIRED_LOUDNESS_TOLERANCES);
  });

  it('refuses to run without the video input', async () => {
    const { context } = fakeContext(LoudnessParamsSchema.parse({}), {});
    const error = await thrownError(loudnessNode.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('video');
  });

  it('masters a quiet tone to -14 LUFS within 0.5 LU and reports it', async () => {
    const { context, logs } = fakeContext(
      LoudnessParamsSchema.parse({ master: { limiter: 0.89 } }),
      {
        video: videoAsset(quietVideo),
      },
    );

    const assets = await loudnessNode.execute(context);

    expect(assets.video.type).toBe('video');
    expect(assets.video.producedBy).toEqual({
      node: 'loudness',
      kind: 'loudness',
      kindVersion: '1',
      inputs: ['video-asset-key'],
    });
    expect(assets.report.type).toBe('json');
    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
    // Independent measurement of the finished file: the mastered
    // output must land at the preset master, not merely claim to.
    const finished = measureFinished(assets.video.path);
    expect(Math.abs(finished.measuredIntegratedLufs + 14)).toBeLessThanOrEqual(0.5);
    expect(finished.measuredTruePeakDb).toBeLessThanOrEqual(-1.5);
    // The report asset carries the same measured values.
    const report = readReport(assets.report.path);
    expect(Math.abs(report.integratedLufs + 14)).toBeLessThanOrEqual(0.5);
    expect(report.truePeakDb).toBeLessThanOrEqual(-1.5);
    expect(Number.isFinite(report.loudnessRange)).toBe(true);
    expect(logs.join('\n')).toContain('LUFS');
    // The report file holds no absolute machine paths.
    expect(readFileSync(assets.report.path, 'utf8')).not.toContain(scratchDir);
  });

  it('refuses silent audio and leaves no output behind', async () => {
    const { context, tmpDir } = fakeContext(LoudnessParamsSchema.parse({}), {
      video: videoAsset(silentVideo),
    });
    const error = await thrownError(loudnessNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(existsSync(join(tmpDir, 'loudness.mov'))).toBe(false);
    expect(existsSync(join(tmpDir, 'loudness.json'))).toBe(false);
  });

  it('refuses a video with no audio stream and a frame-rate mismatch', async () => {
    const params = LoudnessParamsSchema.parse({ master: { limiter: 0.89 } });
    const noAudioRun = fakeContext(params, { video: videoAsset(noAudioVideo) });
    const noAudioError = await thrownError(loudnessNode.execute(noAudioRun.context));
    expect(noAudioError.finding.code).toBe('CR-E3002');

    const mismatchRun = fakeContext(params, { video: videoAsset(mismatchVideo) });
    const mismatchError = await thrownError(loudnessNode.execute(mismatchRun.context));
    expect(mismatchError.finding.code).toBe('CR-E3002');
    expect(mismatchError.finding.message).toContain('frame rate');
  });

  it('guards the finished output frame count and audio codec', async () => {
    const probe = await probeMedia(quietVideo);
    const wrongAudio = {
      ...probe,
      audio: probe.audio === null ? null : { ...probe.audio, codecName: 'aac' },
    };
    const error = await thrownError(() => {
      assertLoudnessOutput({
        outputPath: '/media/loud.mov',
        sourcePath: quietVideo,
        expectedFrameCount: FIXTURE_FRAME_COUNT,
        outputProbe: wrongAudio,
      });
    });
    expect(error.finding.code).toBe('CR-E3101');
    expect(existsSync(join(scratchDir, 'quiet.mp4'))).toBe(true);

    const wrongFrames = {
      ...probe,
      durationFrames: 30 as never,
      video:
        probe.video === null
          ? null
          : { ...probe.video, durationFrames: 30 as never, reportedFrameCount: 30 },
    };
    const frameError = await thrownError(() => {
      assertLoudnessOutput({
        outputPath: '/media/loud.mov',
        sourcePath: quietVideo,
        expectedFrameCount: FIXTURE_FRAME_COUNT,
        outputProbe: wrongFrames,
      });
    });
    expect(frameError.finding.code).toBe('CR-E3101');
    expect(frameError.finding.message).toContain('frame count');
  });
});
