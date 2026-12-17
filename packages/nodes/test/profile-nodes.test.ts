import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { afterEach, describe, expect, it } from 'vitest';

import { baseNode, BaseParamsSchema } from '../src/base.js';
import type { BaseParams } from '../src/base.js';
import {
  EncodeParamsSchema,
  assertProfileEncodeOutput,
  buildProfileEncodeArgs,
  encodeNode,
  resolveProfileTargetSize,
} from '../src/encode.js';
import type { EncodeParams } from '../src/encode.js';
import {
  renderLayerNode,
  RenderLayerParamsSchema,
  buildRenderLayerArgs,
} from '../src/render-layer.js';
import type { RenderLayerParams } from '../src/render-layer.js';

/**
 * Tests for the profile-aware `encode`, `base` and `render-layer` node
 * kinds (task P8.08): draft renders at 720p proxy scale with a fast
 * encode, final renders keep the preset size and encode, and the same
 * spec gives the same frame count (cut points, caption and cue frames)
 * in both profiles. Synthetic clips are generated with ffmpeg here;
 * builder tests pin the encode arguments and execute tests verify
 * size, codec and counted frames on the produced files directly, which
 * is the draft QA profile check (draft output at draft size, exact
 * frames, H.264 or VP9 alpha as the kind promises).
 */

let contextCounter = 0;
/** Scratch roots created by {@link makeContext}, removed after each test. */
const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Fake locks that resolve immediately, for node contexts in tests. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds a node context with fresh tmp and out folders.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets keyed by port name.
 * @returns The context.
 */
function makeContext<P>(params: P, inputs: Record<string, Asset>): NodeContext<P> {
  contextCounter += 1;
  const root = mkdtempSync(join(tmpdir(), `cutwright-profile-${String(contextCounter)}-`));
  createdRoots.push(root);
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const log: Logger = { debug: silent, info: silent, warn: silent, error: silent };
  return {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
}

/**
 * Builds one asset pointing at an existing media file.
 *
 * @param path - Media file path.
 * @returns The fake asset.
 */
function assetForPath(path: string): Asset {
  return {
    key: `key-${path}`,
    type: 'video',
    path,
    sha256: 'd'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Makes one small portrait clip with ffmpeg's lavfi source.
 *
 * @param name - File name inside the node tmp folder.
 * @param width - Picture width in pixels.
 * @param height - Picture height in pixels.
 * @param frames - Exact frame count of the clip.
 * @returns The clip path.
 */
function syntheticClip(name: string, width: number, height: number, frames: number): string {
  const ctx = makeContext<Record<string, never>>({}, {});
  const path = join(ctx.tmpDir, name);
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=red:s=${String(width)}x${String(height)}:r=30:d=${String(frames / 30)}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(made.status).toBe(0);
  return path;
}

/**
 * Makes one small alpha clip (VP9 in WebM) with ffmpeg's lavfi source.
 *
 * @param name - File name inside the node tmp folder.
 * @param width - Picture width in pixels.
 * @param height - Picture height in pixels.
 * @param frames - Exact frame count of the clip.
 * @returns The clip path.
 */
function syntheticAlphaClip(name: string, width: number, height: number, frames: number): string {
  const ctx = makeContext<Record<string, never>>({}, {});
  const path = join(ctx.tmpDir, name);
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:s=${String(width)}x${String(height)}:r=30:d=${String(frames / 30)}`,
      '-c:v',
      'libvpx-vp9',
      '-pix_fmt',
      'yuva420p',
      '-auto-alt-ref',
      '0',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(made.status).toBe(0);
  return path;
}

/**
 * Builds a fake probe of a finished profile encode for guard tests.
 *
 * @param options - Frame count, size and codec the fake probe reports.
 * @returns The probe result.
 */
function probeOf(options: {
  frames: number;
  width: number;
  height: number;
  codecName: string | null;
}): MediaProbe {
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: options.codecName,
    pixelFormat: 'yuv420p',
    width: options.width,
    height: options.height,
    rotation: 0,
    frameRate: { num: 30, den: 1 },
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  return {
    path: '/media/out.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    frameRate: { num: 30, den: 1 },
    rotation: 0,
    width: options.width,
    height: options.height,
    color: video.color,
    hdr: 'none',
    appleLog: 'not-apple-log',
    video,
    audio: null,
    findings: [],
  };
}

/**
 * Runs a closure expected to throw a {@link CutwrightError} and returns
 * its finding code.
 *
 * @param run - The closure expected to throw.
 * @returns The thrown finding code.
 */
function thrownFindingCode(run: () => unknown): string {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  return (caughtError as CutwrightError).finding.code;
}

describe('resolveProfileTargetSize', () => {
  it('derives the draft size from the input aspect at 720p and never upscales', () => {
    // 720x1280 scales by 720/1280; 720 * 0.5625 = 405 rounds to even 406.
    expect(
      resolveProfileTargetSize({ inputWidth: 720, inputHeight: 1280, profile: 'draft' }),
    ).toEqual({ width: 406, height: 720 });
    expect(
      resolveProfileTargetSize({ inputWidth: 640, inputHeight: 360, profile: 'draft' }),
    ).toEqual({ width: 640, height: 360 });
  });

  it('keeps the final size at the explicit pair, or the input size without one', () => {
    expect(
      resolveProfileTargetSize({
        inputWidth: 720,
        inputHeight: 1280,
        profile: 'final',
        width: 1080,
        height: 1920,
      }),
    ).toEqual({ width: 1080, height: 1920 });
    expect(
      resolveProfileTargetSize({ inputWidth: 720, inputHeight: 1280, profile: 'final' }),
    ).toEqual({ width: 720, height: 1280 });
  });

  it('refuses a lone width or height with CR-E6601', () => {
    expect(() =>
      resolveProfileTargetSize({
        inputWidth: 720,
        inputHeight: 1280,
        profile: 'final',
        width: 720,
      }),
    ).toThrow();
    expect(
      thrownFindingCode(() =>
        resolveProfileTargetSize({
          inputWidth: 720,
          inputHeight: 1280,
          profile: 'final',
          width: 720,
        }),
      ),
    ).toBe('CR-E6601');
  });
});

describe('profile params schemas', () => {
  it('refuse a lone width or height and an unknown profile', () => {
    expect(() => EncodeParamsSchema.parse({ profile: 'final', width: 720 })).toThrow();
    expect(() => BaseParamsSchema.parse({ profile: 'draft', height: 720 })).toThrow();
    expect(() => RenderLayerParamsSchema.parse({ profile: 'preview' })).toThrow();
    expect(EncodeParamsSchema.parse({}).profile).toBe('final');
    expect(EncodeParamsSchema.parse({ profile: 'draft' }).profile).toBe('draft');
  });
});

describe('buildProfileEncodeArgs', () => {
  it('pins the draft preset, CRF and scaled size, and AAC audio when present', () => {
    const args = buildProfileEncodeArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/out.mp4',
      width: 406,
      height: 720,
      encodePreset: 'veryfast',
      crf: 23,
      frameCount: toFrame(30),
      frameRate: { num: 30, den: 1 },
      hasAudio: true,
      inputWidth: 720,
      inputHeight: 1280,
    });
    const joined = args.join(' ');
    expect(joined).toContain('-preset veryfast');
    expect(joined).toContain('-crf 23');
    expect(joined).toContain('scale=406:720');
    expect(joined).toContain('-c:a aac');
    expect(joined).toContain('-frames:v 30');
    expect(args[args.length - 1]).toBe('/media/out.mp4');
  });

  it('pins the final preset and CRF', () => {
    const args = buildProfileEncodeArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/out.mp4',
      width: 720,
      height: 1280,
      encodePreset: 'slow',
      crf: 18,
      frameCount: toFrame(30),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: 720,
      inputHeight: 1280,
    });
    const joined = args.join(' ');
    expect(joined).toContain('-preset slow');
    expect(joined).toContain('-crf 18');
    expect(joined).toContain('-an');
  });
});

describe('buildRenderLayerArgs', () => {
  it('renders an alpha VP9 layer at the target size with exact frames', () => {
    const args = buildRenderLayerArgs({
      inputPath: '/media/layer.webm',
      outputPath: '/media/layer-out.webm',
      width: 406,
      height: 720,
      crf: 35,
      frameCount: toFrame(30),
      frameRate: { num: 30, den: 1 },
      inputWidth: 720,
      inputHeight: 1280,
    });
    const joined = args.join(' ');
    expect(joined).toContain('libvpx-vp9');
    expect(joined).toContain('yuva420p');
    expect(joined).toContain('scale=406:720');
    expect(joined).toContain('-frames:v 30');
    expect(args[args.length - 1]).toBe('/media/layer-out.webm');
  });
});

describe('assertProfileEncodeOutput', () => {
  it('refuses a frame count or size mismatch with CR-E6602', () => {
    expect(() => {
      assertProfileEncodeOutput({
        outputPath: '/media/out.mp4',
        sourcePath: '/media/in.mp4',
        expectedFrameCount: 30,
        expectedWidth: 406,
        expectedHeight: 720,
        hasAudio: false,
        outputProbe: probeOf({ frames: 29, width: 406, height: 720, codecName: 'h264' }),
      });
    }).toThrow();
    expect(
      thrownFindingCode(() => {
        assertProfileEncodeOutput({
          outputPath: '/media/out.mp4',
          sourcePath: '/media/in.mp4',
          expectedFrameCount: 30,
          expectedWidth: 406,
          expectedHeight: 720,
          hasAudio: false,
          outputProbe: probeOf({ frames: 30, width: 720, height: 720, codecName: 'h264' }),
        });
      }),
    ).toBe('CR-E6602');
  });
});

describe('encode node profiles', () => {
  it('draft encodes at proxy scale with the exact frame count', async () => {
    const source = syntheticClip('portrait.mp4', 720, 1280, 30);
    const params: EncodeParams = EncodeParamsSchema.parse({ profile: 'draft' });
    const result = await encodeNode.execute(
      makeContext<EncodeParams>(params, { video: assetForPath(source) }),
    );
    const probe = await probeMedia(result.video.path, {
      signal: new AbortController().signal,
    });
    expect(probe.width).toBe(406);
    expect(probe.height).toBe(720);
    expect(Number(probe.durationFrames)).toBe(30);
    expect(probe.video?.codecName).toBe('h264');
  });

  it('final encodes at the preset size with the same frame count', async () => {
    const source = syntheticClip('portrait.mp4', 720, 1280, 30);
    const params: EncodeParams = EncodeParamsSchema.parse({
      profile: 'final',
      width: 720,
      height: 1280,
    });
    const result = await encodeNode.execute(
      makeContext<EncodeParams>(params, { video: assetForPath(source) }),
    );
    const probe = await probeMedia(result.video.path, {
      signal: new AbortController().signal,
    });
    expect(probe.width).toBe(720);
    expect(probe.height).toBe(1280);
    expect(Number(probe.durationFrames)).toBe(30);
  });
});

describe('base node profiles', () => {
  it('gives the same frame count in draft and final, at different sizes', async () => {
    const source = syntheticClip('portrait.mp4', 720, 1280, 30);
    const draftParams: BaseParams = BaseParamsSchema.parse({ profile: 'draft' });
    const draft = await baseNode.execute(
      makeContext<BaseParams>(draftParams, { video: assetForPath(source) }),
    );
    const draftProbe = await probeMedia(draft.video.path, {
      signal: new AbortController().signal,
    });

    const finalParams: BaseParams = BaseParamsSchema.parse({
      profile: 'final',
      width: 720,
      height: 1280,
    });
    const final = await baseNode.execute(
      makeContext<BaseParams>(finalParams, { video: assetForPath(source) }),
    );
    const finalProbe = await probeMedia(final.video.path, {
      signal: new AbortController().signal,
    });

    expect(Number(draftProbe.durationFrames)).toBe(30);
    expect(Number(finalProbe.durationFrames)).toBe(Number(draftProbe.durationFrames));
    expect(draftProbe.height).toBe(720);
    expect(finalProbe.height).toBe(1280);
  });
});

describe('render-layer node profiles', () => {
  it('draft renders the alpha layer at proxy scale with exact frames', async () => {
    const source = syntheticAlphaClip('layer.webm', 720, 1280, 30);
    const params: RenderLayerParams = RenderLayerParamsSchema.parse({ profile: 'draft' });
    const result = await renderLayerNode.execute(
      makeContext<RenderLayerParams>(params, { video: assetForPath(source) }),
    );
    const probe = await probeMedia(result.video.path, {
      signal: new AbortController().signal,
    });
    expect(probe.width).toBe(406);
    expect(probe.height).toBe(720);
    expect(Number(probe.durationFrames)).toBe(30);
    expect(probe.video?.codecName).toBe('vp9');
  }, 20_000);

  it('final renders the alpha layer at the input size with exact frames', async () => {
    const source = syntheticAlphaClip('layer.webm', 720, 1280, 30);
    const params: RenderLayerParams = RenderLayerParamsSchema.parse({ profile: 'final' });
    const result = await renderLayerNode.execute(
      makeContext<RenderLayerParams>(params, { video: assetForPath(source) }),
    );
    const probe = await probeMedia(result.video.path, {
      signal: new AbortController().signal,
    });
    expect(probe.width).toBe(720);
    expect(probe.height).toBe(1280);
    expect(Number(probe.durationFrames)).toBe(30);
    expect(probe.video?.codecName).toBe('vp9');
  }, 20_000);
});
