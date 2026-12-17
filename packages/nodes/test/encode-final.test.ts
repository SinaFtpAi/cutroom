import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, cacheKey, compile, resolvePreset, toFrame } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import { probeMedia } from '@cutwright/media';
// `@cutwright/nodes` carries no direct `@cutwright/schema` dependency, so
// this cross-package parse pin (finding 2) reaches the schema package
// by relative source path, test-only, rather than adding a dependency.
import { EditSchema, PresetSchema, loadYamlWithSchema } from '../../schema/src/index.js';
import type { ZodType } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AudioChainParamsSchema } from '../src/audio-chain.js';

import {
  ENCODE_FINAL_MEMORY_MB as INDEX_ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema as IndexEncodeFinalParamsSchema,
  assertEncodeFinalOutput as indexAssertEncodeFinalOutput,
  buildCaptionBurnArgs as indexBuildCaptionBurnArgs,
  createEncodeFinalNode as indexCreateEncodeFinalNode,
  encodeFinalNode as indexEncodeFinalNode,
  videoFrameHashes as indexVideoFrameHashes,
} from '../src/index.js';
import {
  ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema,
  assFontFamilies,
  assertEncodeFinalOutput,
  buildCaptionBurnArgs,
  createEncodeFinalNode,
  encodeFinalNode,
  encodeFinalParamFilePaths,
  fontFileFamilies,
  videoFrameHashes,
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
  const root = mkdtempSync(join(tmpdir(), 'cutwright-encode-final-ctx-'));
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
    assPath: '/media/captions.ass',
    params: EncodeFinalParamsSchema.parse({
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      captionsEngine: 'libass',
      fontsDir: '/media/fonts',
    }),
    frameCount: toFrame(VIDEO_FRAME_COUNT),
    frameRate: { num: VIDEO_FPS, den: 1 },
    hasAudio: true,
    ...overrides,
  };
}

/**
 * Renders one frame of a video as raw rgb24 bytes, so caption tests can
 * pixel-check the text band instead of comparing file bytes (a second
 * encode generation changes every byte even with a blank script).
 *
 * @param path - Video file to sample.
 * @param frameNumber - Zero-based frame to render.
 * @returns The pixel bytes (width * height * 3).
 */
function frameRgbBytes(path: string, frameNumber: number): Buffer {
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-vf',
      `select='eq(n,${String(frameNumber)})'`,
      '-fps_mode',
      'vfr',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { timeout: 120_000, maxBuffer: VIDEO_WIDTH * VIDEO_HEIGHT * 3 + 1024 },
  );
  expect(run.status, `frame read failed: ${String(run.stderr).slice(-1000)}`).toBe(0);
  return run.stdout;
}

/**
 * Counts near-white text pixels in the bottom caption band of one
 * frame: the white TEST dialogue sits centred near the bottom by its
 * margin, so a real burn leaves many white pixels there on the blue
 * synthetic picture and a blank script leaves none.
 *
 * @param frameBytes - Raw rgb24 frame bytes.
 * @returns Near-white pixel count in the caption band.
 */
function captionBandWhitePixels(frameBytes: Buffer): number {
  let whitePixels = 0;
  for (let y = 170; y < 235; y += 1) {
    for (let x = 60; x < 260; x += 1) {
      const offset = (y * VIDEO_WIDTH + x) * 3;
      const red = frameBytes[offset] ?? 0;
      const green = frameBytes[offset + 1] ?? 0;
      const blue = frameBytes[offset + 2] ?? 0;
      if (red > 200 && green > 200 && blue > 200) {
        whitePixels += 1;
      }
    }
  }
  return whitePixels;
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
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-encode-final-'));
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
    expect(params.fontsDir).toBeUndefined();
  });

  it('declares the video contract at its memory cap', () => {
    expect(encodeFinalNode.kind).toBe('encode-final');
    // The ASS script is a graph input (task P3.08 review, finding 7),
    // so its content hash enters the executor cache key; a dummy asset
    // is wired when the engine does not burn captions (the punch rule).
    expect(encodeFinalNode.inputs).toEqual({ video: 'video', captionsAss: 'captions' });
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

  it('refuses libass params without a fonts directory', () => {
    expect(() => EncodeFinalParamsSchema.parse({ captionsEngine: 'libass' })).toThrow();
    expect(() =>
      EncodeFinalParamsSchema.parse({ captionsEngine: 'libass', fontsDir: '/fonts' }),
    ).not.toThrow();
  });

  it('refuses a profile the node does not implement at parse time', () => {
    expect(() => EncodeFinalParamsSchema.parse({ profile: 'feed45' })).toThrow();
    expect(() => EncodeFinalParamsSchema.parse({ profile: 'reel' })).not.toThrow();
    expect(() => EncodeFinalParamsSchema.parse({ profile: 'story' })).not.toThrow();
    // The base YouTube preset (P14.01) ships format.export: youtube, so
    // the final encode must accept that profile instead of refusing a
    // preset the repo itself ships.
    expect(() => EncodeFinalParamsSchema.parse({ profile: 'youtube' })).not.toThrow();
  });

  it('keeps chunked encoding off unless the params turn it on', () => {
    // Production wiring (task P8.13 fix round): compiled plans carry
    // no chunked keys, so they keep today's whole delivery encode.
    // An opted-in plan must name the persistent chunk cache directory
    // the reused chunks live in, and its quality knobs stay in range.
    expect(EncodeFinalParamsSchema.parse({}).chunked).toBeUndefined();
    expect(() => EncodeFinalParamsSchema.parse({ chunked: true })).toThrow();
    expect(() =>
      EncodeFinalParamsSchema.parse({ chunked: true, chunkCacheDir: '/cache' }),
    ).not.toThrow();
    expect(() =>
      EncodeFinalParamsSchema.parse({ chunked: true, chunkCacheDir: '/cache', chunkCrf: 99 }),
    ).toThrow();
    expect(indexVideoFrameHashes).toBe(videoFrameHashes);
  });

  it('refuses a width without a height at parse time', () => {
    expect(() => EncodeFinalParamsSchema.parse({ width: VIDEO_WIDTH })).toThrow();
    expect(() => EncodeFinalParamsSchema.parse({ height: VIDEO_HEIGHT })).toThrow();
    expect(() =>
      EncodeFinalParamsSchema.parse({ width: VIDEO_WIDTH, height: VIDEO_HEIGHT }),
    ).not.toThrow();
  });

  // This pins only the pure cacheKey function: differing input
  // hashes (the ASS script hash in the executor's alphabetical port
  // order) yield differing keys. That the executor includes the
  // captionsAss hash for this node is pinned by the inputs contract
  // above (task P3.08 review, finding 6).
  it('pins the pure cacheKey: differing ASS content hashes give differing keys', () => {
    const baseParams = EncodeFinalParamsSchema.parse({
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      captionsEngine: 'libass',
      fontsDir: '/fonts',
    });
    const keyFor = (assSha256: string): string =>
      cacheKey({
        kind: 'encode-final',
        kindVersion: encodeFinalNode.version,
        params: baseParams,
        // Executor hashes (port, hash) pairs in alphabetical port order.
        inputs: [
          { portName: 'captionsAss', sha256: assSha256 },
          { portName: 'video', sha256: 'v'.repeat(64) },
        ],
        tools: {},
      });
    expect(keyFor('a'.repeat(64))).not.toBe(keyFor('b'.repeat(64)));
    expect(keyFor('a'.repeat(64))).toBe(keyFor('a'.repeat(64)));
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
    const error = thrownError(() => buildCaptionBurnArgs(burnOptions({ assPath: '' })));
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('rejects a zero frame count', () => {
    const error = thrownError(() => buildCaptionBurnArgs(burnOptions({ frameCount: toFrame(0) })));
    expect(error.finding.code).toBe('CR-E3101');
  });
});

describe('ASS font verification helpers (finding 9)', () => {
  it('reads required families from ASS styles and \\fn overrides', () => {
    expect(
      assFontFamilies(
        [
          '[V4+ Styles]',
          'Format: Fontname, Name, Fontsize',
          'Style: Vazirmatn,Default,28',
          'Style: DejaVu Sans,Alt,28',
          '[Events]',
          'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnVazirmatn Bold}hi',
        ].join('\n'),
      ),
    ).toEqual(['Vazirmatn', 'DejaVu Sans', 'Vazirmatn Bold']);
    expect(assFontFamilies('[Script Info]\nTitle: none\n')).toEqual([]);
  });

  it('reads TTF name-table families, falling back to the file name', () => {
    const dejavuBytes = readFileSync(join(fontsDir, 'DejaVuSans.ttf'));
    expect(fontFileFamilies(dejavuBytes, 'DejaVuSans.ttf')).toContain('DejaVu Sans');
    // Unparseable bytes: the shipped file name is the only evidence.
    expect(fontFileFamilies(new Uint8Array([0, 1, 2]), 'Vazirmatn-ExtraBold.ttf')).toEqual([
      'Vazirmatn',
    ]);
    expect(fontFileFamilies(new Uint8Array([]), 'font.ttf')).toEqual(['font']);
  });

  it('lists libass fontsDir font files for the cache key, nothing otherwise', () => {
    const dir = join(scratchDir, 'cache-fonts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Vazirmatn-Bold.ttf'), 'bold');
    writeFileSync(join(dir, 'Vazirmatn-Regular.ttf'), 'regular');
    writeFileSync(join(dir, 'OFL.txt'), 'license');
    expect(encodeFinalParamFilePaths({ captionsEngine: 'libass', fontsDir: dir })).toEqual([
      join(dir, 'Vazirmatn-Bold.ttf'),
      join(dir, 'Vazirmatn-Regular.ttf'),
    ]);
    // Changing a font file's content changes the executor cache key
    // through these paths (executor-level proof is in core tests).
    expect(encodeFinalParamFilePaths({ captionsEngine: 'none', fontsDir: dir })).toEqual([]);
    expect(encodeFinalParamFilePaths({ captionsEngine: 'libass' })).toEqual([]);
    expect(encodeFinalParamFilePaths({ captionsEngine: 'libass', fontsDir: '' })).toEqual([]);
    expect(encodeFinalParamFilePaths('not params')).toEqual([]);
    expect(encodeFinalParamFilePaths(null)).toEqual([]);
    expect(
      encodeFinalParamFilePaths({ captionsEngine: 'libass', fontsDir: join(dir, 'missing') }),
    ).toEqual([]);
  });
});

describe('assertEncodeFinalOutput', () => {
  it('accepts an exact delivery encode and rejects each mismatch', () => {
    expect(() => {
      assertEncodeFinalOutput(guardOptions());
    }).not.toThrow();
    expect(
      thrownError(() => {
        assertEncodeFinalOutput(guardOptions({ outputProbe: probeOf({ frames: 59 }) }));
      }).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() => {
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, videoCodecName: 'mpeg4' }) }),
        );
      }).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() => {
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, width: 640, height: 480 }) }),
        );
      }).finding.code,
    ).toBe('CR-E3101');
    expect(
      thrownError(() => {
        assertEncodeFinalOutput(
          guardOptions({ outputProbe: probeOf({ frames: 60, audioCodecName: 'mp3' }) }),
        );
      }).finding.code,
    ).toBe('CR-E3101');
  });
});

describe('encodeFinalNode.execute', () => {
  it('encodes the delivery profile with exact frames, size and AAC audio', async () => {
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({ width: VIDEO_WIDTH, height: VIDEO_HEIGHT }),
      {
        video: fileAsset(toneVideo, 'video'),
        // Dummy ASS asset: wired always, read only for libass burns.
        captionsAss: fileAsset(toneVideo, 'captions'),
      },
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
      {
        video: fileAsset(toneVideo, 'video'),
        captionsAss: fileAsset(toneVideo, 'captions'),
      },
    );
    const plainAssets = await encodeFinalNode.execute(withoutCaptions.ctx);
    const withCaptions = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        captionsEngine: 'libass',
        fontsDir,
      }),
      {
        video: fileAsset(toneVideo, 'video'),
        captionsAss: fileAsset(captionAss, 'captions'),
      },
    );
    const captionedAssets = await encodeFinalNode.execute(withCaptions.ctx);
    const plainBytes = readFileSync(plainAssets.video.path);
    const captionedBytes = readFileSync(captionedAssets.video.path);
    expect(captionedBytes.equals(plainBytes)).toBe(false);
    // Pixel proof (task P3.08 review, finding 9): the white TEST text
    // lands in the bottom caption band only in the captioned encode;
    // a blank ASS script would leave the band as blue as the plain one.
    expect(captionBandWhitePixels(frameRgbBytes(captionedAssets.video.path, 30))).toBeGreaterThan(
      100,
    );
    expect(captionBandWhitePixels(frameRgbBytes(plainAssets.video.path, 30))).toBeLessThan(5);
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
    const { ctx } = makeContext(EncodeFinalParamsSchema.parse({ width: 640, height: 480 }), {
      video: fileAsset(toneVideo, 'video'),
      captionsAss: fileAsset(toneVideo, 'captions'),
    });
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  });

  it('refuses a libass burn whose fonts directory holds no font files', async () => {
    // A fontsDir that names an empty (or missing) folder would make
    // libass silently substitute a system font, breaking the pinned
    // Vazirmatn look and Persian glyph coverage (constitution C3/C8):
    // execute must refuse CR-E3003 with the setup hint instead
    // (task P3.08 review round 2, finding 7).
    const emptyFontsDir = join(scratchDir, 'empty-fonts');
    mkdirSync(emptyFontsDir, { recursive: true });
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        captionsEngine: 'libass',
        fontsDir: emptyFontsDir,
      }),
      {
        video: fileAsset(toneVideo, 'video'),
        captionsAss: fileAsset(captionAss, 'captions'),
      },
    );
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  }, 120_000);

  it('refuses a libass burn when the ASS font family is not in fontsDir (finding 9)', async () => {
    // Regression: any `.ttf` used to pass. An ASS script requiring
    // Vazirmatn against the DejaVu system fonts must refuse
    // CR-E3003 instead of burning with the wrong typeface (C3/C8).
    const wrongAss = join(scratchDir, 'wrong-font.ass');
    writeFileSync(
      wrongAss,
      [
        '[Script Info]',
        'Title: wrong font test',
        'ScriptType: v4.00+',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Vazirmatn,28,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,TEST',
        '',
      ].join('\n'),
      'utf8',
    );
    const { ctx, tmpDir } = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        captionsEngine: 'libass',
        fontsDir,
      }),
      {
        video: fileAsset(toneVideo, 'video'),
        captionsAss: fileAsset(wrongAss, 'captions'),
      },
    );
    const thrown = await encodeFinalNode.execute(ctx).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E3003');
      expect(thrown.finding.data).toMatchObject({ reason: 'font-family-missing' });
    }
    expect(existsSync(join(tmpDir, 'encode-final.mp4'))).toBe(false);
  }, 120_000);

  it('refuses libass without a captionsAss input before encoding', async () => {
    const params = {
      profile: 'story' as const,
      captionsEngine: 'libass' as const,
      width: VIDEO_WIDTH,
      height: VIDEO_HEIGHT,
      fontsDir: '/fonts',
    };
    const { ctx } = makeContext(params, { video: fileAsset(toneVideo, 'video') });
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('encodes chunked through the render engine and reports rebuilt chunks', async () => {
    // Production wiring (task P8.13 fix round): chunked params route
    // the node through @cutwright/render renderChunked instead of the
    // media whole-file delivery encode, and the log line reports the
    // cache outcome a rerun can audit.
    const logs: string[] = [];
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        chunked: true,
        chunkCacheDir: join(scratchDir, 'chunk-cache-main'),
        chunkCrf: 12,
      }),
      {
        video: fileAsset(toneVideo, 'video'),
        captionsAss: fileAsset(toneVideo, 'captions'),
      },
    );
    ctx.log = {
      debug: (message: string): void => {
        logs.push(message);
      },
      info: (message: string): void => {
        logs.push(message);
      },
      warn: (message: string): void => {
        logs.push(message);
      },
      error: (message: string): void => {
        logs.push(message);
      },
    };
    const assets = await encodeFinalNode.execute(ctx);
    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(VIDEO_FRAME_COUNT);
    expect(probe.video?.codecName).toBe('h264');
    expect(probe.audio?.codecName).toBe('aac');
    expect(probe.width).toBe(VIDEO_WIDTH);
    expect(probe.height).toBe(VIDEO_HEIGHT);
    expect(logs.some((line) => line.includes('rebuilt 1 chunk(s)'))).toBe(true);
    expect(logs.some((line) => line.includes('reused 0 chunk(s)'))).toBe(true);
  }, 180_000);

  it('rebuilds only the chunk whose decoded frames changed on a fix rerun', async () => {
    // A three second source plans two chunks (60 + 30 frames). The
    // fixed variant changes decoded pixels only from frame 60 on
    // (a lossless drawbox re-encode keeps earlier decoded frames
    // byte-identical), so the warm cache must reuse chunk 0 and
    // rebuild only chunk 1: the caption-fix behaviour of F-97.
    const longTone = join(scratchDir, 'long-tone.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=3`,
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=3',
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
        longTone,
      ],
      'long tone video',
    );
    const fixedTone = join(scratchDir, 'long-tone-fixed.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        longTone,
        '-vf',
        "drawbox=x=10:y=10:w=60:h=40:color=white:t=fill:enable='gte(n,60)'",
        '-map',
        '0:v',
        '-map',
        '0:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '0',
        '-c:a',
        'copy',
        fixedTone,
      ],
      'fixed long tone video',
    );
    const cacheDir = join(scratchDir, 'chunk-cache-fix');
    const runChunked = async (inputPath: string): Promise<string[]> => {
      const logs: string[] = [];
      const { ctx } = makeContext(
        EncodeFinalParamsSchema.parse({
          width: VIDEO_WIDTH,
          height: VIDEO_HEIGHT,
          chunked: true,
          chunkCacheDir: cacheDir,
          chunkCrf: 12,
        }),
        {
          video: fileAsset(inputPath, 'video'),
          captionsAss: fileAsset(toneVideo, 'captions'),
        },
      );
      ctx.log = {
        debug: (message: string): void => {
          logs.push(message);
        },
        info: (message: string): void => {
          logs.push(message);
        },
        warn: (message: string): void => {
          logs.push(message);
        },
        error: (message: string): void => {
          logs.push(message);
        },
      };
      const assets = await encodeFinalNode.execute(ctx);
      const probe = await probeMedia(assets.video.path);
      expect(Number(probe.durationFrames)).toBe(90);
      return logs;
    };
    const firstLogs = await runChunked(longTone);
    expect(firstLogs.some((line) => line.includes('rebuilt 2 chunk(s)'))).toBe(true);
    expect(firstLogs.some((line) => line.includes('reused 0 chunk(s)'))).toBe(true);
    const secondLogs = await runChunked(fixedTone);
    expect(secondLogs.some((line) => line.includes('rebuilt 1 chunk(s)'))).toBe(true);
    expect(secondLogs.some((line) => line.includes('reused 1 chunk(s)'))).toBe(true);
  }, 300_000);

  it('refuses chunked encoding of a video with no audio to mux', async () => {
    // The splice encodes the mixed audio once and muxes it; a silent
    // input has nothing to mux, so chunked mode refuses (CR-E3003)
    // instead of silently falling back to a different encode shape.
    const silentVideo = join(scratchDir, 'silent.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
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
    const { ctx } = makeContext(
      EncodeFinalParamsSchema.parse({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        chunked: true,
        chunkCacheDir: join(scratchDir, 'chunk-cache-silent'),
      }),
      {
        video: fileAsset(silentVideo, 'video'),
        captionsAss: fileAsset(toneVideo, 'captions'),
      },
    );
    await expect(encodeFinalNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'chunked-needs-audio' } },
    });
  }, 180_000);

  it('hashes decoded frames so only the changed frames differ', async () => {
    // videoFrameHashes is the layer-hash seam of the chunked node:
    // a lossless drawbox variant from frame 30 must hash identically
    // before frame 30 and differently from frame 30 on.
    const variant = join(scratchDir, 'tone-variant.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        toneVideo,
        '-vf',
        "drawbox=x=10:y=10:w=60:h=40:color=white:t=fill:enable='gte(n,30)'",
        '-map',
        '0:v',
        '-map',
        '0:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '0',
        '-c:a',
        'copy',
        variant,
      ],
      'tone variant',
    );
    const options = { memoryMb: ENCODE_FINAL_MEMORY_MB };
    const original = await videoFrameHashes(toneVideo, VIDEO_FRAME_COUNT, options);
    const repeated = await videoFrameHashes(toneVideo, VIDEO_FRAME_COUNT, options);
    const changed = await videoFrameHashes(variant, VIDEO_FRAME_COUNT, options);
    expect(original).toHaveLength(VIDEO_FRAME_COUNT);
    for (const hash of original) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(repeated).toEqual(original);
    expect(changed.slice(0, 30)).toEqual(original.slice(0, 30));
    for (let frame = 30; frame < VIDEO_FRAME_COUNT; frame += 1) {
      expect(changed[frame]).not.toBe(original[frame]);
    }
  }, 180_000);
});

/**
 * Repository root, resolved from this test file, so the compiled-plan
 * parse test reads the committed story-min example and base preset.
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Loads and schema-validates one repository YAML file.
 *
 * @param relativePath - Path below the repository root.
 * @param schema - The boundary schema for the file.
 * @returns The validated data.
 */
function loadRepoYaml<T>(relativePath: string, schema: ZodType<T>): T {
  const result = loadYamlWithSchema(readFileSync(join(repoRoot, relativePath), 'utf8'), schema, {
    file: relativePath,
    env: {},
  });
  expect(result.findings).toEqual([]);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ${relativePath} to load`);
  }
  return result.data;
}

describe('compiled story-min params parse with the node schemas', () => {
  it('parses the compiled encode-final and audio-chain params unchanged', () => {
    const edit = loadRepoYaml('examples/story-min/edit.yaml', EditSchema);
    const resolved = resolvePreset([
      {
        name: 'base/story',
        data: loadRepoYaml('presets/base/story.yaml', PresetSchema),
      },
      {
        name: edit.preset,
        data: loadRepoYaml(`examples/story-min/presets/${edit.preset}.yaml`, PresetSchema),
      },
    ]);
    const plan = compile(edit, resolved, {
      editDir: join(repoRoot, 'examples/story-min'),
    });
    const encodeFinal = plan.nodes.find((node) => node.id === 'encode-final');
    const audioChain = plan.nodes.find((node) => node.id === 'audio-chain');
    expect(encodeFinal).toBeDefined();
    expect(audioChain).toBeDefined();
    if (encodeFinal === undefined || audioChain === undefined) {
      throw new Error('compiled story-min plan must carry audio-chain and encode-final');
    }
    expect(() => EncodeFinalParamsSchema.parse(encodeFinal.params)).not.toThrow();
    expect(() => AudioChainParamsSchema.parse(audioChain.params)).not.toThrow();
    // The compiler emits the declared-shot blueprint, not a tiling:
    // the node recomputes spans from the measured timeline at run
    // time (task P3.08 fix round, finding 3).
    expect(AudioChainParamsSchema.parse(audioChain.params).declaredShots).toEqual([
      { segmentId: 'L01', startFrame: 0 },
      { segmentId: 'L01', startFrame: 54 },
      { segmentId: 'L02', startFrame: 132 },
    ]);
  });

  it('parses libass encode-final params when run wiring passes fontsDir', () => {
    const edit = loadRepoYaml('examples/story-min/edit.yaml', EditSchema);
    const resolved = resolvePreset([
      {
        name: 'base/story',
        data: loadRepoYaml('presets/base/story.yaml', PresetSchema),
      },
      {
        name: edit.preset,
        data: loadRepoYaml(`examples/story-min/presets/${edit.preset}.yaml`, PresetSchema),
      },
    ]);
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const libassResolved = {
      ...resolved,
      value: { ...resolved.value, captions: { ...captionsPreset, engine: 'libass' as const } },
    };
    const plan = compile(edit, libassResolved, {
      editDir: join(repoRoot, 'examples/story-min'),
      fontsDir: '/opt/cutwright/assets/fonts',
    });
    const encodeFinal = plan.nodes.find((node) => node.id === 'encode-final');
    if (encodeFinal === undefined) {
      throw new Error('compiled story-min plan must carry encode-final');
    }
    const parsed = EncodeFinalParamsSchema.parse(encodeFinal.params);
    expect(parsed.captionsEngine).toBe('libass');
    expect(parsed.fontsDir).toBe('/opt/cutwright/assets/fonts');
  });
});
