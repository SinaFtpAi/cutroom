import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { parseLoudnormMeasurement, probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  MIX_MEMORY_MB as INDEX_MIX_MEMORY_MB,
  MixParamsSchema as IndexMixParamsSchema,
  assertMixOutput as indexAssertMixOutput,
  buildMixArgs as indexBuildMixArgs,
  createMixNode as indexCreateMixNode,
  mixNode as indexMixNode,
} from '../src/index.js';
import {
  MIX_MEMORY_MB,
  MixParamsSchema,
  assertMixOutput,
  buildMixArgs,
  createMixNode,
  mixNode,
} from '../src/mix.js';
import type { MixParams } from '../src/mix.js';

/**
 * Tests for the `mix` node kind (task P6.04): the voice soundtrack
 * (which already carries the placed sound effects from the `sfx` node)
 * plus the music bed, levelled so the bed's integrated loudness sits
 * `underVoiceLu` below the voice's (the kit `mix.py` rule), with the
 * preset highpass and EQ bands on the bed, frame dips with ramps for
 * lines that must land in near silence, and optional head and tail
 * fades. Builder tests pin the ffmpeg graph; execute tests run the
 * real node on synthetic tones and read the bed gain back from the
 * node log against independent loudness measurements, so the
 * under-voice placement is proven, not assumed.
 */

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Voice video: 320x240 at 30 fps for 4 seconds (120 frames), 1 kHz tone. */
let voiceVideo = '';
/** Voice video whose tone stops at 2 seconds, for the dip proof. */
let halfVoiceVideo = '';
/** Bed audio: a 200 Hz stereo tone for 4 seconds at 48 kHz. */
let bedAudio = '';
/** Video with no audio stream at all, for the refusal proof. */
let noAudioVideo = '';
/** Video with a 5.1 soundtrack, refused before any measure pass. */
let surroundVideo = '';
/** Tone video at 24 fps, refused against the 30 fps timeline rate. */
let mismatchVideo = '';
/** Video whose soundtrack is digital silence, refused at measure. */
let silentVoiceVideo = '';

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
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mix-'));
  voiceVideo = join(scratchDir, 'voice.mp4');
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
      'sine=frequency=1000:sample_rate=48000:d=4',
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
      voiceVideo,
    ],
    'voice video',
  );
  halfVoiceVideo = join(scratchDir, 'half-voice.mp4');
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
      'sine=frequency=1000:sample_rate=48000:d=2',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono:d=2',
      '-filter_complex',
      '[1:a][2:a]concat=n=2:v=0:a=1,apad=whole_dur=4[out]',
      '-map',
      '0:v',
      '-map',
      '[out]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-ac',
      '2',
      '-shortest',
      halfVoiceVideo,
    ],
    'half voice video',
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
  surroundVideo = join(scratchDir, 'surround.mp4');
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
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=5.1:d=1',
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
      surroundVideo,
    ],
    'surround video',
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
      'sine=frequency=1000:sample_rate=48000:d=2',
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
  silentVoiceVideo = join(scratchDir, 'silent-voice.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=2',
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
      silentVoiceVideo,
    ],
    'silent voice video',
  );
  bedAudio = join(scratchDir, 'bed.wav');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=200:sample_rate=48000:d=4',
      '-c:a',
      'pcm_s16le',
      '-ac',
      '2',
      bedAudio,
    ],
    'bed audio',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/** Per-test temp folders for node runs. */
let tempDirectory = '';

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-asset-key`,
    type,
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'sfx', kind: 'sfx', kindVersion: '1', inputs: [] },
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
 * Builds a node context capturing log lines as `level: message` text.
 *
 * @param params - Validated mix params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its sinks fill.
 */
function fakeContext(
  params: MixParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<MixParams>; logs: string[]; findings: Finding[]; tmpDir: string } {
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
  const root = mkdtempSync(join(tmpdir(), 'cutwright-mix-case-'));
  tempDirectory = root;
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  const context: NodeContext<MixParams> = {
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
 * Measures integrated loudness of a file with one loudnorm pass, for
 * the bed-gain expectation. The target values do not change the
 * measured integrated loudness; the parse refuses silent input.
 *
 * @param path - Media file to measure.
 * @returns The measured integrated loudness in LUFS.
 */
function measureIntegratedLufs(path: string): number {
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
  return parseLoudnormMeasurement(run.stderr.split('\n')).measuredIntegratedLufs;
}

/**
 * Decodes a file's audio to mono float samples at 48 kHz for the
 * dip and fade proofs.
 *
 * @param path - Media file to decode.
 * @returns The decoded samples.
 */
function decodeMonoSamples(path: string): Float32Array {
  const rawPath = join(tempDirectory, 'decoded.raw');
  const run = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      path,
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      rawPath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `decode failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const bytes = readFileSync(rawPath);
  const samples = new Float32Array(bytes.length / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getFloat32(index * 4, true);
  }
  return samples;
}

/**
 * Root-mean-square level of one sample window, in decibels.
 *
 * @param samples - Decoded mono samples.
 * @param startSeconds - Window start in seconds.
 * @param endSeconds - Window end in seconds.
 * @returns The window level in dB, or -Infinity for a silent window.
 */
function windowRmsDb(samples: Float32Array, startSeconds: number, endSeconds: number): number {
  const startSample = Math.floor(startSeconds * 48000);
  const endSample = Math.min(samples.length, Math.floor(endSeconds * 48000));
  let sumSquares = 0;
  for (let index = startSample; index < endSample; index += 1) {
    const sample = samples[index] ?? 0;
    sumSquares += sample * sample;
  }
  const count = Math.max(1, endSample - startSample);
  return 10 * Math.log10(sumSquares / count);
}

describe('MixParamsSchema', () => {
  it('defaults to the preset bed placement of reel 15', () => {
    const params = MixParamsSchema.parse({});
    expect(params.underVoiceLu).toBe(13);
    expect(params.highpassHz).toBe(40);
    expect(params.eqBands).toEqual([]);
    expect(params.dips).toEqual([]);
    expect(params.dipRampSeconds).toBe(0.25);
    expect(params.fadeInSeconds).toBeUndefined();
    expect(params.fadeOutSeconds).toBeUndefined();
  });

  it('accepts the reel 15 bed block with EQ bands and a dip', () => {
    const params = MixParamsSchema.parse({
      underVoiceLu: 13,
      highpassHz: 40,
      eqBands: [
        { frequencyHz: 300, gainDb: -3 },
        { frequencyHz: 3000, gainDb: -2 },
      ],
      dips: [{ startFrame: 75, endFrame: 105, gainDb: -20 }],
    });
    expect(params.eqBands).toHaveLength(2);
    expect(params.dips[0]?.gainDb).toBe(-20);
  });

  it('rejects a dip that ends before it starts or boosts instead of dipping', () => {
    expect(() =>
      MixParamsSchema.parse({ dips: [{ startFrame: 105, endFrame: 75, gainDb: -20 }] }),
    ).toThrow();
    expect(() =>
      MixParamsSchema.parse({ dips: [{ startFrame: 75, endFrame: 105, gainDb: 3 }] }),
    ).toThrow();
  });

  it('rejects invalid EQ bands, negative placement and unknown keys', () => {
    expect(() => MixParamsSchema.parse({ eqBands: [{ frequencyHz: 0, gainDb: -3 }] })).toThrow();
    expect(() => MixParamsSchema.parse({ underVoiceLu: -1 })).toThrow();
    expect(() => MixParamsSchema.parse({ bedPath: '/tmp/bed.wav' })).toThrow();
  });
});

describe('buildMixArgs', () => {
  const baseOptions = {
    videoPath: '/media/voice.mp4',
    bedPath: '/media/bed.wav',
    outputPath: '/media/mix.mov',
    params: MixParamsSchema.parse({
      eqBands: [
        { frequencyHz: 300, gainDb: -3 },
        { frequencyHz: 3000, gainDb: -2 },
      ],
      dips: [{ startFrame: 75, endFrame: 105, gainDb: -20 }],
      fadeInSeconds: 0.05,
      fadeOutSeconds: 0.1,
    }),
    bedGainDb: -12.5,
    sampleRate: 48000,
    channels: 2,
    frameCount: FIXTURE_FRAME_COUNT,
    frameRate: { num: FIXTURE_FPS, den: 1 },
    hasVideo: true,
  };

  it('builds the bed EQ, gain, dip envelope, exact mix and float output', () => {
    const graph = buildMixArgs(baseOptions).join(' ');
    expect(graph).toContain('highpass=f=40');
    expect(graph).toContain('equalizer=f=300:t=q:w=1:g=-3');
    expect(graph).toContain('equalizer=f=3000:t=q:w=1:g=-2');
    expect(graph).toContain('volume=-12.5dB');
    // The dip window is 2.5 s to 3.5 s at 30 fps; the envelope filter
    // is a frame-evaluated volume expression over that window.
    expect(graph).toContain('eval=frame');
    expect(graph).toContain('between(t,2.5,3.5)');
    expect(graph).toContain('amix=inputs=2:duration=first:normalize=0');
    expect(graph).toContain('afade=t=in');
    expect(graph).toContain('afade=t=out');
    expect(graph).toContain('-c:v copy');
    expect(graph).toContain('-c:a pcm_f32le');
    expect(graph).toContain('-frames:v 120');
  });

  it('omits EQ, dip and fade stages when none are set', () => {
    const graph = buildMixArgs({
      ...baseOptions,
      params: MixParamsSchema.parse({}),
    }).join(' ');
    expect(graph).not.toContain('equalizer=');
    expect(graph).not.toContain('eval=frame');
    expect(graph).not.toContain('afade=');
  });

  it('refuses fades that do not fit the timeline', async () => {
    const error = await thrownError(() =>
      buildMixArgs({
        ...baseOptions,
        params: MixParamsSchema.parse({ fadeInSeconds: 3, fadeOutSeconds: 2 }),
      }),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('refuses a dip ending past the timeline and allows a dip ending exactly at it', async () => {
    const pastEnd = await thrownError(() =>
      buildMixArgs({
        ...baseOptions,
        params: MixParamsSchema.parse({
          dips: [{ startFrame: 75, endFrame: FIXTURE_FRAME_COUNT + 1, gainDb: -20 }],
        }),
      }),
    );
    expect(pastEnd.finding.code).toBe('CR-E3003');
    expect(pastEnd.finding.data).toMatchObject({
      reason: 'dip-out-of-range',
      startFrame: 75,
      endFrame: FIXTURE_FRAME_COUNT + 1,
      frameCount: FIXTURE_FRAME_COUNT,
    });
    expect(pastEnd.finding.message).toContain('75');
    expect(pastEnd.finding.message).toContain(String(FIXTURE_FRAME_COUNT + 1));
    expect(pastEnd.finding.message).toContain(String(FIXTURE_FRAME_COUNT));

    // A dip wholly past the end must refuse too, not silently do nothing.
    const whollyPastEnd = await thrownError(() =>
      buildMixArgs({
        ...baseOptions,
        params: MixParamsSchema.parse({
          dips: [{ startFrame: 150, endFrame: 180, gainDb: -20 }],
        }),
      }),
    );
    expect(whollyPastEnd.finding.code).toBe('CR-E3003');
    expect(whollyPastEnd.finding.data).toMatchObject({
      reason: 'dip-out-of-range',
      startFrame: 150,
      endFrame: 180,
      frameCount: FIXTURE_FRAME_COUNT,
    });

    // endFrame == frameCount stays allowed (end-exclusive): the dip
    // window runs 2.5 s to the 4 s timeline end at 30 fps.
    const graph = buildMixArgs({
      ...baseOptions,
      params: MixParamsSchema.parse({
        dips: [{ startFrame: 75, endFrame: FIXTURE_FRAME_COUNT, gainDb: -20 }],
      }),
    }).join(' ');
    expect(graph).toContain('between(t,2.5,4)');
  });

  it('refuses a zero frame count and a non mono/stereo soundtrack', async () => {
    const zeroFrames = await thrownError(() => buildMixArgs({ ...baseOptions, frameCount: 0 }));
    expect(zeroFrames.finding.code).toBe('CR-E3101');
    const badChannels = await thrownError(() => buildMixArgs({ ...baseOptions, channels: 3 }));
    expect(badChannels.finding.code).toBe('CR-E3003');
  });

  it('refuses an out-of-band bed gain and a bad sample rate', async () => {
    const badGain = await thrownError(() => buildMixArgs({ ...baseOptions, bedGainDb: 999 }));
    expect(badGain.finding.code).toBe('CR-E3003');
    const badRate = await thrownError(() => buildMixArgs({ ...baseOptions, sampleRate: 0 }));
    expect(badRate.finding.code).toBe('CR-E3003');
  });

  it('lays out a mono mix and an audio-only output', () => {
    const monoGraph = buildMixArgs({ ...baseOptions, channels: 1 }).join(' ');
    expect(monoGraph).toContain('channel_layouts=mono');
    expect(monoGraph).toContain('amix=inputs=2');
    const audioOnly = buildMixArgs({ ...baseOptions, hasVideo: false }).join(' ');
    expect(audioOnly).not.toContain('-c:v copy');
    expect(audioOnly).not.toContain('-frames:v');
  });

  it('carries EQ width options and a fade-out-only bus', () => {
    const graph = buildMixArgs({
      ...baseOptions,
      params: MixParamsSchema.parse({
        eqBands: [{ frequencyHz: 300, gainDb: -3, widthType: 'o', width: 2 }],
        fadeOutSeconds: 0.2,
      }),
    }).join(' ');
    expect(graph).toContain('equalizer=f=300:t=o:w=2:g=-3');
    expect(graph).toContain('afade=t=out');
    expect(graph).not.toContain('afade=t=in');
  });
});

describe('mix node kind', () => {
  it('declares the video-plus-bed contract at its memory cap', () => {
    expect(mixNode.kind).toBe('mix');
    expect(mixNode.version).toBe('1');
    expect(mixNode.inputs).toEqual({ video: 'video', bed: 'audio' });
    expect(mixNode.outputs).toEqual({ video: 'video' });
    expect(mixNode.deterministic).toBe(true);
    expect(MIX_MEMORY_MB).toBe(1024);
  });

  it('re-exports the same values from the package index', () => {
    expect(indexMixNode).toBe(mixNode);
    expect(indexCreateMixNode).toBe(createMixNode);
    expect(IndexMixParamsSchema).toBe(MixParamsSchema);
    expect(indexBuildMixArgs).toBe(buildMixArgs);
    expect(indexAssertMixOutput).toBe(assertMixOutput);
    expect(INDEX_MIX_MEMORY_MB).toBe(MIX_MEMORY_MB);
  });

  it('refuses to run without the video or bed input', async () => {
    const params = MixParamsSchema.parse({});
    const missingVideo = fakeContext(params, { bed: fileAsset(bedAudio, 'audio') });
    const videoError = await thrownError(mixNode.execute(missingVideo.context));
    expect(videoError.finding.code).toBe('CR-E2001');
    expect(videoError.finding.message).toContain('video');

    const missingBed = fakeContext(params, { video: fileAsset(voiceVideo, 'video') });
    const bedError = await thrownError(mixNode.execute(missingBed.context));
    expect(bedError.finding.code).toBe('CR-E2001');
    expect(bedError.finding.message).toContain('bed');
  });

  it('levels the bed underVoiceLu below the voice and stamps its asset', async () => {
    const params = MixParamsSchema.parse({ underVoiceLu: 13 });
    const { context, logs, findings } = fakeContext(params, {
      video: fileAsset(voiceVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });

    const assets = await mixNode.execute(context);

    expect(assets.video.type).toBe('video');
    expect(assets.video.producedBy).toEqual({
      node: 'mix',
      kind: 'mix',
      kindVersion: '1',
      inputs: ['video-asset-key', 'audio-asset-key'],
    });
    expect(findings.every((item) => item.severity !== 'error')).toBe(true);
    // The expected bed gain follows the kit rule from independently
    // measured loudness values: voice integrated minus 13 LU, minus
    // the (un-EQ'd here, 200 Hz through a 40 Hz highpass) bed level.
    const expectedGain = measureIntegratedLufs(voiceVideo) - 13 - measureIntegratedLufs(bedAudio);
    const gainMatch = /bed gain ([+-][\d.]+) dB/.exec(logs.join('\n'));
    expect(gainMatch).not.toBeNull();
    expect(Math.abs(Number(gainMatch?.[1]) - expectedGain)).toBeLessThanOrEqual(0.5);
    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
    expect(probe.audio?.sampleRate).toBe(48000);
    expect(probe.audio?.channels).toBe(2);
  });

  it('dips the bed by the dip gain inside its frame window only', async () => {
    // The voice tone is silent after 2 s, so the 2.85-3.15 s window
    // (inside the dip plateau, clear of its 0.25 s ramps) carries
    // only the dipped bed; the dip must lower that window by about
    // 20 dB against a no-dip run.
    const dipParams = MixParamsSchema.parse({
      dips: [{ startFrame: 75, endFrame: 105, gainDb: -20 }],
    });
    const dipRun = fakeContext(dipParams, {
      video: fileAsset(halfVoiceVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const dipAssets = await mixNode.execute(dipRun.context);
    const dipDb = windowRmsDb(decodeMonoSamples(dipAssets.video.path), 2.85, 3.15);

    const plainRun = fakeContext(MixParamsSchema.parse({}), {
      video: fileAsset(halfVoiceVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const plainAssets = await mixNode.execute(plainRun.context);
    const plainDb = windowRmsDb(decodeMonoSamples(plainAssets.video.path), 2.85, 3.15);

    expect(Math.abs(plainDb - dipDb - 20)).toBeLessThanOrEqual(2);
  });

  it('fades the mixed head in over the fade-in seconds', async () => {
    const params = MixParamsSchema.parse({ fadeInSeconds: 0.5 });
    const { context } = fakeContext(params, {
      video: fileAsset(voiceVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const assets = await mixNode.execute(context);
    const samples = decodeMonoSamples(assets.video.path);
    // The first 100 ms sit inside the 0.5 s ramp, far below the
    // steady window after the ramp completes.
    const headDb = windowRmsDb(samples, 0, 0.1);
    const steadyDb = windowRmsDb(samples, 1, 1.5);
    expect(headDb).toBeLessThan(steadyDb - 6);
  });

  it('refuses a silent bed and leaves no output behind', async () => {
    const silentBed = join(tempDirectory, 'silent-bed.wav');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo:d=4',
        '-c:a',
        'pcm_s16le',
        silentBed,
      ],
      'silent bed',
    );
    const { context, tmpDir } = fakeContext(MixParamsSchema.parse({}), {
      video: fileAsset(voiceVideo, 'video'),
      bed: fileAsset(silentBed, 'audio'),
    });
    const error = await thrownError(mixNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(existsSync(join(tmpDir, 'mix.mov'))).toBe(false);
  });

  it('refuses a video with no audio stream and a bed with no audio', async () => {
    const params = MixParamsSchema.parse({});
    const noAudioRun = fakeContext(params, {
      video: fileAsset(noAudioVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const noAudioError = await thrownError(mixNode.execute(noAudioRun.context));
    expect(noAudioError.finding.code).toBe('CR-E3002');

    const bedlessRun = fakeContext(params, {
      video: fileAsset(voiceVideo, 'video'),
      bed: fileAsset(noAudioVideo, 'audio'),
    });
    const bedError = await thrownError(mixNode.execute(bedlessRun.context));
    expect(bedError.finding.code).toBe('CR-E3002');
    expect(bedError.finding.message).toContain('Bed file');
  });

  it('refuses a frame-rate mismatch and a surround soundtrack', async () => {
    const params = MixParamsSchema.parse({});
    const mismatchRun = fakeContext(params, {
      video: fileAsset(mismatchVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const mismatchError = await thrownError(mixNode.execute(mismatchRun.context));
    expect(mismatchError.finding.code).toBe('CR-E3002');
    expect(mismatchError.finding.message).toContain('frame rate');

    const surroundRun = fakeContext(params, {
      video: fileAsset(surroundVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const surroundError = await thrownError(mixNode.execute(surroundRun.context));
    expect(surroundError.finding.code).toBe('CR-E3003');
    expect(surroundError.finding.message).toContain('channels');
  });

  it('refuses a silent voice soundtrack at the measure pass', async () => {
    const { context } = fakeContext(MixParamsSchema.parse({}), {
      video: fileAsset(silentVoiceVideo, 'video'),
      bed: fileAsset(bedAudio, 'audio'),
    });
    const error = await thrownError(mixNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('guards the finished output frame count and audio codec', async () => {
    const probe = await probeMedia(voiceVideo);
    const wrongFrames = {
      ...probe,
      durationFrames: 30 as never,
      video:
        probe.video === null
          ? null
          : { ...probe.video, durationFrames: 30 as never, reportedFrameCount: 30 },
    };
    const error = await thrownError(() => {
      assertMixOutput({
        outputPath: '/media/mix.mov',
        sourcePath: voiceVideo,
        expectedFrameCount: FIXTURE_FRAME_COUNT,
        outputProbe: wrongFrames,
      });
    });
    expect(error.finding.code).toBe('CR-E3101');

    const wrongCodec = {
      ...probe,
      audio: probe.audio === null ? null : { ...probe.audio, codecName: 'aac' },
    };
    const codecError = await thrownError(() => {
      assertMixOutput({
        outputPath: '/media/mix.mov',
        sourcePath: voiceVideo,
        expectedFrameCount: FIXTURE_FRAME_COUNT,
        outputProbe: wrongCodec,
      });
    });
    expect(codecError.finding.code).toBe('CR-E3101');
    expect(codecError.finding.message).toContain('PCM');
  });
});
