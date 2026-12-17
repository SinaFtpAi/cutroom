import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, ExternalAsset, Finding, NodeContext, NodeSpec } from '@cutwright/core';
import { CutwrightError, NodeKindRegistry, buildPlan, toFrame } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PUNCH_DEFAULT_UNSHARP as INDEX_PUNCH_DEFAULT_UNSHARP,
  PUNCH_MEMORY_MB as INDEX_PUNCH_MEMORY_MB,
  PunchHeadTrackSchema as IndexPunchHeadTrackSchema,
  PunchParamsSchema as IndexPunchParamsSchema,
  anchorShareForShot as indexAnchorShareForShot,
  assertPunchOutput as indexAssertPunchOutput,
  buildPunchArgs as indexBuildPunchArgs,
  createPunchNode as indexCreatePunchNode,
  punchCropRectangle as indexPunchCropRectangle,
  punchNode as indexPunchNode,
} from '../src/index.js';
import type {
  AssertPunchOutputOptions as IndexAssertPunchOutputOptions,
  BuildPunchArgsOptions as IndexBuildPunchArgsOptions,
  PunchHeadTrack as IndexPunchHeadTrack,
  PunchParams as IndexPunchParams,
} from '../src/index.js';
import {
  PUNCH_DEFAULT_UNSHARP,
  PUNCH_MEMORY_MB,
  PunchHeadTrackSchema,
  PunchParamsSchema,
  anchorShareForShot,
  assertPunchOutput,
  buildPunchArgs,
  createPunchNode,
  derivePunchShotsFromTimeline,
  punchCropRectangle,
  punchNode,
} from '../src/punch.js';
import { buildCutTimeline } from '../src/cut-plan.js';
import type { PlannedSegment } from '../src/cut-plan.js';
import type {
  BuildPunchArgsOptions,
  PunchAnchor,
  PunchHeadTrack,
  PunchParams,
} from '../src/punch.js';

/**
 * Tests for the `punch` node kind (task P3.02): per-shot zoom and anchor
 * (centre, manual shares, or the head centre from a head track), a crop
 * from the full-resolution source scaled to the output with lanczos, the
 * preset unsharp, and `format` then `fps` last. Builder and geometry
 * tests pin the exact rectangles and ffmpeg arguments; execute tests use
 * a synthetic face (a bright ellipse at a known centre, looped into a
 * video here) and measure the ellipse centroid in output frames, so the
 * anchor lands within 2 px of its expected output position at each zoom.
 */

/** Synthetic source size: 360x640 at 30 fps for 2 seconds (60 frames). */
const SOURCE_WIDTH = 360;
const SOURCE_HEIGHT = 640;
const VIDEO_FPS = 30;
const VIDEO_FRAME_COUNT = 60;
/** Ellipse centre of the synthetic face, in source pixels. */
const FACE_CENTRE_X = 200;
const FACE_CENTRE_Y = 300;
/** Ellipse centre as shares of the source size. */
const FACE_X_SHARE = FACE_CENTRE_X / SOURCE_WIDTH;
const FACE_Y_SHARE = FACE_CENTRE_Y / SOURCE_HEIGHT;

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Face video with a tone, 60 frames at 30 fps. */
let faceVideo = '';
/** Face video with no audio stream, 60 frames at 30 fps. */
let silentFaceVideo = '';
/** Face video at 25 fps (50 frames), for rate mismatch. */
let mismatchedRateVideo = '';
/** Head track JSON naming the face centre at frame 0. */
let headTrackPath = '';
/** Landscape 640x360 video with one bright circle, for aspect proof. */
let landscapeCircleVideo = '';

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
 * Counts decoded video frames with ffprobe's counted-frames entry.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
function countVideoFrames(path: string): number {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return Number.parseInt(run.stdout.trim(), 10);
}

/**
 * Reads the first video stream's codec and the audio codec with ffprobe.
 *
 * @param path - Media file to inspect.
 * @returns Video and audio codec names (audio null when silent).
 */
function streamCodecs(path: string): { video: string; audio: string | null } {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[];
  };
  const video = document.streams?.find((stream) => stream.codec_type === 'video');
  const audio = document.streams?.find((stream) => stream.codec_type === 'audio');
  expect(video?.width).toBe(SOURCE_WIDTH);
  expect(video?.height).toBe(SOURCE_HEIGHT);
  return { video: video?.codec_name ?? '', audio: audio?.codec_name ?? null };
}

/**
 * Renders one frame of a video as raw rgb24 bytes at the output size.
 *
 * @param path - Video file to sample.
 * @param frameNumber - Zero-based frame to render.
 * @param width - Output width in pixels.
 * @param height - Output height in pixels.
 * @returns The frame's raw pixels, width times height times 3 bytes.
 */
function frameRgbBytes(path: string, frameNumber: number, width: number, height: number): Buffer {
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
    { timeout: 120_000, maxBuffer: width * height * 3 + 1024 },
  );
  expect(run.status, `ffmpeg pixel read failed: ${String(run.stderr).slice(-1000)}`).toBe(0);
  expect(run.stdout.byteLength).toBe(width * height * 3);
  return run.stdout;
}

/**
 * Centroid of the bright face pixels in one raw rgb24 frame. The face is
 * the only bright region, so averaging the bright pixels locates its
 * centre; the symmetric lanczos and unsharp halos cancel out.
 *
 * @param frameBytes - Raw rgb24 frame bytes.
 * @param width - Frame width in pixels.
 * @param height - Frame height in pixels.
 * @returns The bright-pixel centroid in frame pixels.
 */
function brightCentroid(
  frameBytes: Buffer,
  width: number,
  height: number,
): { x: number; y: number } {
  let brightCount = 0;
  let weightSum = 0;
  let weightedX = 0;
  let weightedY = 0;
  for (let pixelY = 0; pixelY < height; pixelY += 1) {
    for (let pixelX = 0; pixelX < width; pixelX += 1) {
      const offset = (pixelY * width + pixelX) * 3;
      const red = frameBytes[offset] ?? 0;
      const green = frameBytes[offset + 1] ?? 0;
      const blue = frameBytes[offset + 2] ?? 0;
      const average = (red + green + blue) / 3;
      if (average > 140) {
        brightCount += 1;
      }
      // Intensity-weighted centroid: a hard threshold biases the
      // centre when a non-integer scale puts the ellipse edge at
      // different sampling phases on opposite sides, while the
      // intensity weights keep the symmetric lanczos and unsharp
      // halos cancelling around the true centre.
      const weight = Math.max(0, average - 80);
      weightSum += weight;
      weightedX += weight * pixelX;
      weightedY += weight * pixelY;
    }
  }
  expect(brightCount).toBeGreaterThan(100);
  return { x: weightedX / weightSum, y: weightedY / weightSum };
}

/**
 * Bounding box of the bright pixels of one raw rgb24 frame (same
 * threshold as {@link brightCentroid}), for aspect-ratio proof: a
 * circle stretched by the punch would show a tall box.
 *
 * @param frameBytes - Raw rgb24 frame bytes.
 * @param width - Frame width in pixels.
 * @param height - Frame height in pixels.
 * @returns The bright bounding box in pixels.
 */
function brightBounds(
  frameBytes: Buffer,
  width: number,
  height: number,
): { width: number; height: number } {
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let pixelY = 0; pixelY < height; pixelY += 1) {
    for (let pixelX = 0; pixelX < width; pixelX += 1) {
      const offset = (pixelY * width + pixelX) * 3;
      const average =
        ((frameBytes[offset] ?? 0) +
          (frameBytes[offset + 1] ?? 0) +
          (frameBytes[offset + 2] ?? 0)) /
        3;
      if (average > 140) {
        minX = Math.min(minX, pixelX);
        maxX = Math.max(maxX, pixelX);
        minY = Math.min(minY, pixelY);
        maxY = Math.max(maxY, pixelY);
      }
    }
  }
  expect(maxX).toBeGreaterThan(minX);
  return { width: maxX - minX + 1, height: maxY - minY + 1 };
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
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Runs a builder expected to throw and returns the thrown error.
 *
 * @param run - Call expected to throw a `CutwrightError`.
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
 * Runs a call expected to throw and returns its finding code.
 *
 * @param run - Call expected to throw a `CutwrightError`.
 * @returns The finding code on the thrown error.
 */
function thrownFindingCode(run: () => unknown): string {
  return thrownError(run).finding.code;
}

/**
 * The head track naming the synthetic face centre at frame 0.
 *
 * @returns The parsed head track document.
 */
function faceHeadTrack(): PunchHeadTrack {
  return PunchHeadTrackSchema.parse({
    version: 1,
    frames: [{ frame: 0, x_share: FACE_X_SHARE, y_share: FACE_Y_SHARE }],
  });
}

/**
 * Builds a fake probe of a finished punch output for the post-encode
 * guard tests: a 30 fps H.264 video at the synthetic size unless the
 * case overrides a field.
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
    frameRate: { num: VIDEO_FPS, den: 1 },
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  return {
    path: '/media/punch.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    frameRate: { num: VIDEO_FPS, den: 1 },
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
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed punch params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its recording findings and folders.
 */
function makeContext(
  params: PunchParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<PunchParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-punch-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<PunchParams> = {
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
  return { ctx, findings, tmpDir, outDir };
}

/**
 * The builder options of the representative single-shot case, with any
 * field overridden for the case at hand.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete builder options for a 360x640 source at 30 fps.
 */
function builderOptions(overrides: Partial<BuildPunchArgsOptions> = {}): BuildPunchArgsOptions {
  return {
    inputPath: '/media/face.mp4',
    outputPath: '/media/punch.mp4',
    params: PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'centre' }],
    }),
    sourceWidth: SOURCE_WIDTH,
    sourceHeight: SOURCE_HEIGHT,
    frameCount: toFrame(VIDEO_FRAME_COUNT),
    frameRate: { num: VIDEO_FPS, den: 1 },
    hasAudio: true,
    inputWidth: SOURCE_WIDTH,
    inputHeight: SOURCE_HEIGHT,
    ...overrides,
  };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-punch-'));
  // One still synthetic face: a bright ellipse (radii 70x110 px) centred
  // at (200, 300) on a dark background, the geq form of make.sh's
  // talking-head fixture reduced to one frame so generation stays fast.
  const facePng = join(scratchDir, 'face.png');
  const inside = 'lt(pow((X-(200))/70\\,2)+pow((Y-(300))/110\\,2)\\,1)';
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
      `color=c=0x202020:size=${String(SOURCE_WIDTH)}x${String(SOURCE_HEIGHT)}`,
      '-vf',
      `geq=lum='if(${inside}\\,210\\,40)':cb='if(${inside}\\,90\\,128)':cr='if(${inside}\\,160\\,128)'`,
      '-frames:v',
      '1',
      facePng,
    ],
    'face still',
  );
  faceVideo = join(scratchDir, 'face.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-framerate',
      String(VIDEO_FPS),
      '-i',
      facePng,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '10',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      faceVideo,
    ],
    'face video',
  );
  // Landscape circle still (finding 6): radii equal in source pixels,
  // so any stretch into the portrait output shows in its bounds.
  const circlePng = join(scratchDir, 'circle.png');
  const insideCircle = 'lt(pow((X-(320))/80\\,2)+pow((Y-(180))/80\\,2)\\,1)';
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
      'color=c=0x202020:size=640x360',
      '-vf',
      `geq=lum='if(${insideCircle}\\,210\\,40)':cb='if(${insideCircle}\\,90\\,128)':cr='if(${insideCircle}\\,160\\,128)'`,
      '-frames:v',
      '1',
      circlePng,
    ],
    'circle still',
  );
  landscapeCircleVideo = join(scratchDir, 'circle.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-framerate',
      String(VIDEO_FPS),
      '-i',
      circlePng,
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '10',
      '-pix_fmt',
      'yuv420p',
      landscapeCircleVideo,
    ],
    'landscape circle video',
  );
  silentFaceVideo = join(scratchDir, 'face-silent.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-framerate',
      String(VIDEO_FPS),
      '-i',
      facePng,
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '10',
      '-pix_fmt',
      'yuv420p',
      silentFaceVideo,
    ],
    'silent face video',
  );
  mismatchedRateVideo = join(scratchDir, 'face-25fps.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-framerate',
      '25',
      '-i',
      facePng,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '10',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      mismatchedRateVideo,
    ],
    '25 fps face video',
  );
  headTrackPath = join(scratchDir, 'head-track.json');
  writeFileSync(headTrackPath, `${JSON.stringify(faceHeadTrack(), null, 2)}\n`, 'utf8');
}, 180_000);

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('punch node kind (P3.02)', () => {
  it('declares the kind shape with one 4K decoder', () => {
    expect(punchNode.kind).toBe('punch');
    expect(punchNode.inputs).toEqual({ video: 'video', headTrack: 'json', timeline: 'timeline' });
    expect(punchNode.outputs).toEqual({ video: 'video' });
    expect(punchNode.deterministic).toBe(true);
    expect(punchNode.resources).toEqual({
      heavy: true,
      memoryMb: PUNCH_MEMORY_MB,
      decoders4k: 1,
    });
    expect(createPunchNode().kind).toBe('punch');
  });

  it('requires the headTrack port wired at plan level even for a centre punch', () => {
    // Always-wire contract (finding 1 in the P3.02 review): core graph
    // semantics require every declared input port wired, so a centre or
    // manual punch cannot be planned unwired. The compiler must
    // always wire `headTrack`: the real track when a shot anchors on
    // the head, otherwise a dummy json asset that `execute` never reads
    // - and, since the fix round, the measured `timeline` too,
    // (pinned by the dummy-track execute test below). This test pins
    // the planner half of that contract so changing it stays a
    // deliberate core-plus-node decision, not a silent drift.
    const registry = new NodeKindRegistry();
    registry.register(punchNode);
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'centre' }],
    });
    const externalAssets: ExternalAsset[] = [
      { key: 'source-video', type: 'video', sha256: 'a'.repeat(64) },
      { key: 'empty-head-track', type: 'json', sha256: 'b'.repeat(64) },
      { key: 'source-timeline', type: 'timeline', sha256: 'c'.repeat(64) },
    ];
    const unwiredSpec: NodeSpec<unknown> = {
      id: 'punch-a',
      kind: 'punch',
      params,
      inputs: { video: 'source-video' },
    };
    const unwired = thrownError(() => buildPlan([unwiredSpec], registry, { externalAssets }));
    expect(unwired.finding.code).toBe('CR-E4203');
    expect(unwired.finding.message).toContain('headTrack');

    const wiredSpec: NodeSpec<unknown> = {
      id: 'punch-a',
      kind: 'punch',
      params,
      inputs: {
        video: 'source-video',
        headTrack: 'empty-head-track',
        timeline: 'source-timeline',
      },
    };
    const plan = buildPlan([wiredSpec], registry, { externalAssets });
    expect(plan.nodes).toHaveLength(1);
    expect(plan.nodes[0]?.inputs).toEqual({
      video: 'source-video',
      headTrack: 'empty-head-track',
      timeline: 'source-timeline',
    });
    expect(plan.targets).toEqual(['punch-a']);
  });

  it('is reachable from the package entry point', () => {
    expect(indexPunchNode).toBe(punchNode);
    expect(indexCreatePunchNode().kind).toBe('punch');
    expect(INDEX_PUNCH_MEMORY_MB).toBe(PUNCH_MEMORY_MB);
    expect(INDEX_PUNCH_DEFAULT_UNSHARP).toEqual(PUNCH_DEFAULT_UNSHARP);
    expect(IndexPunchParamsSchema).toBe(PunchParamsSchema);
    expect(IndexPunchHeadTrackSchema).toBe(PunchHeadTrackSchema);
    const params: IndexPunchParams = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
    });
    const options: IndexBuildPunchArgsOptions = { ...builderOptions(), params };
    expect(indexBuildPunchArgs(options)).toEqual(buildPunchArgs(options));
    expect(
      indexPunchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
      }),
    ).toEqual(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
      }),
    );
    expect(indexAnchorShareForShot('centre', 0, undefined)).toEqual(
      anchorShareForShot('centre', 0, undefined),
    );
    const track: IndexPunchHeadTrack = faceHeadTrack();
    expect(indexAnchorShareForShot('head', 0, track)).toEqual(anchorShareForShot('head', 0, track));
    const guardOptions: IndexAssertPunchOutputOptions = {
      outputPath: '/media/punch.mp4',
      sourcePath: '/media/face.mp4',
      expectedFrameCount: VIDEO_FRAME_COUNT,
      expectedWidth: SOURCE_WIDTH,
      expectedHeight: SOURCE_HEIGHT,
      outputProbe: probeOf({
        frames: VIDEO_FRAME_COUNT,
        width: SOURCE_WIDTH,
        height: SOURCE_HEIGHT,
        codecName: 'h264',
      }),
    };
    expect(() => {
      indexAssertPunchOutput(guardOptions);
    }).not.toThrow();
  });

  it('defaults the output size, pixel format, unsharp, zoom and centre anchor', () => {
    const params = PunchParamsSchema.parse({
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT }],
    });
    expect(params.outputWidth).toBe(1080);
    expect(params.outputHeight).toBe(1920);
    expect(params.pixelFormat).toBe('yuv420p');
    expect(params.unsharp).toEqual({
      lumaMatrixX: 5,
      lumaMatrixY: 5,
      lumaAmount: 0.45,
      chromaMatrixX: 5,
      chromaMatrixY: 5,
      chromaAmount: 0,
    });
    expect(params.shots).toEqual([
      { startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 1, anchor: 'centre' },
    ]);
    // The default unsharp is the Demo2 build.py form (task P3.02).
    expect(PUNCH_DEFAULT_UNSHARP).toEqual(params.unsharp);
  });

  it('rejects malformed params at the schema boundary', () => {
    expect(() => PunchParamsSchema.parse({})).toThrow();
    expect(() => PunchParamsSchema.parse({ shots: [] })).toThrow();
    expect(() =>
      PunchParamsSchema.parse({ shots: [{ startFrame: 0, endFrame: 60, zoom: 0 }] }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({ shots: [{ startFrame: 0, endFrame: 60, anchor: 'middle' }] }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({
        shots: [
          { startFrame: 0, endFrame: 60, anchor: { manual: { x_share: 1.1, y_share: 0.5 } } },
        ],
      }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({
        shots: [
          {
            startFrame: 0,
            endFrame: 60,
            anchor: { manual: { x_share: 0.5, y_share: -0.1 } },
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({ outputWidth: 0, shots: [{ startFrame: 0, endFrame: 60 }] }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({
        unsharp: { lumaAmount: 9 },
        shots: [{ startFrame: 0, endFrame: 60 }],
      }),
    ).toThrow();
    expect(() =>
      PunchParamsSchema.parse({ shots: [{ startFrame: 0, endFrame: 60 }], bogus: true }),
    ).toThrow();
    expect(() => PunchHeadTrackSchema.parse({ version: 2, frames: [] })).toThrow();
    expect(() =>
      PunchHeadTrackSchema.parse({
        version: 1,
        frames: [{ frame: 0, x_share: 1.5, y_share: 0.5 }],
      }),
    ).toThrow();
  });

  it('computes crop rectangles centred on the anchor and clamped to the source', () => {
    // Centre anchor at zoom 2: the middle half-width and half-height.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
      }),
    ).toEqual({ width: 180, height: 320, x: 90, y: 160 });
    // Manual anchor near the bottom-left corner: the window clamps
    // inside the source instead of leaving it.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: 0.05,
        anchorYShare: 0.95,
      }),
    ).toEqual({ width: 180, height: 320, x: 0, y: 320 });
    // Zoom 1 keeps the whole frame wherever the anchor sits.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 1,
        anchorXShare: 0.9,
        anchorYShare: 0.1,
      }),
    ).toEqual({ width: 360, height: 640, x: 0, y: 0 });
    // Fractional sizes round to whole pixels (360/1.5 = 240,
    // 640/1.5 = 427), then snap down to even: 426 high at y=106, the
    // snap ffmpeg's crop would otherwise apply silently for yuv420p.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 1.5,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
      }),
    ).toEqual({ width: 240, height: 426, x: 60, y: 106 });
    // The face-centre anchor at zoom 2 centres the window on the face.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: FACE_X_SHARE,
        anchorYShare: FACE_Y_SHARE,
      }),
    ).toEqual({ width: 180, height: 320, x: 110, y: 140 });
  });

  it('snaps a 1 px crop offset down to even instead of passing it through', () => {
    // Anchor points at source pixels (91, 161) with a 180x320 window
    // put the raw offsets at x=1, y=1. ffmpeg crop aligns odd offsets
    // down to even for subsampled formats, so a 1 px offset kept here
    // would silently shift the window the function promised; it must
    // snap to 0 like every other odd offset.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 2,
        anchorXShare: 91 / SOURCE_WIDTH,
        anchorYShare: 161 / SOURCE_HEIGHT,
      }),
    ).toEqual({ width: 180, height: 320, x: 0, y: 0 });
  });

  it('enforces a minimum 2 px crop', () => {
    // Zoom 180 on the 360x640 source: width rounds to exactly 2 px and
    // height to 4 px, so the smallest legal crop is kept.
    expect(
      punchCropRectangle({
        sourceWidth: SOURCE_WIDTH,
        sourceHeight: SOURCE_HEIGHT,
        zoom: 180,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
      }),
    ).toEqual({ width: 2, height: 4, x: 178, y: 318 });
    // A zoom that would round a side down to 1 px (or 0) is refused
    // with CR-E3003 instead of emitting an unrepresentable crop.
    expect(
      thrownFindingCode(() =>
        punchCropRectangle({
          sourceWidth: SOURCE_WIDTH,
          sourceHeight: SOURCE_HEIGHT,
          zoom: 360,
          anchorXShare: 0.5,
          anchorYShare: 0.5,
        }),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        punchCropRectangle({
          sourceWidth: SOURCE_WIDTH,
          sourceHeight: SOURCE_HEIGHT,
          zoom: 1000,
          anchorXShare: 0.5,
          anchorYShare: 0.5,
        }),
      ),
    ).toBe('CR-E3003');
  });

  it('crops to the output aspect around the anchor (finding 6)', () => {
    // Landscape 640x360 source into a portrait 360x640 output at zoom
    // 1: the crop is the largest output-aspect window in the source
    // (202x360 after the even snap), not the whole frame stretched.
    expect(
      punchCropRectangle({
        sourceWidth: 640,
        sourceHeight: 360,
        zoom: 1,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
        outputWidth: 360,
        outputHeight: 640,
      }),
    ).toEqual({ width: 202, height: 360, x: 218, y: 0 });
    // Portrait source into a landscape output shrinks the height.
    expect(
      punchCropRectangle({
        sourceWidth: 360,
        sourceHeight: 640,
        zoom: 1,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
        outputWidth: 640,
        outputHeight: 360,
      }),
    ).toEqual({ width: 360, height: 202, x: 0, y: 218 });
    // Source SAR counts: a 720x360 coded picture at SAR 2:1 displays
    // 1440x360, so the portrait crop is half the coded width.
    expect(
      punchCropRectangle({
        sourceWidth: 720,
        sourceHeight: 360,
        zoom: 1,
        anchorXShare: 0.5,
        anchorYShare: 0.5,
        outputWidth: 360,
        outputHeight: 640,
        sourceSar: { num: 2, den: 1 },
      }),
    ).toEqual({ width: 100, height: 360, x: 310, y: 0 });
    // Output size needs both sides, and SAR must be positive.
    const base = {
      sourceWidth: 640,
      sourceHeight: 360,
      zoom: 1,
      anchorXShare: 0.5,
      anchorYShare: 0.5,
    };
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, outputWidth: 360 }))).toBe(
      'CR-E3003',
    );
    expect(
      thrownFindingCode(() =>
        punchCropRectangle({
          ...base,
          outputWidth: 360,
          outputHeight: 640,
          sourceSar: { num: 0, den: 1 },
        }),
      ),
    ).toBe('CR-E3003');
  });

  it('rejects invalid crop geometry with CR-E3003', () => {
    const base = {
      sourceWidth: SOURCE_WIDTH,
      sourceHeight: SOURCE_HEIGHT,
      zoom: 2,
      anchorXShare: 0.5,
      anchorYShare: 0.5,
    };
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, zoom: 0.5 }))).toBe('CR-E3003');
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, zoom: 0 }))).toBe('CR-E3003');
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, zoom: Number.NaN }))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, anchorXShare: 1.2 }))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, anchorYShare: -0.1 }))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, sourceWidth: 0 }))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, sourceHeight: 640.5 }))).toBe(
      'CR-E3003',
    );
    // A 1 px wide source cannot give the minimum 2 px crop at any zoom.
    expect(thrownFindingCode(() => punchCropRectangle({ ...base, sourceWidth: 1, zoom: 1 }))).toBe(
      'CR-E3003',
    );
  });

  it('resolves centre, manual and head anchor shares', () => {
    const manual: PunchAnchor = { manual: { x_share: 0.25, y_share: 0.75 } };
    expect(anchorShareForShot('centre', 30, undefined)).toEqual({ xShare: 0.5, yShare: 0.5 });
    expect(anchorShareForShot(manual, 30, undefined)).toEqual({ xShare: 0.25, yShare: 0.75 });
    expect(anchorShareForShot('head', 0, faceHeadTrack())).toEqual({
      xShare: FACE_X_SHARE,
      yShare: FACE_Y_SHARE,
    });
    // Head anchoring needs a track with an entry at the shot start frame.
    expect(thrownFindingCode(() => anchorShareForShot('head', 0, undefined))).toBe('CR-E3003');
    expect(thrownFindingCode(() => anchorShareForShot('head', 30, faceHeadTrack()))).toBe(
      'CR-E3003',
    );
    const outOfRange: PunchHeadTrack = {
      version: 1,
      frames: [{ frame: 0, x_share: 1.5, y_share: 0.5 }],
    };
    expect(thrownFindingCode(() => anchorShareForShot('head', 0, outOfRange))).toBe('CR-E3003');
  });

  it('builds the single-shot crop, lanczos, unsharp, format and fps graph exactly', () => {
    const args = buildPunchArgs(builderOptions());
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).toBe(
      '[0:v]trim=start_frame=0:end_frame=60,setpts=(0+N)/(30*TB),crop=180:320:90:160,' +
        'scale=360:640:flags=lanczos,setsar=1,unsharp=5:5:0.45:5:5:0,format=yuv420p,fps=30,' +
        'setpts=PTS-STARTPTS[p0];[p0]setpts=N/(30*TB),fps=30[vout]',
    );
    // Crop from the full-resolution source comes before the lanczos
    // scale, the preset unsharp follows, and format then fps are last.
    expect(graphText.indexOf('crop=')).toBeLessThan(graphText.indexOf('scale='));
    expect(graphText.indexOf('scale=')).toBeLessThan(graphText.indexOf('unsharp='));
    expect(graphText.indexOf('unsharp=')).toBeLessThan(graphText.indexOf('format='));
    expect(graphText.indexOf('format=')).toBeLessThan(graphText.indexOf('fps='));
    expect(args[args.indexOf('-frames:v') + 1]).toBe('60');
    expect(args[args.indexOf('-t') + 1]).toBe('2.000000');
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
    expect(args).not.toContain('-an');
    expect(args).not.toContain('-threads');
    expect(args[args.indexOf('-map_metadata') + 1]).toBe('-1');
  });

  it('builds a split trim crop scale concat graph for two shots', () => {
    const args = buildPunchArgs(
      builderOptions({
        params: PunchParamsSchema.parse({
          outputWidth: SOURCE_WIDTH,
          outputHeight: SOURCE_HEIGHT,
          shots: [
            { startFrame: 0, endFrame: 30, zoom: 1, anchor: 'centre' },
            {
              startFrame: 30,
              endFrame: VIDEO_FRAME_COUNT,
              zoom: 2,
              anchor: { manual: { x_share: FACE_X_SHARE, y_share: FACE_Y_SHARE } },
            },
          ],
        }),
      }),
    );
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).toBe(
      '[0:v]split=2[s0][s1];' +
        '[s0]trim=start_frame=0:end_frame=30,setpts=(0+N)/(30*TB),crop=360:640:0:0,' +
        'scale=360:640:flags=lanczos,setsar=1,unsharp=5:5:0.45:5:5:0,format=yuv420p,fps=30,' +
        'setpts=PTS-STARTPTS[p0];' +
        '[s1]trim=start_frame=30:end_frame=60,setpts=(30+N)/(30*TB),crop=180:320:110:140,' +
        'scale=360:640:flags=lanczos,setsar=1,unsharp=5:5:0.45:5:5:0,format=yuv420p,fps=30,' +
        'setpts=PTS-STARTPTS[p1];' +
        '[p0][p1]concat=n=2:v=1:a=0[joined];[joined]setpts=N/(30*TB),fps=30[vout]',
    );
  });

  it('uses a partial preset unsharp and a custom pixel format verbatim', () => {
    const args = buildPunchArgs(
      builderOptions({
        params: PunchParamsSchema.parse({
          outputWidth: SOURCE_WIDTH,
          outputHeight: SOURCE_HEIGHT,
          pixelFormat: 'yuv420p10le',
          unsharp: { lumaAmount: 0.9 },
          shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
        }),
      }),
    );
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).toContain('unsharp=5:5:0.9:5:5:0');
    expect(graphText).toContain(
      'format=yuv420p10le,fps=30,setpts=PTS-STARTPTS[p0];[p0]setpts=N/(30*TB),fps=30[vout]',
    );
    expect(args[args.indexOf('-pix_fmt') + 1]).toBe('yuv420p10le');
  });

  it('builds -an and no audio map for a silent source, and caps 4K threads', () => {
    const silent = buildPunchArgs(builderOptions({ hasAudio: false }));
    expect(silent).toContain('-an');
    expect(silent).not.toContain('-c:a');
    expect(silent).not.toContain('0:a:0');

    const fourK = buildPunchArgs(
      builderOptions({
        inputWidth: 3840,
        inputHeight: 2160,
        sourceWidth: 3840,
        sourceHeight: 2160,
      }),
    );
    expect(fourK.filter((entry) => entry === '-threads').length).toBe(2);
    expect(fourK[fourK.indexOf('-threads') + 1]).toBe('2');
  });

  it('rejects invalid shots, zooms and head anchors with CR-E3003', () => {
    const withShots = (shots: PunchParams['shots']): BuildPunchArgsOptions => ({
      ...builderOptions(),
      params: { ...builderOptions().params, shots },
    });
    const parsed = (extra: Record<string, unknown>): PunchParams =>
      PunchParamsSchema.parse({
        outputWidth: SOURCE_WIDTH,
        outputHeight: SOURCE_HEIGHT,
        shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
        ...extra,
      });

    // Shots must tile the input exactly: no gap at the head, no overlap,
    // and no tail left over or running past the last frame.
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(withShots([{ startFrame: 5, endFrame: 60, zoom: 1, anchor: 'centre' }])),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(
          withShots([
            { startFrame: 0, endFrame: 40, zoom: 1, anchor: 'centre' },
            { startFrame: 30, endFrame: 60, zoom: 1, anchor: 'centre' },
          ]),
        ),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(withShots([{ startFrame: 0, endFrame: 50, zoom: 1, anchor: 'centre' }])),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(withShots([{ startFrame: 0, endFrame: 70, zoom: 1, anchor: 'centre' }])),
      ),
    ).toBe('CR-E3003');
    // A punch zoom below 1 would crop past the source edges.
    expect(thrownFindingCode(() => buildPunchArgs(withParamsZoom(parsed({}), 0.5)))).toBe(
      'CR-E3003',
    );
    // Head anchoring without a track, or without a shot-start entry.
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(
          builderOptions({
            params: parsed({
              shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' }],
            }),
          }),
        ),
      ),
    ).toBe('CR-E3003');
    // The second shot anchors on the head at frame 30 but the track
    // holds only a frame 0 entry. The shots tile the input exactly
    // (0-30 centre, 30-60 head), so only the missing shot-start head
    // entry can fail this call: the message pins that lookup, not the
    // tiling guard.
    const noEntry = thrownError(() =>
      buildPunchArgs(
        builderOptions({
          headTrack: faceHeadTrack(),
          params: parsed({
            shots: [
              { startFrame: 0, endFrame: 30, zoom: 1, anchor: 'centre' },
              { startFrame: 30, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' },
            ],
          }),
        }),
      ),
    );
    expect(noEntry.finding.code).toBe('CR-E3003');
    expect(noEntry.finding.message).toContain('no entry at frame 30');
    // A malformed preset unsharp amount is refused by the filter builder.
    expect(
      thrownFindingCode(() =>
        buildPunchArgs(
          builderOptions({
            params: {
              ...parsed({}),
              unsharp: { lumaAmount: 9 },
            },
          }),
        ),
      ),
    ).toBe('CR-E3003');
  });

  it('rejects a zero frame count with CR-E3101', () => {
    expect(
      thrownFindingCode(() => buildPunchArgs(builderOptions({ frameCount: toFrame(0) }))),
    ).toBe('CR-E3101');
  });

  it('asserts output frames, size and codec post-encode, throwing CR-E3101', () => {
    const base = { outputPath: '/media/punch.mp4', sourcePath: '/media/face.mp4' };
    expect(() => {
      assertPunchOutput({
        ...base,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        expectedWidth: SOURCE_WIDTH,
        expectedHeight: SOURCE_HEIGHT,
        outputProbe: probeOf({
          frames: VIDEO_FRAME_COUNT,
          width: SOURCE_WIDTH,
          height: SOURCE_HEIGHT,
          codecName: 'h264',
        }),
      });
    }).not.toThrow();

    const shortByOne = thrownError(() => {
      assertPunchOutput({
        ...base,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        expectedWidth: SOURCE_WIDTH,
        expectedHeight: SOURCE_HEIGHT,
        outputProbe: probeOf({
          frames: VIDEO_FRAME_COUNT - 1,
          width: SOURCE_WIDTH,
          height: SOURCE_HEIGHT,
          codecName: 'h264',
        }),
      });
    });
    expect(shortByOne.finding.code).toBe('CR-E3101');
    expect(shortByOne.finding.message).toContain('expected 60 frames');
    expect(shortByOne.finding.message).toContain('got 59');

    const wrongSize = thrownError(() => {
      assertPunchOutput({
        ...base,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        expectedWidth: SOURCE_WIDTH,
        expectedHeight: SOURCE_HEIGHT,
        outputProbe: probeOf({
          frames: VIDEO_FRAME_COUNT,
          width: 640,
          height: SOURCE_HEIGHT,
          codecName: 'h264',
        }),
      });
    });
    expect(wrongSize.finding.code).toBe('CR-E3101');
    expect(wrongSize.finding.data).toMatchObject({
      expectedWidth: SOURCE_WIDTH,
      expectedHeight: SOURCE_HEIGHT,
      actualWidth: 640,
      actualHeight: SOURCE_HEIGHT,
    });

    const wrongCodec = thrownError(() => {
      assertPunchOutput({
        ...base,
        expectedFrameCount: VIDEO_FRAME_COUNT,
        expectedWidth: SOURCE_WIDTH,
        expectedHeight: SOURCE_HEIGHT,
        outputProbe: probeOf({
          frames: VIDEO_FRAME_COUNT,
          width: SOURCE_WIDTH,
          height: SOURCE_HEIGHT,
          codecName: null,
        }),
      });
    });
    expect(wrongCodec.finding.code).toBe('CR-E3101');
    expect(wrongCodec.finding.data).toMatchObject({ actualCodec: null });
  });

  it('lands the face within 2 px of the centre anchor at zoom 2', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'centre' }],
    });
    const { ctx, tmpDir, outDir } = makeContext(params, {
      video: fileAsset(faceVideo, 'video'),
    });

    const assets = await punchNode.execute(ctx);

    expect(assets.video.type).toBe('video');
    expect(assets.video.path).toBe(join(tmpDir, 'punch.mp4'));
    // Nodes write under tmpDir; the executor publishes into outDir.
    expect(existsSync(join(outDir, 'punch.mp4'))).toBe(false);
    expect(countVideoFrames(assets.video.path)).toBe(VIDEO_FRAME_COUNT);
    expect(streamCodecs(assets.video.path)).toEqual({ video: 'h264', audio: 'aac' });

    // Centre crop (90,160,180x320) scaled x2 puts the face centre
    // (200,300) at ((200-90)*2, (300-160)*2) = (220, 280).
    const centroid = brightCentroid(
      frameRgbBytes(assets.video.path, 0, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(centroid.x - 220)).toBeLessThanOrEqual(2);
    expect(Math.abs(centroid.y - 280)).toBeLessThanOrEqual(2);

    const content = readFileSync(assets.video.path);
    expect(assets.video.bytes).toBe(content.byteLength);
    expect(assets.video.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(assets.video.producedBy).toEqual({
      node: 'punch',
      kind: 'punch',
      kindVersion: punchNode.version,
      inputs: ['video-key'],
    });
  }, 180_000);

  it('lands the face on the output centre for a manual anchor at zoom 2', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [
        {
          startFrame: 0,
          endFrame: VIDEO_FRAME_COUNT,
          zoom: 2,
          anchor: { manual: { x_share: FACE_X_SHARE, y_share: FACE_Y_SHARE } },
        },
      ],
    });
    const { ctx } = makeContext(params, { video: fileAsset(faceVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    // The crop centres on the face, so it lands on the output centre.
    const centroid = brightCentroid(
      frameRgbBytes(assets.video.path, 0, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(centroid.x - SOURCE_WIDTH / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(centroid.y - SOURCE_HEIGHT / 2)).toBeLessThanOrEqual(2);
  }, 180_000);

  it('lands the face within 2 px of the centre anchor at zoom 1.5', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 1.5, anchor: 'centre' }],
    });
    const { ctx } = makeContext(params, { video: fileAsset(faceVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    // Crop (60,106,240x426) after the even snap: the face centre maps
    // to ((200-60)*360/240, (300.5-106)*640/426 - 0.5) = (210, 291.7).
    const centroid = brightCentroid(
      frameRgbBytes(assets.video.path, 0, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(centroid.x - 210)).toBeLessThanOrEqual(2);
    expect(Math.abs(centroid.y - 291.7)).toBeLessThanOrEqual(2);
  }, 180_000);

  it('anchors on the head centre from the head track', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' }],
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(faceVideo, 'video'),
      headTrack: fileAsset(headTrackPath, 'json'),
    });

    const assets = await punchNode.execute(ctx);

    const centroid = brightCentroid(
      frameRgbBytes(assets.video.path, 0, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(centroid.x - SOURCE_WIDTH / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(centroid.y - SOURCE_HEIGHT / 2)).toBeLessThanOrEqual(2);
    expect(assets.video.producedBy.inputs).toEqual(['video-key', 'json-key']);
  }, 180_000);

  it('ignores a wired dummy head track when no shot anchors on the head', async () => {
    // Always-wire contract, execute half: the planner requires the
    // headTrack port wired even for centre and manual punches, so the
    // compiler wires a dummy json asset there. `execute` must not read
    // that file when no shot needs it, or the dummy shape would become
    // a second, hidden track contract; the file below is not JSON at
    // all and the punch must still succeed.
    const dummyTrack = join(scratchDir, 'dummy-head-track.json');
    writeFileSync(dummyTrack, 'dummy: never read without a head anchor\n', 'utf8');
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'centre' }],
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(faceVideo, 'video'),
      headTrack: fileAsset(dummyTrack, 'json'),
    });

    const assets = await punchNode.execute(ctx);

    // Same centre framing as the unwired direct call: the dummy track
    // is not provenance, because it contributed nothing to the output.
    const centroid = brightCentroid(
      frameRgbBytes(assets.video.path, 0, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(centroid.x - 220)).toBeLessThanOrEqual(2);
    expect(Math.abs(centroid.y - 280)).toBeLessThanOrEqual(2);
    expect(assets.video.producedBy.inputs).toEqual(['video-key']);
  }, 180_000);

  it('throws CR-E2001 for a head anchor without a head track input', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' }],
    });
    const { ctx, tmpDir } = makeContext(params, { video: fileAsset(faceVideo, 'video') });

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3003 for a malformed head track and leaves no output behind', async () => {
    const corruptTrack = join(scratchDir, 'head-track-corrupt.json');
    writeFileSync(corruptTrack, 'this is not json', 'utf8');
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' }],
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(faceVideo, 'video'),
      headTrack: fileAsset(corruptTrack, 'json'),
    });

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3003 when the head track has no shot-start entry', async () => {
    const wrongFrameTrack = join(scratchDir, 'head-track-wrong-frame.json');
    writeFileSync(
      wrongFrameTrack,
      `${JSON.stringify({
        version: 1,
        frames: [{ frame: 30, x_share: FACE_X_SHARE, y_share: FACE_Y_SHARE }],
      })}\n`,
      'utf8',
    );
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'head' }],
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(faceVideo, 'video'),
      headTrack: fileAsset(wrongFrameTrack, 'json'),
    });

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 60_000);

  it('applies each shot zoom and anchor inside its own frame span', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [
        { startFrame: 0, endFrame: 30, zoom: 1, anchor: 'centre' },
        {
          startFrame: 30,
          endFrame: VIDEO_FRAME_COUNT,
          zoom: 2,
          anchor: { manual: { x_share: FACE_X_SHARE, y_share: FACE_Y_SHARE } },
        },
      ],
    });
    const { ctx } = makeContext(params, { video: fileAsset(faceVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(VIDEO_FRAME_COUNT);
    // Shot 1 (zoom 1, centre): the face keeps its source position.
    const firstShot = brightCentroid(
      frameRgbBytes(assets.video.path, 15, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(firstShot.x - FACE_CENTRE_X)).toBeLessThanOrEqual(2);
    expect(Math.abs(firstShot.y - FACE_CENTRE_Y)).toBeLessThanOrEqual(2);
    // Shot 2 (zoom 2, manual face anchor): the face centres.
    const secondShot = brightCentroid(
      frameRgbBytes(assets.video.path, 45, SOURCE_WIDTH, SOURCE_HEIGHT),
      SOURCE_WIDTH,
      SOURCE_HEIGHT,
    );
    expect(Math.abs(secondShot.x - SOURCE_WIDTH / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(secondShot.y - SOURCE_HEIGHT / 2)).toBeLessThanOrEqual(2);
  }, 180_000);

  it('keeps 1-frame shots at their joined positions with their own framing (finding 5)', async () => {
    // Regression: two consecutive shots are exactly one frame each
    // (29 and 30) at zoom 2 between zoom-1 neighbours. The old
    // per-branch reset + fps graph dropped frames here (58 of 60 in
    // the ffmpeg experiment behind this test); monotonic PTS from
    // the joined index before CFR enforcement must keep both frames
    // at their joined positions showing the zoomed framing
    // (centroid 220,280), never dropped or duplicated into their
    // neighbours (centroid at their source position 200,300).
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [
        { startFrame: 0, endFrame: 29, zoom: 1, anchor: 'centre' },
        { startFrame: 29, endFrame: 30, zoom: 2, anchor: 'centre' },
        { startFrame: 30, endFrame: 31, zoom: 2, anchor: 'centre' },
        { startFrame: 31, endFrame: VIDEO_FRAME_COUNT, zoom: 1, anchor: 'centre' },
      ],
    });
    const { ctx } = makeContext(params, { video: fileAsset(faceVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(VIDEO_FRAME_COUNT);
    const centroidAt = (frameNumber: number): { x: number; y: number } =>
      brightCentroid(
        frameRgbBytes(assets.video.path, frameNumber, SOURCE_WIDTH, SOURCE_HEIGHT),
        SOURCE_WIDTH,
        SOURCE_HEIGHT,
      );
    const before = centroidAt(28);
    expect(Math.abs(before.x - FACE_CENTRE_X)).toBeLessThanOrEqual(2);
    expect(Math.abs(before.y - FACE_CENTRE_Y)).toBeLessThanOrEqual(2);
    for (const singleFrame of [29, 30]) {
      const single = centroidAt(singleFrame);
      expect(Math.abs(single.x - 220)).toBeLessThanOrEqual(2);
      expect(Math.abs(single.y - 280)).toBeLessThanOrEqual(2);
    }
    const after = centroidAt(31);
    expect(Math.abs(after.x - FACE_CENTRE_X)).toBeLessThanOrEqual(2);
    expect(Math.abs(after.y - FACE_CENTRE_Y)).toBeLessThanOrEqual(2);
  }, 180_000);

  it('does not stretch a landscape source into a portrait output (finding 6)', async () => {
    // Regression: the landscape circle (160x160 px) punched into a
    // portrait 360x640 output must stay a circle (output-aspect crop
    // around the anchor), not a tall ellipse from a forced scale.
    const params = PunchParamsSchema.parse({
      outputWidth: 360,
      outputHeight: 640,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 1, anchor: 'centre' }],
    });
    const { ctx } = makeContext(params, { video: fileAsset(landscapeCircleVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    const bounds = brightBounds(frameRgbBytes(assets.video.path, 0, 360, 640), 360, 640);
    // Scaled by the same factor on both axes: width and height agree
    // within a few percent (a stretch would triple the height ratio).
    expect(Math.abs(bounds.height / bounds.width - 1)).toBeLessThanOrEqual(0.06);
  }, 180_000);

  it('concatenates shots whose scaled crops carry different SARs at story size', async () => {
    // Regression (task P3.08 fix round, finding 4): at 1080x1920 a
    // zoom-1.08 crop is 1000x1778, whose aspect differs from the
    // output, so ffmpeg's scale stamps SAR 8000:8001 on that branch
    // against 1:1 on the zoom-1 branch and concat refuses the pair.
    // The shipped story-min example declares exactly this zoom change.
    const storyVideo = join(scratchDir, 'story-size.mp4');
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
        'color=c=blue:size=1080x1920:rate=30:duration=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        storyVideo,
      ],
      'story-size source',
    );
    const params = PunchParamsSchema.parse({
      outputWidth: 1080,
      outputHeight: 1920,
      shots: [
        { startFrame: 0, endFrame: 15, zoom: 1, anchor: 'centre' },
        { startFrame: 15, endFrame: 30, zoom: 1.08, anchor: 'centre' },
      ],
    });
    const { ctx } = makeContext(params, { video: fileAsset(storyVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(30);
  }, 180_000);

  it('punches a silent video and writes no audio stream', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2, anchor: 'centre' }],
    });
    const { ctx } = makeContext(params, { video: fileAsset(silentFaceVideo, 'video') });

    const assets = await punchNode.execute(ctx);

    expect(streamCodecs(assets.video.path)).toEqual({ video: 'h264', audio: null });
  }, 180_000);

  it('throws CR-E2001 when the video input asset is missing', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
    });
    const { ctx } = makeContext(params, {});

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3002 for a corrupt video file and leaves no output behind', async () => {
    const corrupt = join(scratchDir, 'corrupt-face.mp4');
    writeFileSync(corrupt, 'this is not a video');
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
    });
    const { ctx, tmpDir } = makeContext(params, { video: fileAsset(corrupt, 'video') });

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3001 for a missing video file and leaves no output behind', async () => {
    const missing = join(scratchDir, 'does-not-exist.mp4');
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
    });
    const { ctx, tmpDir } = makeContext(params, { video: fileAsset(missing, 'video') });

    await expect(punchNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3001' },
    });
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3002 when the video rate differs from the timeline rate', async () => {
    const params = PunchParamsSchema.parse({
      outputWidth: SOURCE_WIDTH,
      outputHeight: SOURCE_HEIGHT,
      shots: [{ startFrame: 0, endFrame: VIDEO_FRAME_COUNT, zoom: 2 }],
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(mismatchedRateVideo, 'video'),
    });

    // The timeline runs at 30 fps (makeContext) and the fixture at 25 fps:
    // retiming it silently would desync the copied audio from the picture.
    const thrown = await punchNode.execute(ctx).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E3002');
      expect(thrown.finding.data).toMatchObject({ reason: 'frame-rate-mismatch' });
    }
    expect(existsSync(join(tmpDir, 'punch.mp4'))).toBe(false);
  }, 180_000);
});

describe('punch shots derived from the measured timeline (fix round, finding 6)', () => {
  it('maps blueprint zooms onto measured edges when measured differs from declared', () => {
    // Declared spans tile 0-54, 54-108, 108-219, but the measured
    // timeline clips are L01 source 12-102 and L02 source 141-234:
    // handles move both edges, so the declared tiling would refuse
    // CR-E3003 against the cut input's 183 frames.
    const planned = (id: string, inFrame: number, outFrame: number): PlannedSegment => ({
      id,
      source: 'A',
      sourcePath: 'source.mp4',
      inFrame,
      outFrame,
      inSeconds: inFrame / 30,
      outSeconds: outFrame / 30,
      inPinned: false,
      outPinned: false,
      firstOnsetSeconds: inFrame / 30,
      lastOffsetSeconds: outFrame / 30,
      windowStartFrame: inFrame,
      windowEndFrame: outFrame,
      skipBeforeFrames: 0,
      skipAfterFrames: 0,
    });
    const timeline = buildCutTimeline([planned('L01', 12, 102), planned('L02', 141, 234)], {
      num: 30,
      den: 1,
    });
    const shots = derivePunchShotsFromTimeline(
      timeline,
      [
        { segmentId: 'L01', startFrame: 0, zoom: 1 },
        { segmentId: 'L01', startFrame: 54, zoom: 1.08 },
        { segmentId: 'L02', startFrame: 132, zoom: 1 },
      ],
      { num: 30, den: 1 },
    );
    expect(shots).toEqual([
      { startFrame: 0, endFrame: 42, zoom: 1, anchor: 'centre' },
      { startFrame: 42, endFrame: 90, zoom: 1.08, anchor: 'centre' },
      { startFrame: 90, endFrame: 183, zoom: 1, anchor: 'centre' },
    ]);
  });
});

/**
 * Builds builder options whose single shot carries the given zoom, for
 * the zoom-below-1 refusal case.
 *
 * @param params - Parsed punch params.
 * @param zoom - Zoom to force into the first shot.
 * @returns Builder options with the forced zoom.
 */
function withParamsZoom(params: PunchParams, zoom: number): BuildPunchArgsOptions {
  const firstShot = (params.shots ?? [])[0];
  if (firstShot === undefined) {
    throw new Error('test bug: expected one shot');
  }
  return {
    ...builderOptions(),
    params: { ...params, shots: [{ ...firstShot, zoom }] },
  };
}
