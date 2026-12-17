import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ExportQaParamsSchema, createExportQaNode } from '../src/export-qa.js';
import {
  DEFAULT_EXPORT_PRESETS_FILE,
  EXPORT_MEMORY_MB,
  ExportParamsSchema,
  ExportPresetSchema,
  ExportReframeWindowsDocumentSchema,
  assertExportOutput,
  buildExportArgs,
  createExportNode,
  exportCropCommands,
  exportFileName,
  exportNode,
  exportParamFilePaths,
  loadExportPresets,
  resolveExportPreset,
} from '../src/export.js';
import type {
  AssertExportOutputOptions,
  BuildExportArgsOptions,
  ExportCropPlan,
  ExportParams,
  ExportPreset,
  ExportReframeWindowFrame,
} from '../src/export.js';
import {
  EXPORT_MEMORY_MB as INDEX_EXPORT_MEMORY_MB,
  EncodeParamsSchema,
  ExportParamsSchema as IndexExportParamsSchema,
  createExportNode as indexCreateExportNode,
  encodeNode,
  exportNode as indexExportNode,
} from '../src/index.js';

/**
 * Tests for the export presets and final encode (task P6.05): the six
 * delivery profiles in `presets/base/exports.yaml`, the ffmpeg builder
 * (two-pass H.264 High with BT.709 TV tags and AAC 48 kHz stereo), the
 * per-frame sendcmd crop from reframe windows for non-9:16 exports, the
 * `<slug>-<export>.mp4` render name, and every preset exporting the
 * synthetic fixture to a file that passes export QA.
 */

/** Synthetic source: 1080x1920 at 30 fps for 1 second (30 frames). */
const FIXTURE_WIDTH = 1080;
const FIXTURE_HEIGHT = 1920;
const FIXTURE_FPS = 30;
const FIXTURE_FRAME_COUNT = 30;

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** 1080x1920 moving pattern with a -14.7 LUFS tone, 30 frames. */
let fixtureVideo = '';
/** 320x240 two-frame clip, left half red and right half blue, with tone. */
let cropFixture = '';
/** 320x240 two-frame clip with no audio stream. */
let silentFixture = '';
/** Scratch folders created by one test, removed after it. */
const perTestDirs: string[] = [];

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
 * @param key - Stable asset key used in provenance.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type'], key = `${type}-key`): Asset {
  return {
    key,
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
 * Builds a fresh scratch folder removed after the test.
 *
 * @param label - Folder name prefix for debugging.
 * @returns The folder path.
 */
function scratchDirFor(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cutwright-export-${label}-`));
  perTestDirs.push(dir);
  return dir;
}

/** Silent log sink used by test node contexts. */
const silent = (): void => undefined;

/** Immediate lock handle used by test node contexts. */
function lock(): Promise<{ path: string; release: () => Promise<void> }> {
  return Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Params as the node boundary parses them.
 * @param inputs - Input assets by port name.
 * @returns The context plus its recording findings and folders.
 */
function makeContext(
  params: unknown,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<ExportParams>; tmpDir: string; outDir: string } {
  const root = scratchDirFor('ctx');
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const parsed = ExportParamsSchema.parse(params);
  const ctx: NodeContext<ExportParams> = {
    params: parsed,
    inputs,
    tmpDir,
    outDir,
    rate: { num: FIXTURE_FPS, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, tmpDir, outDir };
}

/**
 * Builds a reframe windows document matching the P4.09 contract for the
 * synthetic 1080x1920 fixture: the three non-9:16 presets each hold one
 * even-pixel window per frame, with the crop origin moving mid-run.
 *
 * @param sourceWidth - Source picture width in pixels.
 * @param sourceHeight - Source picture height in pixels.
 * @param frameCount - Exact frame count to cover.
 * @returns The version 1 windows document.
 */
function windowsDocument(
  sourceWidth: number,
  sourceHeight: number,
  frameCount: number,
): {
  version: 1;
  source: { width: number; height: number };
  presets: {
    id: string;
    width: number;
    height: number;
    cropWidth: number;
    cropHeight: number;
    frames: ExportReframeWindowFrame[];
  }[];
} {
  const definitions = [
    { id: 'feed45', width: 1080, height: 1350, cropWidth: 1080, cropHeight: 1350 },
    { id: 'square', width: 1080, height: 1080, cropWidth: 1080, cropHeight: 1080 },
    { id: 'wide', width: 1920, height: 1080, cropWidth: 1080, cropHeight: 608 },
  ];
  return {
    version: 1,
    source: { width: sourceWidth, height: sourceHeight },
    presets: definitions.map((definition) => ({
      ...definition,
      frames: Array.from({ length: frameCount }, (_, frame) => {
        const maxOffset = sourceHeight - definition.cropHeight;
        // Move the window every ten frames so sendcmd must shift the
        // crop origin while holding otherwise-identical frames still.
        const offset = Math.min(maxOffset, Math.floor(frame / 10) * 20);
        return {
          frame,
          x: 0,
          y: offset,
          width: definition.cropWidth,
          height: definition.cropHeight,
        };
      }),
    })),
  };
}

/**
 * Writes one reframe windows document to a scratch file and wraps it as
 * a json asset for the export node's optional windows input.
 *
 * @param dir - Scratch folder to write into.
 * @param sourceWidth - Source picture width in pixels.
 * @param sourceHeight - Source picture height in pixels.
 * @param frameCount - Exact frame count to cover.
 * @returns The json asset.
 */
function windowsAsset(
  dir: string,
  sourceWidth = FIXTURE_WIDTH,
  sourceHeight = FIXTURE_HEIGHT,
  frameCount = FIXTURE_FRAME_COUNT,
): Asset {
  const path = join(dir, 'reframe-windows.json');
  writeFileSync(
    path,
    `${JSON.stringify(windowsDocument(sourceWidth, sourceHeight, frameCount))}\n`,
  );
  return fileAsset(path, 'json', 'windows-key');
}

/**
 * Builds a fake probe of a finished export for guard tests.
 *
 * @param preset - Export preset the probe should match.
 * @param overrides - Probe fields to replace.
 * @returns The probe result.
 */
function probeFor(
  preset: ExportPreset,
  overrides: Partial<MediaProbe> & {
    frames?: number;
    width?: number;
    height?: number;
    pixelFormat?: string | null;
    videoCodecName?: string | null;
    audioCodecName?: string | null;
    sampleRate?: number | null;
    channels?: number | null;
    primaries?: string | null;
    transfer?: string | null;
    space?: string | null;
    range?: string | null;
    sampleAspectRatio?: { num: number; den: number } | null;
  } = {},
): MediaProbe {
  const frames = overrides.frames ?? FIXTURE_FRAME_COUNT;
  const width = overrides.width ?? preset.width;
  const height = overrides.height ?? preset.height;
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: overrides.videoCodecName === undefined ? 'h264' : overrides.videoCodecName,
    pixelFormat: overrides.pixelFormat === undefined ? 'yuv420p' : overrides.pixelFormat,
    width,
    height,
    rotation: 0,
    sampleAspectRatio:
      overrides.sampleAspectRatio === undefined ? { num: 1, den: 1 } : overrides.sampleAspectRatio,
    frameRate: { num: FIXTURE_FPS, den: 1 },
    durationSeconds: frames / FIXTURE_FPS,
    durationFrames: toFrame(frames),
    reportedFrameCount: frames,
    color: {
      primaries: overrides.primaries === undefined ? 'bt709' : overrides.primaries,
      transfer: overrides.transfer === undefined ? 'bt709' : overrides.transfer,
      space: overrides.space === undefined ? 'bt709' : overrides.space,
      range: overrides.range === undefined ? 'tv' : overrides.range,
    },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  const audioCodecName = overrides.audioCodecName === undefined ? 'aac' : overrides.audioCodecName;
  const audio: MediaProbe['audio'] =
    audioCodecName === null
      ? null
      : {
          index: 1,
          codecName: audioCodecName,
          sampleRate: overrides.sampleRate === undefined ? 48_000 : overrides.sampleRate,
          channels: overrides.channels === undefined ? 2 : overrides.channels,
          channelLayout: 'stereo',
          durationSeconds: frames / FIXTURE_FPS,
        };
  return {
    path: '/media/export.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: frames / FIXTURE_FPS,
    durationFrames: toFrame(frames),
    frameRate: { num: FIXTURE_FPS, den: 1 },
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
 * Reads a preset from the shipped base file for a test.
 *
 * @param name - Export preset name.
 * @returns The parsed preset.
 */
async function shippedPreset(name: string): Promise<ExportPreset> {
  const presets = await loadExportPresets();
  return resolveExportPreset(presets, name);
}

/**
 * Options for {@link buildExportArgs} of a representative reel pass.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete builder options.
 */
async function exportArgsOptions(
  overrides: Partial<BuildExportArgsOptions> = {},
): Promise<BuildExportArgsOptions> {
  const preset = await shippedPreset('reel');
  return {
    inputPath: '/media/in.mp4',
    outputPath: '/media/out.mp4',
    preset,
    pass: 2,
    passLogPath: '/media/passlog',
    frameCount: toFrame(FIXTURE_FRAME_COUNT),
    rate: { num: FIXTURE_FPS, den: 1 },
    inputWidth: FIXTURE_WIDTH,
    inputHeight: FIXTURE_HEIGHT,
    ...overrides,
  };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-export-'));
  fixtureVideo = join(scratchDir, 'fixture.mp4');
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
      `testsrc2=size=${String(FIXTURE_WIDTH)}x${String(FIXTURE_HEIGHT)}:rate=${String(FIXTURE_FPS)}:duration=1`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-vf',
      'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
      '-af',
      'volume=7.1dB',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-ar',
      '48000',
      fixtureVideo,
    ],
    'export fixture',
  );
  cropFixture = join(scratchDir, 'crop-fixture.mp4');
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
      'color=c=red:s=320x240:r=30:d=0.0667',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=0.0667',
      '-vf',
      'drawbox=x=160:y=0:w=160:h=240:color=blue:t=fill',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-shortest',
      cropFixture,
    ],
    'crop fixture',
  );
  silentFixture = join(scratchDir, 'silent-fixture.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=0.0667',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      silentFixture,
    ],
    'silent fixture',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('exports.yaml presets (P6.05)', () => {
  it('ships the six delivery profiles with size, fps, codec, loudness and safe zones', async () => {
    const file = await loadExportPresets();
    expect(file.version).toBe(1);
    expect(Object.keys(file.presets)).toEqual([
      'reel',
      'story',
      'feed45',
      'square',
      'shorts',
      'wide',
    ]);
    const expectedShapes: Record<string, { width: number; height: number }> = {
      reel: { width: 1080, height: 1920 },
      story: { width: 1080, height: 1920 },
      feed45: { width: 1080, height: 1350 },
      square: { width: 1080, height: 1080 },
      shorts: { width: 1080, height: 1920 },
      wide: { width: 1920, height: 1080 },
    };
    for (const [name, preset] of Object.entries(file.presets)) {
      expect(preset.width).toBe(expectedShapes[name]?.width);
      expect(preset.height).toBe(expectedShapes[name]?.height);
      expect(preset.fps).toBe(30);
      expect(preset.codec).toMatchObject({
        video: 'h264',
        encoder: 'libx264',
        profile: 'high',
        preset: 'slow',
        pixel_format: 'yuv420p',
        bitrate_kbps: 14_000,
        maxrate_kbps: 14_000,
        bufsize_kbps: 28_000,
        passes: 2,
        audio: 'aac',
        audio_bitrate_kbps: 320,
        audio_sample_rate_hz: 48_000,
        audio_channels: 2,
        audio_coder: 'fast',
        faststart: true,
        color_primaries: 'bt709',
        color_trc: 'bt709',
        colorspace: 'bt709',
        color_range: 'tv',
      });
      expect(preset.loudness).toEqual({
        lufs: -14,
        tolerance_lu: 1,
        true_peak_max_db: -1,
      });
      expect(preset.safe_zones.caption_zone).toEqual({
        x: 0,
        y: 0.84375,
        width: 1,
        height: 0.15625,
      });
      expect(preset.safe_zones.button_column).toEqual({
        x: 0.85,
        y: 0,
        width: 0.15,
        height: 1,
      });
      expect(preset.safe_zones.top_bar).toEqual({ x: 0, y: 0, width: 1, height: 0.125 });
    }
  });

  it('rejects a safe-zone rectangle outside the frame and a missing zone', () => {
    const base = ExportPresetSchema.parse({
      width: 1080,
      height: 1920,
      fps: 30,
      codec: {
        video: 'h264',
        encoder: 'libx264',
        profile: 'high',
        preset: 'slow',
        pixel_format: 'yuv420p',
        bitrate_kbps: 14_000,
        maxrate_kbps: 14_000,
        bufsize_kbps: 28_000,
        passes: 2,
        audio: 'aac',
        audio_bitrate_kbps: 320,
        audio_sample_rate_hz: 48_000,
        audio_channels: 2,
        audio_coder: 'fast',
        faststart: true,
        color_primaries: 'bt709',
        color_trc: 'bt709',
        colorspace: 'bt709',
        color_range: 'tv',
      },
      loudness: { lufs: -14, tolerance_lu: 1, true_peak_max_db: -1 },
      safe_zones: {
        caption_zone: { x: 0, y: 0.84375, width: 1, height: 0.15625 },
        button_column: { x: 0.85, y: 0, width: 0.15, height: 1 },
        top_bar: { x: 0, y: 0, width: 1, height: 0.125 },
      },
    });
    expect(base.width).toBe(1080);
    expect(() =>
      ExportPresetSchema.parse({
        ...base,
        safe_zones: {
          ...base.safe_zones,
          button_column: { x: 0.9, y: 0, width: 0.2, height: 1 },
        },
      }),
    ).toThrow();
    expect(() =>
      ExportPresetSchema.parse({
        ...base,
        safe_zones: {
          caption_zone: base.safe_zones.caption_zone,
          top_bar: base.safe_zones.top_bar,
        },
      }),
    ).toThrow();
  });

  it('refuses to load a broken presets file with its registered finding', async () => {
    const dir = scratchDirFor('bad-presets');
    const brokenPath = join(dir, 'exports.yaml');
    writeFileSync(
      brokenPath,
      ['version: 1', 'presets:', '  reel:', '    width: 1080'].join('\n'),
      'utf8',
    );
    const thrown = await loadExportPresets(brokenPath).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toMatch(/^CR-E11/);
    }
    const missing = await loadExportPresets(join(dir, 'missing.yaml')).catch(
      (error: unknown) => error,
    );
    expect(missing).toBeInstanceOf(CutwrightError);
    if (missing instanceof CutwrightError) {
      expect(missing.finding.code).toBe('CR-E3003');
    }
  });

  it('resolves an unknown preset name with a CR-E3003 hint naming the valid presets', async () => {
    const presets = await loadExportPresets();
    const thrown = thrownError(() => resolveExportPreset(presets, 'vertical'));
    expect(thrown.finding.code).toBe('CR-E3003');
    expect(thrown.finding.hint).toContain('feed45');
  });

  it('refuses inherited Object property names as preset names with CR-E3003', async () => {
    const presets = await loadExportPresets();
    for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
      const thrown = thrownError(() => resolveExportPreset(presets, name));
      expect(thrown.finding.code).toBe('CR-E3003');
      expect(thrown.finding.hint).toContain('feed45');
    }
  });

  it('refuses a path-separator preset name before using it in any path', async () => {
    const dir = scratchDirFor('path-separator-preset');
    const presetsPath = join(dir, 'exports.yaml');
    writeFileSync(
      presetsPath,
      readFileSync(DEFAULT_EXPORT_PRESETS_FILE, 'utf8').replace('  reel:', '  "../escape":'),
    );
    const loaded = await loadExportPresets(presetsPath).catch((error: unknown) => error);
    expect(loaded).toBeInstanceOf(CutwrightError);
    if (loaded instanceof CutwrightError) {
      expect(loaded.finding.code).toMatch(/^CR-E11/);
    }
    const { ctx, tmpDir } = makeContext(
      { format: '../escape', exports: ['../escape'], slug: 'demo', presetsFile: presetsPath },
      { video: fileAsset(fixtureVideo, 'video') },
    );
    const executeError = await exportNode.execute(ctx).catch((error: unknown) => error);
    expect(executeError).toBeInstanceOf(CutwrightError);
    if (executeError instanceof CutwrightError) {
      expect(executeError.finding.code).toMatch(/^CR-E11/);
    }
    expect(existsSync(join(tmpDir, 'escape'))).toBe(false);
    expect(existsSync(join(tmpDir, 'exports'))).toBe(false);
    expect(existsSync(join(dir, 'escape'))).toBe(false);
  });

  it('names files <slug>-<export>.mp4 and refuses path-like slugs and export names', () => {
    expect(exportFileName('twenty-times-faster', 'feed45')).toBe('twenty-times-faster-feed45.mp4');
    const slugError = thrownError(() => exportFileName('../escape', 'reel'));
    expect(slugError.finding.code).toBe('CR-E3003');
    const exportError = thrownError(() => exportFileName('demo', '../escape'));
    expect(exportError.finding.code).toBe('CR-E3003');
  });

  it('lists the presets file for the cache key, default or override', () => {
    const defaultPaths = exportParamFilePaths({ format: 'reel', exports: [] });
    expect(defaultPaths).toHaveLength(1);
    expect(defaultPaths[0]).toContain(join('presets', 'base', 'exports.yaml'));
    expect(exportParamFilePaths({ presetsFile: '/custom/exports.yaml' })).toEqual([
      '/custom/exports.yaml',
    ]);
    expect(exportParamFilePaths('not params')).toHaveLength(1);
  });

  it('re-exports the node surface from the package index', () => {
    expect(indexExportNode).toBe(exportNode);
    expect(indexCreateExportNode).toBe(createExportNode);
    expect(IndexExportParamsSchema).toBe(ExportParamsSchema);
    expect(INDEX_EXPORT_MEMORY_MB).toBe(EXPORT_MEMORY_MB);
  });
});

describe('buildExportArgs and exportCropCommands', () => {
  it('builds a two-pass H.264 High encode with BT.709 tags and AAC 48 kHz stereo', async () => {
    const pass1 = buildExportArgs(await exportArgsOptions({ pass: 1 }));
    const pass2 = buildExportArgs(await exportArgsOptions({ pass: 2 }));
    const filter =
      'setpts=PTS-STARTPTS,scale=1080:1920:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,setsar=1';
    expect(pass1).toContain(filter);
    expect(pass1).toEqual(
      expect.arrayContaining([
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-preset',
        'slow',
        '-r',
        '30/1',
        '-b:v',
        '14000k',
        '-maxrate',
        '14000k',
        '-bufsize',
        '28000k',
        '-pass',
        '1',
        '-passlogfile',
        '/media/passlog',
        '-frames:v',
        '30',
        '-t',
        '1.000000',
        '-an',
        '-f',
        'null',
        '-',
      ]),
    );
    expect(pass1).toContain('-map_metadata');
    expect(pass1).not.toContain('0:a:0');
    expect(pass1.at(-1)).toBe('-');
    expect(pass2).toEqual(
      expect.arrayContaining([
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-pass',
        '2',
        '-c:a',
        'aac',
        '-aac_coder',
        'fast',
        '-ar',
        '48000',
        '-b:a',
        '320k',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        '-frames:v',
        '30',
        '-t',
        '1.000000',
      ]),
    );
    expect(pass2).toContain('-color_primaries');
    expect(pass2.at(-1)).toBe('/media/out.mp4');
    expect(pass2).not.toContain('-f');
  });

  it('caps decode and encode threads at 2 for a 4K input', async () => {
    const args = buildExportArgs(
      await exportArgsOptions({ pass: 2, inputWidth: 3840, inputHeight: 2160 }),
    );
    const positions = args
      .map((arg, index) => (arg === '-threads' ? index : -1))
      .filter((index) => index >= 0);
    expect(positions).toHaveLength(2);
    for (const position of positions) {
      expect(args[position + 1]).toBe('2');
    }
  });

  it('crops per-frame from reframe windows before scaling to the preset size', async () => {
    const frames: ExportReframeWindowFrame[] = [
      { frame: 0, x: 0, y: 10, width: 1080, height: 1350 },
      { frame: 1, x: 0, y: 30, width: 1080, height: 1350 },
      { frame: 2, x: 12, y: 30, width: 1080, height: 1350 },
    ];
    const crop: ExportCropPlan = {
      cropWidth: 1080,
      cropHeight: 1350,
      frames,
      commandFilePath: '/media/crop.sendcmd',
    };
    const preset = await shippedPreset('feed45');
    const args = buildExportArgs(
      await exportArgsOptions({
        preset,
        pass: 2,
        crop,
      }),
    );
    const filter = args[args.indexOf('-vf') + 1] ?? '';
    expect(filter).toContain('setpts=PTS-STARTPTS,sendcmd=f=/media/crop.sendcmd,');
    expect(filter).toContain('crop=1080:1350:0:10');
    expect(filter).toContain('scale=1080:1350:flags=lanczos');
    expect(filter.endsWith('setsar=1')).toBe(true);
    const stillFrames: ExportReframeWindowFrame[] = [
      { frame: 0, x: 0, y: 10, width: 1080, height: 1350 },
      { frame: 1, x: 0, y: 10, width: 1080, height: 1350 },
    ];
    const stillArgs = buildExportArgs(
      await exportArgsOptions({
        preset,
        pass: 2,
        crop: {
          cropWidth: 1080,
          cropHeight: 1350,
          frames: stillFrames,
          commandFilePath: '/media/still.sendcmd',
        },
      }),
    );
    const stillFilter = stillArgs[stillArgs.indexOf('-vf') + 1] ?? '';
    expect(stillFilter).toContain('setpts=PTS-STARTPTS,crop=1080:1350:0:10,');
    expect(stillFilter).not.toContain('sendcmd');
  });

  it('emits sendcmd crop commands at frame midpoints only when an origin changes', () => {
    const commands = exportCropCommands(
      [
        { frame: 0, x: 0, y: 0, width: 1080, height: 1350 },
        { frame: 1, x: 0, y: 0, width: 1080, height: 1350 },
        { frame: 2, x: 20, y: 0, width: 1080, height: 1350 },
        { frame: 3, x: 20, y: 10, width: 1080, height: 1350 },
      ],
      { num: 30, den: 1 },
    );
    expect(commands).toBe('0.050000 crop x 20;\n0.083333 crop y 10;\n');
    const ntsc = exportCropCommands(
      [
        { frame: 0, x: 0, y: 0, width: 1080, height: 1350 },
        { frame: 1, x: 2, y: 0, width: 1080, height: 1350 },
      ],
      { num: 30000, den: 1001 },
    );
    expect(ntsc).toBe('0.016683 crop x 2;\n');
    expect(() => exportCropCommands([], { num: 30, den: 1 })).toThrow(CutwrightError);
  });

  it('refuses a zero frame count and accepts the windows document contract', async () => {
    const parsed = ExportReframeWindowsDocumentSchema.parse(windowsDocument(1080, 1920, 2));
    expect(parsed.presets[0]?.frames).toHaveLength(2);
    const preset = await shippedPreset('reel');
    const thrown = thrownError(() =>
      buildExportArgs({
        inputPath: '/media/in.mp4',
        outputPath: '/media/out.mp4',
        preset,
        pass: 2,
        passLogPath: '/media/passlog',
        frameCount: toFrame(0),
        rate: { num: 30, den: 1 },
      }),
    );
    expect(thrown.finding.code).toBe('CR-E3101');
  });
});

describe('assertExportOutput', () => {
  it('accepts the matching delivery probe and rejects every mismatch with CR-E3101', async () => {
    const preset = await shippedPreset('reel');
    const good: AssertExportOutputOptions = {
      outputPath: '/media/out.mp4',
      sourcePath: '/media/in.mp4',
      preset,
      expectedFrameCount: FIXTURE_FRAME_COUNT,
      rate: { num: FIXTURE_FPS, den: 1 },
      outputProbe: probeFor(preset),
    };
    expect(() => {
      assertExportOutput(good);
    }).not.toThrow();
    const badProbes = [
      probeFor(preset, { frames: 29 }),
      probeFor(preset, { videoCodecName: 'mpeg4' }),
      probeFor(preset, { width: 640 }),
      probeFor(preset, { pixelFormat: 'yuv444p' }),
      probeFor(preset, { primaries: 'bt2020' }),
      probeFor(preset, { transfer: 'smpte2084' }),
      probeFor(preset, { space: 'bt601' }),
      probeFor(preset, { range: 'pc' }),
      probeFor(preset, { sampleAspectRatio: { num: 4, den: 3 } }),
      probeFor(preset, { audioCodecName: 'mp3' }),
      probeFor(preset, { sampleRate: 44_100 }),
      probeFor(preset, { channels: 1 }),
      probeFor(preset, { audioCodecName: null }),
    ];
    for (const outputProbe of badProbes) {
      const thrown = thrownError(() => {
        assertExportOutput({ ...good, outputProbe });
      });
      expect(thrown.finding.code).toBe('CR-E3101');
    }
  });
});

describe('encode node (export.ts)', () => {
  it('declares the video contract, memory cap and optional windows input', () => {
    const node = createExportNode();
    expect(node.kind).toBe('encode');
    expect(node.inputs).toEqual({ video: 'video' });
    expect(node.optionalInputs).toEqual({ windows: 'json' });
    expect(node.outputs).toEqual({ video: 'video' });
    expect(node.deterministic).toBe(true);
    expect(node.resources).toEqual({
      heavy: true,
      memoryMb: EXPORT_MEMORY_MB,
      decoders4k: 1,
    });
  });

  it('accepts the compiled params shape and refuses an unknown key', () => {
    expect(ExportParamsSchema.parse({ format: 'reel', exports: ['reel'] })).toMatchObject({
      format: 'reel',
      exports: ['reel'],
      slug: 'edit',
    });
    expect(() => ExportParamsSchema.parse({ format: 'reel', extra: true })).toThrow();
    expect(() => ExportParamsSchema.parse({ format: 'reel', slug: '../x' })).toThrow();
  });

  it('refuses a missing video input, an unknown export and a silent input', async () => {
    const noVideo = makeContext({ format: 'reel', exports: ['reel'] }, {});
    await expect(exportNode.execute(noVideo.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    const unknown = makeContext(
      { format: 'reel', exports: ['vertical'] },
      {
        video: fileAsset(fixtureVideo, 'video'),
      },
    );
    await expect(exportNode.execute(unknown.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    const silent = makeContext(
      { format: 'reel', exports: ['reel'], slug: 'demo' },
      {
        video: fileAsset(silentFixture, 'video'),
      },
    );
    await expect(exportNode.execute(silent.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
  }, 120_000);

  it('refuses a non-9:16 export without reframe windows or with broken windows', async () => {
    const missing = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
      },
    );
    await expect(exportNode.execute(missing.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });

    const dir = scratchDirFor('bad-windows');
    const invalidJsonPath = join(dir, 'invalid.json');
    writeFileSync(invalidJsonPath, '{not json', 'utf8');
    const invalidJson = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(invalidJsonPath, 'json'),
      },
    );
    await expect(exportNode.execute(invalidJson.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const wrongCountPath = join(dir, 'wrong-count.json');
    writeFileSync(
      wrongCountPath,
      JSON.stringify(windowsDocument(FIXTURE_WIDTH, FIXTURE_HEIGHT, 10)),
    );
    const wrongCount = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(wrongCountPath, 'json'),
      },
    );
    await expect(exportNode.execute(wrongCount.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3101' },
    });

    const noPresetPath = join(dir, 'no-feed.json');
    const doc = windowsDocument(FIXTURE_WIDTH, FIXTURE_HEIGHT, FIXTURE_FRAME_COUNT);
    doc.presets = doc.presets.filter((preset) => preset.id !== 'feed45');
    writeFileSync(noPresetPath, JSON.stringify(doc));
    const noPreset = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(noPresetPath, 'json'),
      },
    );
    await expect(exportNode.execute(noPreset.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const wrongSourcePath = join(dir, 'wrong-source.json');
    writeFileSync(
      wrongSourcePath,
      JSON.stringify(windowsDocument(1920, 1080, FIXTURE_FRAME_COUNT)),
    );
    const wrongSource = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(wrongSourcePath, 'json'),
      },
    );
    await expect(exportNode.execute(wrongSource.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const malformedPath = join(dir, 'malformed.json');
    writeFileSync(malformedPath, JSON.stringify({ version: 1, source: {}, presets: [] }));
    const malformed = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(malformedPath, 'json'),
      },
    );
    await expect(exportNode.execute(malformed.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const wrongSizePath = join(dir, 'wrong-size.json');
    const wrongSizeDoc = windowsDocument(FIXTURE_WIDTH, FIXTURE_HEIGHT, FIXTURE_FRAME_COUNT);
    const feedWindow = wrongSizeDoc.presets[0];
    if (feedWindow !== undefined) {
      feedWindow.height = 1340;
    }
    writeFileSync(wrongSizePath, JSON.stringify(wrongSizeDoc));
    const wrongSize = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(wrongSizePath, 'json'),
      },
    );
    await expect(exportNode.execute(wrongSize.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const outOfOrderPath = join(dir, 'out-of-order.json');
    const outOfOrderDoc = windowsDocument(FIXTURE_WIDTH, FIXTURE_HEIGHT, FIXTURE_FRAME_COUNT);
    const secondFrame = outOfOrderDoc.presets[0]?.frames[1];
    if (secondFrame !== undefined) {
      secondFrame.frame = 99;
    }
    writeFileSync(outOfOrderPath, JSON.stringify(outOfOrderDoc));
    const outOfOrder = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(outOfOrderPath, 'json'),
      },
    );
    await expect(exportNode.execute(outOfOrder.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const outsidePath = join(dir, 'outside.json');
    const outsideDoc = windowsDocument(FIXTURE_WIDTH, FIXTURE_HEIGHT, FIXTURE_FRAME_COUNT);
    const outsideFirst = outsideDoc.presets[0]?.frames[0];
    if (outsideFirst !== undefined) {
      outsideFirst.y = 1000;
    }
    writeFileSync(outsidePath, JSON.stringify(outsideDoc));
    const outside = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(outsidePath, 'json'),
      },
    );
    await expect(exportNode.execute(outside.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const missingPath = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo' },
      {
        video: fileAsset(fixtureVideo, 'video'),
        windows: fileAsset(join(dir, 'missing.json'), 'json'),
      },
    );
    await expect(exportNode.execute(missingPath.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E4303' },
    });
  }, 120_000);

  it('refuses an input rate that differs from the export profile rate', async () => {
    const dir = scratchDirFor('rate');
    const presetsPath = join(dir, 'exports.yaml');
    const defaultYaml = readFileSync(DEFAULT_EXPORT_PRESETS_FILE, 'utf8');
    writeFileSync(presetsPath, defaultYaml.replaceAll('fps: 30', 'fps: 25'));
    const { ctx } = makeContext(
      { format: 'reel', exports: ['reel'], slug: 'demo', presetsFile: presetsPath },
      { video: fileAsset(fixtureVideo, 'video') },
    );
    await expect(exportNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
  }, 120_000);

  it('crops each frame from its reframe window (red left, blue right)', async () => {
    const dir = scratchDirFor('crop');
    const windows = {
      version: 1 as const,
      source: { width: 320, height: 240 },
      presets: [
        {
          id: 'feed45',
          width: 1080,
          height: 1350,
          cropWidth: 192,
          cropHeight: 240,
          frames: [
            { frame: 0, x: 0, y: 0, width: 192, height: 240 },
            { frame: 1, x: 128, y: 0, width: 192, height: 240 },
          ],
        },
      ],
    };
    const windowsPath = join(dir, 'windows.json');
    writeFileSync(windowsPath, JSON.stringify(windows));
    const rendersDir = join(dir, 'renders');
    const { ctx } = makeContext(
      {
        format: 'feed45',
        exports: ['feed45'],
        slug: 'demo',
        rendersDir,
      },
      {
        video: fileAsset(cropFixture, 'video'),
        windows: fileAsset(windowsPath, 'json'),
      },
    );
    const result = await exportNode.execute(ctx);
    expect(basename(result.video.path)).toBe('demo-feed45.mp4');
    expect(existsSync(join(rendersDir, 'demo-feed45.mp4'))).toBe(true);
    const decoded = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        result.video.path,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        '-',
      ],
      { timeout: 120_000, maxBuffer: 1080 * 1350 * 3 * 4 },
    );
    expect(decoded.status).toBe(0);
    const frameBytes = 1080 * 1350 * 3;
    expect(decoded.stdout.length).toBe(frameBytes * 2);
    /** Reads the centre pixel of one decoded frame. */
    const centre = (frame: number): { red: number; green: number; blue: number } => {
      const offset = frame * frameBytes + (675 * 1080 + 540) * 3;
      return {
        red: decoded.stdout[offset] ?? 0,
        green: decoded.stdout[offset + 1] ?? 0,
        blue: decoded.stdout[offset + 2] ?? 0,
      };
    };
    const first = centre(0);
    const second = centre(1);
    expect(first.red).toBeGreaterThan(150);
    expect(first.blue).toBeLessThan(100);
    expect(second.blue).toBeGreaterThan(150);
    expect(second.red).toBeLessThan(100);
  }, 180_000);

  it('refuses an unwritable renders folder with CR-E4303', async () => {
    const dir = scratchDirFor('renders-failure');
    const windowsPath = join(dir, 'windows.json');
    writeFileSync(
      windowsPath,
      JSON.stringify({
        version: 1,
        source: { width: 320, height: 240 },
        presets: [
          {
            id: 'feed45',
            width: 1080,
            height: 1350,
            cropWidth: 192,
            cropHeight: 240,
            frames: [
              { frame: 0, x: 0, y: 0, width: 192, height: 240 },
              { frame: 1, x: 128, y: 0, width: 192, height: 240 },
            ],
          },
        ],
      }),
    );
    const rendersFile = join(dir, 'renders');
    writeFileSync(rendersFile, 'not a folder');
    const { ctx } = makeContext(
      { format: 'feed45', exports: ['feed45'], slug: 'demo', rendersDir: rendersFile },
      {
        video: fileAsset(cropFixture, 'video'),
        windows: fileAsset(windowsPath, 'json'),
      },
    );
    await expect(exportNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E4303' },
    });
  }, 120_000);

  it('refuses multiple exports without a renders folder before encoding', async () => {
    const { ctx, tmpDir } = makeContext(
      { format: 'reel', exports: ['reel', 'story'], slug: 'demo' },
      { video: fileAsset(fixtureVideo, 'video') },
    );
    await expect(exportNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'exports'))).toBe(false);
    expect(existsSync(join(tmpDir, 'passlogs'))).toBe(false);
  }, 120_000);

  it('publishes every requested export to rendersDir when exporting more than one', async () => {
    const dir = scratchDirFor('multi-export');
    const rendersDir = join(dir, 'renders');
    const { ctx } = makeContext(
      { format: 'story', exports: ['reel', 'story'], slug: 'demo', rendersDir },
      { video: fileAsset(cropFixture, 'video') },
    );
    const result = await exportNode.execute(ctx);
    expect(basename(result.video.path)).toBe('demo-story.mp4');
    expect(existsSync(join(rendersDir, 'demo-reel.mp4'))).toBe(true);
    expect(existsSync(join(rendersDir, 'demo-story.mp4'))).toBe(true);
  }, 120_000);

  it('exports every preset to <slug>-<export>.mp4 in renders/ and passes export QA', async () => {
    const presets = await loadExportPresets();
    const dir = scratchDirFor('all-presets');
    const rendersDir = join(dir, 'renders');
    const windows = windowsAsset(dir);
    const presetNames = ['reel', 'story', 'feed45', 'square', 'shorts', 'wide'];
    for (const name of presetNames) {
      const preset = resolveExportPreset(presets, name);
      const { ctx, tmpDir, outDir } = makeContext(
        { format: name, exports: [name], slug: 'demo', rendersDir },
        {
          video: fileAsset(fixtureVideo, 'video'),
          windows,
        },
      );
      const result = await exportNode.execute(ctx);
      const expectedName = `demo-${name}.mp4`;
      expect(basename(result.video.path), `${name} asset name`).toBe(expectedName);
      expect(existsSync(join(rendersDir, expectedName)), `${name} renders file`).toBe(true);
      expect(result.video.producedBy.kind).toBe('encode');
      expect(result.video.producedBy.inputs).toContain('video-key');
      // Export QA runs the real Python tool over the finished file.
      const qaFindings: Finding[] = [];
      const qaDir = join(tmpDir, 'qa');
      mkdirSync(qaDir, { recursive: true });
      const qaParams = ExportQaParamsSchema.parse({
        width: preset.width,
        height: preset.height,
        fps: preset.fps,
        loudness: preset.loudness.lufs,
        loudnessTolerance: preset.loudness.tolerance_lu,
        truePeakMaxDb: preset.loudness.true_peak_max_db,
      });
      const qaRun = await createExportQaNode().execute({
        params: qaParams,
        inputs: { video: result.video },
        tmpDir: qaDir,
        outDir,
        rate: { num: FIXTURE_FPS, den: 1 },
        log: { debug: silent, info: silent, warn: silent, error: silent },
        signal: new AbortController().signal,
        findings: {
          add: (finding: Finding): void => {
            qaFindings.push(finding);
          },
        },
        locks: {
          acquireHeavy: lock,
          acquireGpu: lock,
          acquireRunLock: lock,
        },
      });
      expect(qaFindings, `${name} export QA findings`).toEqual([]);
      expect(JSON.parse(readFileSync(qaRun.report.path, 'utf8'))).toMatchObject({ ok: true });
    }
  }, 600_000);

  it('unifies encodeNode with non-9:16 reframe windows in final while preserving draft profile (R-25)', async () => {
    expect(encodeNode.optionalInputs?.windows).toBe('json');
    const dir = scratchDirFor('r25-unification');
    const rendersDir = join(dir, 'renders');
    const windows = windowsAsset(dir);

    const finalBase = makeContext(
      { format: 'reel', exports: ['reel', 'feed45'], slug: 'demo', rendersDir },
      { video: fileAsset(fixtureVideo, 'video'), windows },
    );
    const finalParams = EncodeParamsSchema.parse({
      profile: 'final',
      width: 1080,
      height: 1920,
      encodePreset: 'slow',
      format: 'reel',
      exports: ['reel', 'feed45'],
      slug: 'demo',
      rendersDir,
    });
    const finalResult = await encodeNode.execute({
      ...finalBase.ctx,
      params: finalParams,
    });
    expect(basename(finalResult.video.path)).toBe('demo-reel.mp4');
    const reelPublished = join(rendersDir, 'demo-reel.mp4');
    const feed45Published = join(rendersDir, 'demo-feed45.mp4');
    expect(existsSync(reelPublished)).toBe(true);
    expect(existsSync(feed45Published)).toBe(true);
    const feed45Probe = await probeMedia(feed45Published);
    expect(feed45Probe.video?.width).toBe(1080);
    expect(feed45Probe.video?.height).toBe(1350);

    const draftDir = join(dir, 'draft-renders');
    const draftBase = makeContext(
      { format: 'reel', exports: ['reel'], slug: 'demo', rendersDir: draftDir },
      { video: fileAsset(fixtureVideo, 'video'), windows },
    );
    const draftParams = EncodeParamsSchema.parse({
      profile: 'draft',
      width: 406,
      height: 720,
      encodePreset: 'veryfast',
    });
    const draftResult = await encodeNode.execute({
      ...draftBase.ctx,
      params: draftParams,
    });
    const draftProbe = await probeMedia(draftResult.video.path);
    expect(draftProbe.video?.width).toBe(406);
    expect(draftProbe.video?.height).toBe(720);
    expect(existsSync(draftDir)).toBe(false);
  }, 180_000);
});
