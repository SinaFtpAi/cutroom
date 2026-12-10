import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError, toFrame } from '@cutroom/core';
import type { MediaProbe } from '@cutroom/media';
import { probeMedia } from '@cutroom/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ENCODE_FINAL_MEMORY_MB as INDEX_ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema as IndexEncodeFinalParamsSchema,
  assertEncodeFinalOutput as indexAssertEncodeFinalOutput,
  buildCaptionBurnArgs as indexBuildCaptionBurnArgs,
  createEncodeFinalNode as indexCreateEncodeFinalNode,
  encodeFinalNode as indexEncodeFinalNode,
} from '../src/index.js';
import {
  ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema,
  assertEncodeFinalOutput,
  buildCaptionBurnArgs,
  createEncodeFinalNode,
  encodeFinalNode,
} from '../src/encode-final.js';
import type {
  AssertEncodeFinalOutputOptions,
  BuildCaptionBurnArgsOptions,
  EncodeFinalParams,
} from '../src/encode-final.js';

/**
 * Tests for the `encode-final` node kind (task P3.08): the story delivery
 * encode (the media package's `delivery` preset), with an optional libass
 * caption burn-in step before it when the preset captions engine is
 * `libass`. Builder tests pin the burn-in arguments; execute tests run on
 * synthetic clips and probe the finished file for exact frames, H.264
 * video, AAC audio and the story size.
 */

/** Synthetic clip: 320x240 at 30 fps for 2 seconds (60 frames). */
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const VIDEO_FPS = 30;
const VIDEO_FRAME_COUNT = 60;

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Blue video with a tone, 60 frames. */
let toneVideo = '';
/** One-event ASS caption script in the system sans font. */
let captionAss = '';
/** Directory holding a system font the ASS script can resolve. */
let fontsDir = '';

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
 * Runs a closure expected to throw a `CutroomError` and returns it.
 *
 * @param run - Call expected to throw.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutroomError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Builds a fake probe of a finished encode-final output for guard tests.
 *
 * @param options - Frame count, size and codec overrides.
 * @returns The probe result.
 */
function probeOf(options: {
  frames: number;
  width?: number;
  height?: number;
  videoCodecName?: string | null;
  audioCodecName?: string | null;
}): MediaProbe {
  const width = options.width ?? VIDEO_WIDTH;
  const height = options.height ?? VIDEO_HEIGHT;
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: options.videoCodecName ?? 'h264',
    pixelFormat: 'yuv420p',
    width,
    height,
    rotation: 0,
    frameRate: { num: VIDEO_FPS, den: 1 },
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  const audioCodecName = options.audioCodecName === undefined ? 'aac' : options.audioCodecName;
  const audio: MediaProbe['audio'] =
    audioCodecName === null
      ? null
      : {
          index: 1,
          codecName: audioCodecName,
          sampleRate: 48000,
          channels: 2,
          channelLayout: 'stereo',
          durationSeconds: options.frames / VIDEO_FPS,
        };
  return {
    path: '/media/final.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    frameRate: { num: VIDEO_FPS, den: 1 },
    rotation: 0,
    width,
    height,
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
 * @param params - Already-parsed encode-final params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its recording findings and folders.
 */
function makeContext(
  params: EncodeFinalParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<EncodeFinalParams>; findings: Finding[]; tmpDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutroom-encode-final-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<EncodeFinalParams> = {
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
 * The burn-builder options of the representative libass case.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete burn options for the synthetic tone video.
 */
function burnOptions(
  overrides: Partial<BuildCaptionBurnArgsOptions> = {},
): BuildCaptionBurnArgsOptions {
  return {
    inputPath: '/media/tone.mp4',
    outputPath: '/media/captioned.mp4',
    params: EncodeFinalParamsSchema.parse({
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      captionsEngine: 'libass',
      assPath: '/media/captions.ass',
      fontsDir: '/media/fonts',
    }),
    frameCount: toFrame(VIDEO_FRAME_COUNT),
    frameRate: { num: VIDEO_FPS, den: 1 },
    hasAudio: true,
    ...overrides,
  };
}

/**
 * The guard options of the representative finished encode.
 *
 * @param overrides - Guard fields to replace.
 * @returns Complete guard options expecting the synthetic size.
 */
function guardOptions(
  overrides: Partial<AssertEncodeFinalOutputOptions> = {},
): AssertEncodeFinalOutputOptions {
  return {
    outputPath: '/media/final.mp4',
    sourcePath: toneVideo,
    expectedFrameCount: VIDEO_FRAME_COUNT,
    expectedWidth: VIDEO_WIDTH,
    expectedHeight: VIDEO_HEIGHT,
    hasAudio: true,
    outputProbe: probeOf({ frames: VIDEO_FRAME_COUNT }),
    ...overrides,
  };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-encode-final-'));
  toneVideo = join(scratchDir, 'tone.mp4');
  captionAss = join(scratchDir, 'captions.ass');
  fontsDir = '/usr/share/fonts/truetype/dejavu';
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
  writeFileSync(
    captionAss,
    [
      '[Script Info]',
      'Title: encode-final test captions',
      'ScriptType: v4.00+',
      'PlayResX: 320',
      'PlayResY: 240',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,DejaVu Sans,28,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,TEST',
      '',
    ].join('\n'),
    'utf8',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('encode-final params and node contract', () => {
  it('defaults to the story profile with no caption burn-in', () => {
    const params = EncodeFinalParamsSchema.parse({});
    expect(params.profile).toBe('story');
    expect(params.captionsEngine).toBe('none');
    expect(params.width).toBeUndefined();
    expect(params.assPath).toBeUndefined();
  });

  it('declares the video contract at its memory cap', () => {
    expect(encodeFinalNode.kind).toBe('encode-final');
    expect(encodeFinalNode.inputs).toEqual({ video: 'video' });
    expect(encodeFinalNode.outputs).toEqual({ video: 'video' });
    expect(encodeFinalNode.deterministic).toBe(true);
    expect(encodeFinalNode.resources.memoryMb).toBe(ENCODE_FINAL_MEMORY_MB);
    expect(indexEncodeFinalNode).toBe(encodeFinalNode);
    expect(IndexEncodeFinalParamsSchema).toBe(EncodeFinalParamsSchema);
    expect(indexCreateEncodeFinalNode).toBe(createEncodeFinalNode);
    expect(indexBuildCaptionBurnArgs).toBe(buildCaptionBurnArgs);
    expect(indexAssertEncodeFinalOutput).toBe(assertEncodeFinalOutput);
    expect(INDEX_ENCODE_FINAL_MEMORY_MB).toBe(ENCODE_FINAL_MEMORY_MB);
  });

  it('refuses libass params without an ASS path or fonts directory', () => {
    expect(() =>
      EncodeFinalParamsSchema.parse({ captionsEngine: 'libass', fontsDir: '/fonts' }),
    ).toThrow();
    expect(() =>
      EncodeFinalParamsSchema.parse({ captionsEngine: 'libass', assPath: '/caps.ass' }),
    ).toThrow();
  });
});

describe('buildCaptionBurnArgs', () => {
  it('burns the ASS script with fontsdir at intermediate quality', () => {
    const args = buildCaptionBurnArgs(burnOptions());
    const joined = args.join(' ');
    expect(joined).toContain('subtitles=/media/captions.ass:fontsdir=/media/fonts');
    expect(args).toContain('libx264');
    expect(args).toContain('copy');
    expect(args.at(-1)).toBe('/media/captioned.mp4');
  });

  it('rejects an empty ASS path', () => {
    const error = thrownError(() =>
      buildCaptionBurnArgs(
        burnOptions({
          params: {
            ...burnOptions().params,
            assPath: '',
          },
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('rejects a zero frame count', () => {
    const error = thrownError(() => buildCaptionBurnArgs(burnOptions({ frameCount: toFrame(0) })));
    expect(error.finding.code).toBe('CR-E3101');
  });
});

describe('assertEncodeFinalOutput', () => {
  it('accepts an exact delivery encode and rejects each mismatch', () => {
    expect(() => assertEncodeFinalOutput(guardOptions())).not.toThrow();
    expect(
      thrownError(() =>
        assertEncodeFinalOutput(guardOptions({ outputProbe: probeOf({ frames: 59 }) })),
      ).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() =>
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, videoCodecName: 'mpeg4' }) }),
        ),
      ).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() =>
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, width: 640, height: 480 }) }),
        ),
      ).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() =>
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, audioCodecName: 'mp3' }) }),
        ),
      ).finding.code,
    ).toBe('CR-E3101');
  });
});

describe('encodeFinalNode.execute', () => {
  it('encodes the delivery profile with exact frames, size and AAC audio', async () => {
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({ width: VIDEO_WIDTH, height: VIDEO_HEIGHT }),
      { video: fileAsset(toneVideo, 'video') },
    );
    const assets = await encodeFinalNode.execute(ctx);
    expect(assets.video.producedBy.kind).toBe('encode-final');
    expect(existsSync(assets.video.path)).toBe(true);
    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(VIDEO_FRAME_COUNT);
    expect(probe.video?.codecName).toBe('h264');
    expect(probe.audio?.codecName).toBe('aac');
    expect(probe.width).toBe(VIDEO_WIDTH);
    expect(probe.height).toBe(VIDEO_HEIGHT);
  }, 120_000);

  it('burns libass captions before the delivery encode', async () => {
    const withoutCaptions = makeContext(
      EncodeFinalParamsSchema.parse({ width: VIDEO_WIDTH, height: VIDEO_HEIGHT }),
      { video: fileAsset(toneVideo, 'video') },
    );
    const plainAssets = await encodeFinalNode.execute(withoutCaptions.ctx);
    const withCaptions = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        captionsEngine: 'libass',
        assPath: captionAss,
        fontsDir,
      }),
      { video: fileAsset(toneVideo, 'video') },
    );
    const captionedAssets = await encodeFinalNode.execute(withCaptions.ctx);
    const plainBytes = readFileSync(plainAssets.video.path);
    const captionedBytes = readFileSync(captionedAssets.video.path);
    expect(captionedBytes.equals(plainBytes)).toBe(false);
    const probe = await probeMedia(captionedAssets.video.path);
    expect(Number(probe.durationFrames)).toBe(VIDEO_FRAME_COUNT);
    expect(probe.video?.codecName).toBe('h264');
  }, 180_000);

  it('refuses a missing video input', async () => {
    const { ctx } = makeContext(EncodeFinalParamsSchema.parse({}), {});
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('refuses a size that disagrees with the story profile params', async () => {
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({ width: 640, height: 480 }),
      { video: fileAsset(toneVideo, 'video') },
    );
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  });

  it('refuses libass without its ASS path before encoding', async () => {
    const params = {
      profile: 'story',
      captionsEngine: 'libass' as const,
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
    };
    const { ctx } = makeContext(params, { video: fileAsset(toneVideo, 'video') });
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  });
});
