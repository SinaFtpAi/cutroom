import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import {
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  CutwrightError,
  createClip,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  frameRange,
  toFrame,
} from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import * as mediaPackage from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AUDIO_CHAIN_MEMORY_MB as INDEX_AUDIO_CHAIN_MEMORY_MB,
  AudioChainParamsSchema as IndexAudioChainParamsSchema,
  STORY_AUDIO_HIGHPASS_HZ as INDEX_STORY_AUDIO_HIGHPASS_HZ,
  STORY_FADE_IN_SECONDS as INDEX_STORY_FADE_IN_SECONDS,
  STORY_FADE_OUT_SECONDS as INDEX_STORY_FADE_OUT_SECONDS,
  assertAudioChainOutput as indexAssertAudioChainOutput,
  audioChainNode as indexAudioChainNode,
  buildAudioChainArgs as indexBuildAudioChainArgs,
  buildAudioChainMeasureArgs as indexBuildAudioChainMeasureArgs,
  createAudioChainNode as indexCreateAudioChainNode,
  parseLoudnormMeasurement as indexParseLoudnormMeasurement,
} from '../src/index.js';
import {
  AUDIO_CHAIN_MEMORY_MB,
  AudioChainParamsSchema,
  STORY_AUDIO_HIGHPASS_HZ,
  STORY_FADE_IN_SECONDS,
  STORY_FADE_OUT_SECONDS,
  assertAudioChainOutput,
  audioChainNode,
  buildAudioChainArgs,
  buildAudioChainMeasureArgs,
  createAudioChainNode,
  deriveAudioShotsFromTimeline,
  parseLoudnormMeasurement,
} from '../src/audio-chain.js';
import type {
  AudioChainParams,
  BuildAudioChainArgsOptions,
  BuildAudioChainMeasureArgsOptions,
} from '../src/audio-chain.js';

/**
 * Tests for the `audio-chain` node kind (task P3.08): per-shot highpass
 * and fades, concatenation of the shot branches, an optional limiter and
 * two-pass loudnorm (measure, then apply) on a video file's audio track.
 * Builder tests pin the ffmpeg arguments; execute tests run the real
 * chain on synthetic tone clips and read loudness back with a fresh
 * loudnorm measurement, so the mastering claim is proven, not assumed.
 */

/** Synthetic clip: 320x240 at 30 fps for 2 seconds (60 frames). */
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const VIDEO_FPS = 30;
const VIDEO_FRAME_COUNT = 60;

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Blue video with a 440 Hz tone at 30 fps, 60 frames. */
let toneVideo = '';
/** Blue video with no audio stream at all. */
let silentVideo = '';
/** Blue video carrying digital silence instead of a tone. */
let quietVideo = '';
/** Blue video with one loud 440 Hz burst at 0.9-1.1 s, for alignment. */
let burstVideo = '';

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

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-key`,
    type,
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'overlay', kind: 'overlay', kindVersion: '1', inputs: [] },
  };
}

/**
 * Runs a closure expected to throw a `CutwrightError` and returns it.
 *
 * @param run - Call expected to throw.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Builds a fake probe of a finished audio-chain output for the guard
 * tests: an H.264 video with float-PCM audio unless overridden.
 *
 * @param options - Frame count, audio codec and video codec overrides.
 * @returns The probe result.
 */
function probeOf(options: {
  frames: number;
  audioCodecName?: string | null;
  videoCodecName?: string | null;
}): MediaProbe {
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: options.videoCodecName ?? 'h264',
    pixelFormat: 'yuv420p',
    width: VIDEO_WIDTH,
    height: VIDEO_HEIGHT,
    rotation: 0,
    frameRate: { num: VIDEO_FPS, den: 1 },
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  const audioCodecName =
    options.audioCodecName === undefined ? 'pcm_f32le' : options.audioCodecName;
  const audio: MediaProbe['audio'] =
    audioCodecName === null
      ? null
      : {
          index: 1,
          codecName: audioCodecName,
          sampleRate: 48000,
          channels: 1,
          channelLayout: 'mono',
          durationSeconds: options.frames / VIDEO_FPS,
        };
  return {
    path: '/media/chained.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    frameRate: { num: VIDEO_FPS, den: 1 },
    rotation: 0,
    width: VIDEO_WIDTH,
    height: VIDEO_HEIGHT,
    color: video.color,
    hdr: 'none',
    appleLog: 'not-apple-log',
    video,
    audio,
    findings: [],
  };
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed audio-chain params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its recording findings and folders.
 */
function makeContext(
  params: AudioChainParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<AudioChainParams>; findings: Finding[]; tmpDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-audio-chain-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<AudioChainParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: VIDEO_FPS, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, findings, tmpDir };
}

/**
 * The builder options of the representative two-shot case, with overrides.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete builder options for a 60-frame tone video.
 */
function builderOptions(
  overrides: Partial<BuildAudioChainArgsOptions> = {},
): BuildAudioChainArgsOptions {
  return {
    inputPath: '/media/tone.mp4',
    outputPath: '/media/chained.mp4',
    params: AudioChainParamsSchema.parse({
      shots: [
        { startFrame: 0, endFrame: 30 },
        { startFrame: 30, endFrame: 60 },
      ],
      limiter: { limit: 0.89 },
    }),
    frameCount: toFrame(VIDEO_FRAME_COUNT),
    frameRate: { num: VIDEO_FPS, den: 1 },
    hasVideo: true,
    measurement: {
      measuredIntegratedLufs: -20,
      measuredTruePeakDb: -3,
      measuredLoudnessRange: 5,
      measuredThresholdLufs: -30,
      targetOffsetDb: 6,
    },
    ...overrides,
  };
}

/**
 * The measure-builder options matching {@link builderOptions}.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete measure options for the same two-shot case.
 */
function measureOptions(
  overrides: Partial<BuildAudioChainMeasureArgsOptions> = {},
): BuildAudioChainMeasureArgsOptions {
  const { params, frameCount, frameRate } = builderOptions();
  return {
    inputPath: '/media/tone.mp4',
    params,
    frameCount,
    frameRate,
    ...overrides,
  };
}

/**
 * Measures integrated loudness of a file with a fresh loudnorm pass, so
 * execute tests can prove the mastered output landed near -14 LUFS.
 *
 * @param path - Media file to measure.
 * @returns The parsed loudnorm measurement.
 */
function measureLoudness(path: string): ReturnType<typeof parseLoudnormMeasurement> {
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
 * Decodes a file's audio as mono float samples at 48 kHz, for the
 * sample-alignment proof (finding 7).
 *
 * @param path - Media file to decode.
 * @returns The decoded samples.
 */
function decodedMonoSamples(path: string): Float32Array {
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      '-',
    ],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(run.status, `sample decode failed: ${String(run.stderr).slice(-1000)}`).toBe(0);
  return new Float32Array(run.stdout.buffer, run.stdout.byteOffset, run.stdout.byteLength / 4);
}

/**
 * Onset sample of the generated burst: the first sample after 0.8 s
 * reaching 20% of the burst peak. A relative threshold keeps the
 * measure independent of the chain's loudnorm gain.
 *
 * @param samples - Decoded mono samples at 48 kHz.
 * @returns The onset sample index, or -1 when no burst is present.
 */
function burstOnsetSample(samples: Float32Array): number {
  const searchStart = Math.floor(0.8 * 48000);
  const searchEnd = Math.floor(1.2 * 48000);
  let peak = 0;
  for (let sampleIndex = searchStart; sampleIndex < searchEnd; sampleIndex += 1) {
    peak = Math.max(peak, Math.abs(samples[sampleIndex] ?? 0));
  }
  expect(peak).toBeGreaterThan(0);
  for (let sampleIndex = searchStart; sampleIndex < searchEnd; sampleIndex += 1) {
    if (Math.abs(samples[sampleIndex] ?? 0) >= peak * 0.2) {
      return sampleIndex;
    }
  }
  return -1;
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-audio-chain-'));
  toneVideo = join(scratchDir, 'tone.mp4');
  silentVideo = join(scratchDir, 'silent.mp4');
  quietVideo = join(scratchDir, 'quiet.mp4');
  burstVideo = join(scratchDir, 'burst.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      toneVideo,
    ],
    'tone video',
  );
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
      '-map',
      '0:v',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      silentVideo,
    ],
    'silent video',
  );
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.95*sin(2*PI*440*t)*if(between(t\\,0.9\\,1.1)\\,1\\,0)':sample_rate=48000:duration=2:channel_layout=mono",
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      burstVideo,
    ],
    'burst video',
  );
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=mono:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      quietVideo,
    ],
    'quiet video',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('audio-chain params and node contract', () => {
  it('defaults to the story highpass and fades from task P3.08', () => {
    const params = AudioChainParamsSchema.parse({});
    expect(params.highpassHz).toBe(80);
    expect(params.fadeInSeconds).toBe(STORY_FADE_IN_SECONDS);
    expect(STORY_FADE_IN_SECONDS).toBe(0.02);
    expect(STORY_FADE_OUT_SECONDS).toBe(0.04);
    expect(params.fadeOutSeconds).toBe(0.04);
    expect(params.loudness).toEqual({
      integratedLufs: -14,
      truePeakDb: -1.5,
      loudnessRange: 11,
    });
    expect(params.shots).toBeUndefined();
    expect(params.limiter).toBeUndefined();
  });

  it('pins the master bounds shared with the compiler mirror', () => {
    // The schema bounds are the exported `@cutwright/core` constants
    // the compiler validates preset masters against (task P3.08
    // review round 2, finding 9): parsing at the bounds must succeed
    // and just outside them must fail, pinning the single source.
    expect(
      AudioChainParamsSchema.safeParse({
        loudness: {
          integratedLufs: AUDIO_CHAIN_MIN_LUFS,
          truePeakDb: AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
        },
        limiter: { limit: AUDIO_CHAIN_MIN_LIMITER },
      }).success,
    ).toBe(true);
    expect(
      AudioChainParamsSchema.safeParse({
        loudness: {
          integratedLufs: AUDIO_CHAIN_MAX_LUFS,
          truePeakDb: AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
        },
        limiter: { limit: AUDIO_CHAIN_MAX_LIMITER },
      }).success,
    ).toBe(true);
    expect(
      AudioChainParamsSchema.safeParse({ loudness: { integratedLufs: AUDIO_CHAIN_MIN_LUFS - 1 } })
        .success,
    ).toBe(false);
    expect(
      AudioChainParamsSchema.safeParse({ loudness: { integratedLufs: AUDIO_CHAIN_MAX_LUFS + 1 } })
        .success,
    ).toBe(false);
    expect(
      AudioChainParamsSchema.safeParse({
        loudness: { truePeakDb: AUDIO_CHAIN_MIN_TRUE_PEAK_DB - 0.5 },
      }).success,
    ).toBe(false);
    expect(
      AudioChainParamsSchema.safeParse({
        loudness: { truePeakDb: AUDIO_CHAIN_MAX_TRUE_PEAK_DB + 0.5 },
      }).success,
    ).toBe(false);
    expect(
      AudioChainParamsSchema.safeParse({ limiter: { limit: AUDIO_CHAIN_MIN_LIMITER / 2 } }).success,
    ).toBe(false);
    expect(
      AudioChainParamsSchema.safeParse({ limiter: { limit: AUDIO_CHAIN_MAX_LIMITER + 0.1 } })
        .success,
    ).toBe(false);
  });

  it('declares the video-in, video-out contract at its memory cap', () => {
    expect(audioChainNode.kind).toBe('audio-chain');
    // The measured cut-plan timeline rides in as its own port so the
    // node can recompute shot spans from measured edges (task P3.08
    // fix round, finding 3); direct callers that wire no timeline
    // keep the declared-shots fallback.
    expect(audioChainNode.inputs).toEqual({ video: 'video', timeline: 'timeline' });
    expect(audioChainNode.outputs).toEqual({ video: 'video' });
    expect(audioChainNode.deterministic).toBe(true);
    expect(audioChainNode.resources.memoryMb).toBe(AUDIO_CHAIN_MEMORY_MB);
    // Two loudnorm decode passes over the copied stream take the heavy
    // lock under constitution C9 (task P3.08 review, finding 5).
    expect(audioChainNode.resources.heavy).toBe(true);
    // The loudnorm parser lives beside the media builders it serves
    // (finding 11); this package only re-exports it.
    expect(mediaPackage.parseLoudnormMeasurement).toBe(parseLoudnormMeasurement);
    expect(indexAudioChainNode).toBe(audioChainNode);
    expect(IndexAudioChainParamsSchema).toBe(AudioChainParamsSchema);
    expect(indexCreateAudioChainNode).toBe(createAudioChainNode);
    expect(indexBuildAudioChainArgs).toBe(buildAudioChainArgs);
    expect(indexBuildAudioChainMeasureArgs).toBe(buildAudioChainMeasureArgs);
    expect(indexParseLoudnormMeasurement).toBe(parseLoudnormMeasurement);
    expect(indexAssertAudioChainOutput).toBe(assertAudioChainOutput);
    expect(INDEX_AUDIO_CHAIN_MEMORY_MB).toBe(AUDIO_CHAIN_MEMORY_MB);
    expect(INDEX_STORY_AUDIO_HIGHPASS_HZ).toBe(STORY_AUDIO_HIGHPASS_HZ);
    expect(INDEX_STORY_FADE_IN_SECONDS).toBe(STORY_FADE_IN_SECONDS);
    expect(INDEX_STORY_FADE_OUT_SECONDS).toBe(STORY_FADE_OUT_SECONDS);
  });
});

describe('buildAudioChainArgs', () => {
  it('builds per-shot highpass, fades, concat, limiter and applied loudnorm', () => {
    const args = buildAudioChainArgs(builderOptions());
    const graph = args.join(' ');
    expect(graph).toContain('asplit=2');
    expect(graph).toContain('highpass=f=80');
    expect(graph).toContain('afade=t=in:st=0:d=0.02');
    expect(graph).toContain('afade=t=out:st=0.96:d=0.04');
    expect(graph).toContain('concat=n=2:v=0:a=1');
    expect(graph).toContain('alimiter=limit=0.89');
    // Finding 7: lookahead latency compensation in the apply pass,
    // so the limiter delay never shifts audio against the picture.
    expect(graph).toContain('latency=1');
    expect(graph).toContain('loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=-20');
    expect(graph).toContain('linear=true');
    expect(args).toContain('-c:v');
    expect(args).toContain('copy');
    expect(args).toContain('pcm_f32le');
    expect(args).toContain('-frames:v');
    expect(args.at(-1)).toBe('/media/chained.mp4');
  });

  it('omits the limiter when none is set and skips concat for one shot', () => {
    const args = buildAudioChainArgs(
      builderOptions({
        params: AudioChainParamsSchema.parse({ shots: [{ startFrame: 0, endFrame: 60 }] }),
      }),
    );
    const graph = args.join(' ');
    expect(graph).not.toContain('alimiter');
    expect(graph).not.toContain('concat=');
    expect(graph).not.toContain('asplit=');
    expect(graph).toContain('afade=t=out:st=1.96:d=0.04');
  });

  it('rejects shots that do not tile the input exactly', () => {
    const gap = thrownError(() =>
      buildAudioChainArgs(
        builderOptions({
          params: AudioChainParamsSchema.parse({
            shots: [
              { startFrame: 0, endFrame: 30 },
              { startFrame: 31, endFrame: 60 },
            ],
          }),
        }),
      ),
    );
    expect(gap.finding.code).toBe('CR-E3003');
    const short = thrownError(() =>
      buildAudioChainArgs(
        builderOptions({
          params: AudioChainParamsSchema.parse({ shots: [{ startFrame: 0, endFrame: 59 }] }),
        }),
      ),
    );
    expect(short.finding.code).toBe('CR-E3003');
  });

  it('rejects fades that do not fit inside a shot', () => {
    const error = thrownError(() =>
      buildAudioChainArgs(
        builderOptions({
          params: AudioChainParamsSchema.parse({
            fadeInSeconds: 0.6,
            fadeOutSeconds: 0.6,
            shots: [{ startFrame: 0, endFrame: 30 }],
          }),
          frameCount: toFrame(30),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('rejects a zero frame count with the encode-expectation code', () => {
    const error = thrownError(() =>
      buildAudioChainArgs(builderOptions({ frameCount: toFrame(0) })),
    );
    expect(error.finding.code).toBe('CR-E3101');
  });
});

describe('buildAudioChainMeasureArgs', () => {
  it('measures with the print_format=json loudnorm form to null output', () => {
    const args = buildAudioChainMeasureArgs(measureOptions());
    const graph = args.join(' ');
    expect(graph).toContain('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json');
    // Finding 7: the measure pass carries the same compensated
    // limiter, so measurement and apply hear the same timing.
    expect(graph).toContain('latency=1');
    expect(graph).toContain('highpass=f=80');
    expect(args).toContain('-f');
    expect(args.at(-1)).toBe('-');
    expect(args).not.toContain('pcm_f32le');
  });
});

describe('parseLoudnormMeasurement', () => {
  it('reads the prefixed JSON report ffmpeg prints on stderr', () => {
    const measurement = parseLoudnormMeasurement([
      '[Parsed_loudnorm_0 @ 0x1234] {',
      '[Parsed_loudnorm_0 @ 0x1234]\t"input_i" : "-20.5",',
      '[Parsed_loudnorm_0 @ 0x1234]\t"input_tp" : "-3.2",',
      '[Parsed_loudnorm_0 @ 0x1234]\t"input_lra" : "5.1",',
      '[Parsed_loudnorm_0 @ 0x1234]\t"input_thresh" : "-30.4",',
      '[Parsed_loudnorm_0 @ 0x1234]\t"target_offset" : "6.5"',
      '[Parsed_loudnorm_0 @ 0x1234] }',
    ]);
    expect(measurement).toEqual({
      measuredIntegratedLufs: -20.5,
      measuredTruePeakDb: -3.2,
      measuredLoudnessRange: 5.1,
      measuredThresholdLufs: -30.4,
      targetOffsetDb: 6.5,
    });
  });

  it('refuses output with no loudnorm report', () => {
    const error = thrownError(() => parseLoudnormMeasurement(['[info] nothing here']));
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('refuses a silent measurement (-inf integrated loudness)', () => {
    const error = thrownError(() =>
      parseLoudnormMeasurement([
        '{',
        '"input_i" : "-inf",',
        '"input_tp" : "-inf",',
        '"input_lra" : "0.0",',
        '"input_thresh" : "-inf",',
        '"target_offset" : "0.0"',
        '}',
      ]),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });
});

describe('assertAudioChainOutput', () => {
  it('accepts a finished chain output with exact frames and PCM audio', () => {
    expect(() => {
      assertAudioChainOutput({
        outputPath: '/media/chained.mp4',
        sourcePath: toneVideo,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        outputProbe: probeOf({ frames: VIDEO_FRAME_COUNT }),
      });
    }).not.toThrow();
  });

  it('rejects a frame count mismatch', () => {
    const error = thrownError(() => {
      assertAudioChainOutput({
        outputPath: '/media/chained.mp4',
        sourcePath: toneVideo,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        outputProbe: probeOf({ frames: VIDEO_FRAME_COUNT - 1 }),
      });
    });
    expect(error.finding.code).toBe('CR-E3101');
  });

  it('rejects an output with no audio stream', () => {
    const error = thrownError(() => {
      assertAudioChainOutput({
        outputPath: '/media/chained.mp4',
        sourcePath: toneVideo,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        outputProbe: probeOf({ frames: VIDEO_FRAME_COUNT, audioCodecName: null }),
      });
    });
    expect(error.finding.code).toBe('CR-E3101');
  });
});

describe('deriveAudioShotsFromTimeline', () => {
  // Measured clips: L01 keeps source frames 12..111 (its tone onset
  // measured after the declared window head) and L02 keeps 138..240.
  // The declared L01 camera shot at source frame 54 therefore lands
  // at timeline frame 54 - 12 = 42, not at the declared-span tiling
  // position 54 (task P3.08 fix round, finding 3).
  const measuredTimeline = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
    createTrack('Video', [
      createClip('L01', frameRange(toFrame(12), toFrame(111))),
      createClip('L02', frameRange(toFrame(138), toFrame(240))),
    ]),
  ]);

  it('places declared shots inside measured clips and tiles the timeline', () => {
    expect(
      deriveAudioShotsFromTimeline(measuredTimeline, [
        { segmentId: 'L01', startFrame: 12 },
        { segmentId: 'L01', startFrame: 54 },
      ]),
    ).toEqual([
      { startFrame: 0, endFrame: 42 },
      { startFrame: 42, endFrame: 99 },
      { startFrame: 99, endFrame: 201 },
    ]);
  });

  it('collapses declared shots the measured clip no longer contains', () => {
    // A shot at the declared segment head (source frame 132) sits
    // before the measured L02 in-frame 138, so it starts no span.
    expect(
      deriveAudioShotsFromTimeline(measuredTimeline, [{ segmentId: 'L02', startFrame: 132 }]),
    ).toEqual([
      { startFrame: 0, endFrame: 99 },
      { startFrame: 99, endFrame: 201 },
    ]);
  });

  it('refuses a declared shot naming an unknown segment', () => {
    const error = thrownError(() =>
      deriveAudioShotsFromTimeline(measuredTimeline, [{ segmentId: 'L99', startFrame: 0 }]),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('refuses a measured timeline at a different rate than expected', () => {
    // Frame spans are rate-relative (task P3.08 review round 2,
    // finding 6): silently deriving 30 fps spans for a 25 fps run
    // would put every fade at the wrong audio time, so the mismatch
    // refuses CR-E3003 instead of mis-tiling later.
    const error = thrownError(() =>
      deriveAudioShotsFromTimeline(measuredTimeline, [], { num: 25, den: 1 }),
    );
    expect(error.finding.code).toBe('CR-E3003');
    // An unreduced spelling of the same speed still matches.
    expect(deriveAudioShotsFromTimeline(measuredTimeline, [], { num: 60, den: 2 })).toEqual([
      { startFrame: 0, endFrame: 99 },
      { startFrame: 99, endFrame: 201 },
    ]);
  });

  it('counts a disabled clip in the placement instead of skipping it', () => {
    // Core placement counts disabled nodes (timeline ops `duration`):
    // skipping the disabled L02 would pull L03 (and its shots) 60
    // frames early and mis-place every later fade.
    const timeline = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
      createTrack('Video', [
        createClip('L01', frameRange(toFrame(0), toFrame(60))),
        createClip('L02', frameRange(toFrame(100), toFrame(160)), { enabled: false }),
        createClip('L03', frameRange(toFrame(200), toFrame(260))),
      ]),
    ]);
    expect(deriveAudioShotsFromTimeline(timeline, [{ segmentId: 'L02', startFrame: 130 }])).toEqual(
      [
        { startFrame: 0, endFrame: 60 },
        { startFrame: 60, endFrame: 90 },
        { startFrame: 90, endFrame: 120 },
        { startFrame: 120, endFrame: 180 },
      ],
    );
  });

  it('lets an adjustment clip occupy its range between media clips', () => {
    // An adjustment clip carries no measured segment span but still
    // occupies timeline frames; L02 therefore starts at frame 90,
    // not at frame 60 where a skipping reader would place it.
    const timeline = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
      createTrack('Video', [
        createClip('L01', frameRange(toFrame(0), toFrame(60))),
        createClip('grade-pass', frameRange(toFrame(0), toFrame(30)), { kind: 'adjustment' }),
        createClip('L02', frameRange(toFrame(100), toFrame(160))),
      ]),
    ]);
    expect(deriveAudioShotsFromTimeline(timeline, [{ segmentId: 'L02', startFrame: 130 }])).toEqual(
      [
        { startFrame: 0, endFrame: 60 },
        { startFrame: 60, endFrame: 90 },
        { startFrame: 90, endFrame: 120 },
        { startFrame: 120, endFrame: 150 },
      ],
    );
  });

  it('places clips either side of a transition contiguously', () => {
    // A transition straddles the cut and adds no time (core
    // placement): L02 still starts where L01 ends, so its declared
    // shot lands at the same frame as without the transition.
    const timeline = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
      createTrack('Video', [
        createClip('L01', frameRange(toFrame(0), toFrame(60))),
        createTransition('crossfade', 'crossfade', 10, 10),
        createClip('L02', frameRange(toFrame(100), toFrame(160))),
      ]),
    ]);
    expect(deriveAudioShotsFromTimeline(timeline, [{ segmentId: 'L02', startFrame: 130 }])).toEqual(
      [
        { startFrame: 0, endFrame: 60 },
        { startFrame: 60, endFrame: 90 },
        { startFrame: 90, endFrame: 120 },
      ],
    );
  });

  it('reads media clips nested in a stack inside the video track', () => {
    // A nested stack plays its tracks in sequence for placement
    // (core `flatten`): the L02 clip inside the stack follows L01
    // contiguously instead of vanishing from the derivation.
    const timeline = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
      createTrack('Video', [
        createClip('L01', frameRange(toFrame(0), toFrame(60))),
        createStack('nested', [
          createTrack('Video', [createClip('L02', frameRange(toFrame(100), toFrame(160)))]),
        ]),
      ]),
    ]);
    expect(deriveAudioShotsFromTimeline(timeline, [{ segmentId: 'L02', startFrame: 130 }])).toEqual(
      [
        { startFrame: 0, endFrame: 60 },
        { startFrame: 60, endFrame: 90 },
        { startFrame: 90, endFrame: 120 },
      ],
    );
  });
});

describe('audioChainNode.execute', () => {
  it('chains two shots and masters the tone to about -14 LUFS', async () => {
    const { ctx } = makeContext(
      AudioChainParamsSchema.parse({
        shots: [
          { startFrame: 0, endFrame: 30 },
          { startFrame: 30, endFrame: 60 },
        ],
        limiter: { limit: 0.89 },
      }),
      { video: fileAsset(toneVideo, 'video') },
    );
    const assets = await audioChainNode.execute(ctx);
    expect(assets.video.type).toBe('video');
    expect(assets.video.producedBy.kind).toBe('audio-chain');
    expect(existsSync(assets.video.path)).toBe(true);
    const measurement = measureLoudness(assets.video.path);
    // The export-QA gate tolerances (presets/base/story.yaml): within
    // 1 LU of -14 and true peak at most -1 dBTP, no extra slack here
    // because this PCM output is measured before any AAC encode.
    expect(Math.abs(measurement.measuredIntegratedLufs - -14)).toBeLessThanOrEqual(1);
    expect(measurement.measuredTruePeakDb).toBeLessThanOrEqual(-1);
  }, 120_000);

  it('keeps the burst sample-aligned across a cut under the limiter (finding 7)', async () => {
    // Regression: an uncompensated lookahead limiter delays the
    // mastered audio against the copied picture. The burst starts
    // 0.1 s before the 1.0 s shot cut and must land within a few
    // samples of its input onset, not a lookahead later.
    const { ctx } = makeContext(
      AudioChainParamsSchema.parse({
        shots: [
          { startFrame: 0, endFrame: 30 },
          { startFrame: 30, endFrame: 60 },
        ],
        limiter: { limit: 0.5, attack: 2, release: 60 },
      }),
      { video: fileAsset(burstVideo, 'video') },
    );
    const assets = await audioChainNode.execute(ctx);
    const inputOnset = burstOnsetSample(decodedMonoSamples(burstVideo));
    const outputOnset = burstOnsetSample(decodedMonoSamples(assets.video.path));
    expect(inputOnset).toBeGreaterThan(0);
    expect(Math.abs(outputOnset - inputOnset)).toBeLessThanOrEqual(48);
  }, 120_000);

  it('refuses a missing video input', async () => {
    const { ctx } = makeContext(AudioChainParamsSchema.parse({}), {});
    await expect(audioChainNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('refuses a video with no audio stream', async () => {
    const { ctx } = makeContext(AudioChainParamsSchema.parse({}), {
      video: fileAsset(silentVideo, 'video'),
    });
    await expect(audioChainNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
  });

  it('refuses silent audio and leaves no output behind', async () => {
    const { ctx, tmpDir } = makeContext(AudioChainParamsSchema.parse({}), {
      video: fileAsset(quietVideo, 'video'),
    });
    await expect(audioChainNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'audio-chain.mov'))).toBe(false);
  }, 120_000);

  it('recomputes shots from the measured timeline input, not declared spans', async () => {
    // The wired timeline measures one 60-frame clip starting at source
    // frame 10; the declared shot at source frame 69 would leave a
    // one-frame tail span that cannot hold both fades, so the chain
    // refuses CR-E3003. Without timeline derivation the valid declared
    // tiling below would execute, so this refusal pins the recompute
    // (task P3.08 fix round, finding 3).
    const timelinePath = join(scratchDir, 'measured-timeline.json');
    const measured = createTimeline('cut-plan', { num: VIDEO_FPS, den: 1 }, [
      createTrack('Video', [createClip('L01', frameRange(toFrame(10), toFrame(70)))]),
    ]);
    writeFileSync(timelinePath, `${JSON.stringify(measured)}\n`, 'utf8');
    const { ctx } = makeContext(
      AudioChainParamsSchema.parse({
        shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT }],
        declaredShots: [{ segmentId: 'L01', startFrame: 69 }],
      }),
      { video: fileAsset(toneVideo, 'video'), timeline: fileAsset(timelinePath, 'timeline') },
    );
    await expect(audioChainNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  }, 120_000);

  it('refuses a wired timeline whose rate disagrees with the run rate', async () => {
    // The measured timeline is written at 25 fps while the run (and
    // the probed video) is 30 fps: deriving spans across rates would
    // mis-place every fade, so execute refuses CR-E3003 before any
    // ffmpeg pass (task P3.08 review round 2, finding 6).
    const timelinePath = join(scratchDir, 'measured-timeline-rate.json');
    const measured = createTimeline('cut-plan', { num: 25, den: 1 }, [
      createTrack('Video', [createClip('L01', frameRange(toFrame(0), toFrame(60)))]),
    ]);
    writeFileSync(timelinePath, `${JSON.stringify(measured)}\n`, 'utf8');
    const { ctx } = makeContext(AudioChainParamsSchema.parse({ declaredShots: [] }), {
      video: fileAsset(toneVideo, 'video'),
      timeline: fileAsset(timelinePath, 'timeline'),
    });
    await expect(audioChainNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  }, 120_000);
});
