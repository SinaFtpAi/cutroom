import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PunchHeadTrackFrame } from '../src/punch.js';
import {
  REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
  REFRAME_DEFAULT_SMOOTHING_RADIUS_FRAMES,
  ReframeParamsSchema,
  ReframeWindowsDocumentSchema,
  createReframeNode,
  denseSmoothedFacePoints,
  planReframeWindows,
} from '../src/reframe.js';
import type { ReframeParams, ReframePreset } from '../src/reframe.js';

/**
 * Tests for the `reframe` node kind (task P4.09): per-preset crop
 * windows from the smoothed head track, the deadband that holds a
 * window still while the face stays in the safe area, the right-hand
 * button column, and CR-W3601 when keeping the face clear is
 * impossible on a frame.
 */

/**
 * One head-track entry at a share position.
 *
 * @param frame - Timeline frame number.
 * @param xShare - Head centre share of the source width.
 * @param yShare - Head top share of the source height.
 * @returns The track entry.
 */
function trackPoint(frame: number, xShare: number, yShare: number): PunchHeadTrackFrame {
  return { frame, x_share: xShare, y_share: yShare };
}

/** The feed 4:5 preset at the 1080 delivery width. */
const FEED45: ReframePreset = {
  id: 'feed45',
  width: 1080,
  height: 1350,
  buttonColumnShare: REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
};

/** The feed 3:4 preset at the 1080 delivery width. */
const FEED34: ReframePreset = {
  id: 'feed34',
  width: 1080,
  height: 1440,
  buttonColumnShare: REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
};

/**
 * Plans windows for a 1080x1920 source unless overridden.
 *
 * @param overrides - Fields to replace in the default plan input.
 * @returns The reframe plan (document plus findings).
 */
function planVertical(
  overrides: {
    frames?: readonly PunchHeadTrackFrame[];
    totalFrames?: number;
    presets?: readonly ReframePreset[];
    smoothingRadiusFrames?: number;
  } = {},
): ReturnType<typeof planReframeWindows> {
  return planReframeWindows({
    sourceWidth: 1080,
    sourceHeight: 1920,
    totalFrames: overrides.totalFrames ?? 21,
    headTrack: { version: 1, frames: [...(overrides.frames ?? [trackPoint(0, 0.5, 0.25)])] },
    presets: overrides.presets ?? [FEED45, FEED34],
    smoothingRadiusFrames: overrides.smoothingRadiusFrames ?? 0,
  });
}

describe('ReframeParamsSchema', () => {
  it('defaults to the feed 4:5 and 3:4 presets and the standard smoothing', () => {
    const params = ReframeParamsSchema.parse({});
    expect(params.smoothingRadiusFrames).toBe(REFRAME_DEFAULT_SMOOTHING_RADIUS_FRAMES);
    expect(params.presets).toHaveLength(2);
    expect(params.presets[0]).toMatchObject({ id: 'feed45', width: 1080, height: 1350 });
    expect(params.presets[1]).toMatchObject({ id: 'feed34', width: 1080, height: 1440 });
    expect(params.presets[0]?.buttonColumnShare).toBe(REFRAME_DEFAULT_BUTTON_COLUMN_SHARE);
  });

  it('refuses an empty preset list and an over-wide button column', () => {
    expect(() => ReframeParamsSchema.parse({ presets: [] })).toThrow();
    expect(() =>
      ReframeParamsSchema.parse({
        presets: [{ id: 'x', width: 100, height: 100, buttonColumnShare: 0.95 }],
      }),
    ).toThrow();
    // 0.85 is above the 0.8 cap: there the button column's left edge
    // (0.15 of the crop) sits left of the 0.2 safe-left edge, so the
    // deadband inverts and the window would alternate between edges.
    expect(() =>
      ReframeParamsSchema.parse({
        presets: [{ id: 'x', width: 100, height: 100, buttonColumnShare: 0.85 }],
      }),
    ).toThrow();
    expect(
      ReframeParamsSchema.parse({
        presets: [{ id: 'x', width: 100, height: 100, buttonColumnShare: 0.8 }],
      }).presets,
    ).toHaveLength(1);
  });
});

describe('planReframeWindows crop sizes', () => {
  it('crops a 1080x1920 source to 1080x1350 for 4:5 and 1080x1440 for 3:4', () => {
    const plan = planVertical();
    expect(plan.document.presets[0]?.cropWidth).toBe(1080);
    expect(plan.document.presets[0]?.cropHeight).toBe(1350);
    expect(plan.document.presets[1]?.cropWidth).toBe(1080);
    expect(plan.document.presets[1]?.cropHeight).toBe(1440);
    for (const preset of plan.document.presets) {
      expect(preset.frames).toHaveLength(21);
      for (const window of preset.frames) {
        // Even origins and sizes: the geometry ffmpeg's subsampled
        // crop actually uses (the punch contract).
        expect(window.x % 2).toBe(0);
        expect(window.y % 2).toBe(0);
        expect(window.width % 2).toBe(0);
        expect(window.height % 2).toBe(0);
      }
    }
    expect(plan.findings).toEqual([]);
  });
});

describe('planReframeWindows keeps the face inside and clear of the buttons', () => {
  it('keeps a moving face inside both crops and left of the button column on every frame', () => {
    const frames = [
      trackPoint(0, 0.5, 0.25),
      trackPoint(10, 0.55, 0.27),
      trackPoint(20, 0.45, 0.3),
    ];
    const plan = planVertical({ frames });
    expect(plan.findings).toEqual([]);
    // The dense points the plan placed windows from (radius 0, so the
    // smoothed track is the interpolated track itself).
    const points = denseSmoothedFacePoints(frames, 21, 0);
    for (const preset of plan.document.presets) {
      const rightLimitPx = (1 - REFRAME_DEFAULT_BUTTON_COLUMN_SHARE) * preset.cropWidth;
      for (const point of points) {
        const window = preset.frames[point.frame];
        expect(window).toBeDefined();
        if (window === undefined) {
          continue;
        }
        const faceXPx = point.xShare * 1080;
        const faceYPx = point.yShare * 1920;
        expect(faceXPx).toBeGreaterThanOrEqual(window.x);
        expect(faceXPx).toBeLessThan(window.x + window.width);
        expect(faceYPx).toBeGreaterThanOrEqual(window.y);
        expect(faceYPx).toBeLessThan(window.y + window.height);
        expect(faceXPx - window.x).toBeLessThanOrEqual(rightLimitPx);
      }
    }
  });

  it('holds the window still while the face stays in the safe area, then follows it out', () => {
    // A 1920x1080 landscape source cropped to a tall 9:16 window can
    // slide horizontally, unlike the full-width vertical crops above.
    const tall: ReframePreset = {
      id: 'tall',
      width: 1080,
      height: 1920,
      buttonColumnShare: REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
    };
    const frames = [trackPoint(0, 0.2, 0.3), trackPoint(10, 0.3, 0.3), trackPoint(20, 0.5, 0.3)];
    const plan = planReframeWindows({
      sourceWidth: 1920,
      sourceHeight: 1080,
      totalFrames: 21,
      headTrack: { version: 1, frames },
      presets: [tall],
      smoothingRadiusFrames: 0,
    });
    const windows = plan.document.presets[0]?.frames ?? [];
    expect(windows).toHaveLength(21);
    // Frames 0-10: the face stays in the safe area, so the deadband
    // holds the window exactly where frame 0 put it.
    expect(windows[10]?.x).toBe(windows[0]?.x);
    expect(windows[10]?.y).toBe(windows[0]?.y);
    // By frame 20 the face has left the safe area and the window has
    // followed it right, still keeping the face inside the crop.
    const lastWindow = windows[20];
    expect(lastWindow).toBeDefined();
    if (lastWindow !== undefined) {
      expect(lastWindow.x).toBeGreaterThan(windows[0]?.x ?? 0);
      expect(0.5 * 1920).toBeGreaterThanOrEqual(lastWindow.x);
      expect(0.5 * 1920).toBeLessThan(lastWindow.x + lastWindow.width);
    }
    expect(plan.findings).toEqual([]);
  });

  it('does not oscillate for a static face at the largest share the planner accepts', () => {
    // A 1000 px square crop in a 2000x1000 source leaves 1000 px of
    // horizontal slack, where an inverted deadband would alternate
    // the window between its edges every frame. Share 0.7979 leaves a
    // 2.1 px deadband (safe right 202.1 px, safe left 200 px), just
    // above the 2 px even-snap quantum; the schema cap of 0.8 would
    // leave 0 px and the planner refuses it (see the validation
    // suite below).
    const wideSquare: ReframePreset = {
      id: 'square',
      width: 1000,
      height: 1000,
      buttonColumnShare: 0.7979,
    };
    const plan = planReframeWindows({
      sourceWidth: 2000,
      sourceHeight: 1000,
      totalFrames: 9,
      headTrack: { version: 1, frames: [trackPoint(0, 0.5, 0.5)] },
      presets: [wideSquare],
      smoothingRadiusFrames: 0,
    });
    const windows = plan.document.presets[0]?.frames ?? [];
    expect(windows).toHaveLength(9);
    expect(new Set(windows.map((window) => window.x)).size).toBe(1);
    expect(new Set(windows.map((window) => window.y)).size).toBe(1);
    // The face (1000 px) rests at offset 202 px inside the window:
    // origin 798 is the even snap of 1000 - 202.1, inside the deadband.
    expect(windows[0]).toMatchObject({ x: 798, y: 0, width: 1000, height: 1000 });
    expect(plan.findings).toEqual([]);
  });
});

describe('planReframeWindows impossible frames', () => {
  it('reports CR-W3601 with the frames when a face sits in the button column of a full-width crop', () => {
    const plan = planVertical({
      frames: [trackPoint(0, 0.95, 0.3)],
      totalFrames: 3,
      presets: [FEED45],
    });
    expect(plan.findings).toHaveLength(1);
    const crW3601 = plan.findings[0];
    expect(crW3601?.code).toBe('CR-W3601');
    expect(crW3601?.severity).toBe('warning');
    expect(crW3601?.data).toMatchObject({ presetId: 'feed45', reason: 'button-column' });
    expect(crW3601?.data?.frames).toEqual([0, 1, 2]);
    // A best-effort full-width window is still emitted for every frame.
    expect(plan.document.presets[0]?.frames).toHaveLength(3);
    expect(plan.document.presets[0]?.frames[0]?.x).toBe(0);
  });

  it('reports CR-W3601 outside-safe-area when the face stays at the top source edge', () => {
    // y_share 0.01 of 1920 px is 19.2 px, above the 0.1 safe-top share
    // of the 1350 px tall crop (135 px): no clamped window can lift
    // the point into the safe band, so every frame is impossible for
    // the outside-safe-area reason, not the button column.
    const plan = planVertical({
      frames: [trackPoint(0, 0.5, 0.01)],
      totalFrames: 3,
      presets: [FEED45],
    });
    expect(plan.findings).toHaveLength(1);
    const crW3601 = plan.findings[0];
    expect(crW3601?.code).toBe('CR-W3601');
    expect(crW3601?.severity).toBe('warning');
    expect(crW3601?.data).toMatchObject({
      presetId: 'feed45',
      reason: 'outside-safe-area',
      frameCount: 3,
    });
    expect(crW3601?.data?.frames).toEqual([0, 1, 2]);
    expect(crW3601?.message).toContain('cannot keep the face inside the safe area of the crop');
    expect(crW3601?.hint).toContain('Move the speaker toward the centre of the frame');
    expect(crW3601?.location?.frame).toBe(0);
    // A best-effort window pinned at the top source edge is still
    // emitted for every frame.
    expect(plan.document.presets[0]?.frames).toHaveLength(3);
    for (const window of plan.document.presets[0]?.frames ?? []) {
      expect(window).toMatchObject({ x: 0, y: 0, width: 1080, height: 1350 });
    }
  });

  it('reports CR-W3601 head-not-tracked with centred windows when the track is empty', () => {
    const plan = planVertical({ frames: [], totalFrames: 3, presets: [FEED45] });
    expect(plan.findings).toHaveLength(1);
    expect(plan.findings[0]?.code).toBe('CR-W3601');
    expect(plan.findings[0]?.data).toMatchObject({
      presetId: 'feed45',
      reason: 'head-not-tracked',
    });
    expect(plan.findings[0]?.data?.frames).toEqual([0, 1, 2]);
    // Centred on the source: a 1350 px tall window in 1920 px starts
    // at (1920-1350)/2 = 285, snapped down to even 284 (the punch snap).
    expect(plan.document.presets[0]?.frames[0]).toMatchObject({
      x: 0,
      y: 284,
      width: 1080,
      height: 1350,
    });
  });
});

describe('denseSmoothedFacePoints', () => {
  it('holds the first and last entries and interpolates between them', () => {
    const points = denseSmoothedFacePoints(
      [trackPoint(10, 0.2, 0.4), trackPoint(20, 0.8, 0.4)],
      31,
      0,
    );
    expect(points).toHaveLength(31);
    expect(points[0]).toEqual({ frame: 0, xShare: 0.2, yShare: 0.4 });
    expect(points[15]?.xShare).toBeCloseTo(0.5, 10);
    expect(points[30]?.xShare).toBe(0.8);
  });

  it('averages a one-frame spike toward its neighbours when smoothing', () => {
    const frames = [trackPoint(0, 0.5, 0.3), trackPoint(2, 0.9, 0.3), trackPoint(4, 0.5, 0.3)];
    const unsmoothed = denseSmoothedFacePoints(frames, 5, 0);
    expect(unsmoothed[2]?.xShare).toBe(0.9);
    const smoothed = denseSmoothedFacePoints(frames, 5, 1);
    // Radius 1 at frame 2 averages frames 1-3: (0.7 + 0.9 + 0.7) / 3.
    expect(smoothed[2]?.xShare).toBeCloseTo(2.3 / 3, 10);
  });

  it('returns no points for an empty track', () => {
    expect(denseSmoothedFacePoints([], 5, 3)).toEqual([]);
  });
});

describe('planReframeWindows input validation', () => {
  /**
   * Runs the plan and returns the thrown finding code, or null.
   *
   * @param run - The throwing call.
   * @returns The finding code, or null when nothing was thrown.
   */
  function thrownCode(run: () => unknown): string | null {
    try {
      run();
      return null;
    } catch (error) {
      if (error instanceof CutwrightError) {
        return error.finding.code;
      }
      throw error;
    }
  }

  it('throws CR-E3601 for duplicate preset ids, a zero source side and zero frames', () => {
    expect(thrownCode(() => planVertical({ presets: [FEED45, FEED45] }))).toBe('CR-E3601');
    expect(
      thrownCode(() =>
        planReframeWindows({
          sourceWidth: 0,
          sourceHeight: 1920,
          totalFrames: 3,
          headTrack: { version: 1, frames: [] },
          presets: [FEED45],
          smoothingRadiusFrames: 0,
        }),
      ),
    ).toBe('CR-E3601');
    expect(thrownCode(() => planVertical({ totalFrames: 0 }))).toBe('CR-E3601');
  });

  it('throws CR-E3601 for an over-wide button column, duplicate track frames and a share above 1', () => {
    expect(
      thrownCode(() => planVertical({ presets: [{ ...FEED45, buttonColumnShare: 0.95 }] })),
    ).toBe('CR-E3601');
    // 0.85 inverts the deadband (safe right 0.15 of the crop sits left
    // of safe left 0.2), so the planner refuses it before any window
    // can alternate between the two edges.
    expect(
      thrownCode(() => planVertical({ presets: [{ ...FEED45, buttonColumnShare: 0.85 }] })),
    ).toBe('CR-E3601');
    expect(
      thrownCode(() =>
        planVertical({ frames: [trackPoint(0, 0.5, 0.3), trackPoint(0, 0.6, 0.3)] }),
      ),
    ).toBe('CR-E3601');
    expect(thrownCode(() => planVertical({ frames: [trackPoint(0, 1.2, 0.3)] }))).toBe('CR-E3601');
  });

  it('throws CR-E3601 when the safe deadband is below the 2 px even snap', () => {
    // On the 1080 px wide feed45 crop, share 0.799 leaves a 1.08 px
    // deadband (safe right minus safe left) and the schema cap 0.8
    // leaves 0 px: both are below the even-snap quantum, so no snapped
    // origin can rest inside the interval on consecutive frames.
    for (const buttonColumnShare of [0.799, 0.8]) {
      expect(thrownCode(() => planVertical({ presets: [{ ...FEED45, buttonColumnShare }] }))).toBe(
        'CR-E3601',
      );
    }
  });
});

/** Fake locks that never block a unit test. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

describe('reframeNode.execute', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-reframe-node-'));
  const videoPath = join(root, 'video.mp4');

  beforeAll(() => {
    const result = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=white:size=96x64:rate=30',
        '-frames:v',
        '3',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        videoPath,
      ],
      { encoding: 'utf8' },
    );
    if (result.status !== 0) {
      throw new Error(`ffmpeg could not make the video fixture: ${result.stderr}`);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Runs one reframe execute with a written head-track file.
   *
   * @param trackFrames - Entries of the fake head track document.
   * @param params - Parsed node params.
   * @returns The stamped asset type, the parsed windows document and
   *   every finding the node reported.
   */
  async function runWithTrack(
    trackFrames: PunchHeadTrackFrame[],
    params: ReframeParams,
  ): Promise<{ assetType: string; findings: Finding[]; document: unknown }> {
    const directory = mkdtempSync(join(root, 'run-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const headTrackPath = join(directory, 'head-track.json');
    writeFileSync(headTrackPath, JSON.stringify({ version: 1, frames: trackFrames }), 'utf8');
    const assetFor = (key: string, type: Asset['type'], path: string): Asset => ({
      key,
      type,
      path,
      sha256: 'c'.repeat(64),
      bytes: 1,
      producedBy: { node: 'fixture', kind: 'fixture', kindVersion: '1', inputs: [] },
    });
    const findings: Finding[] = [];
    const context: NodeContext<ReframeParams> = {
      params,
      inputs: {
        video: assetFor('video-key', 'video', videoPath),
        headTrack: assetFor('head-track-key', 'json', headTrackPath),
      },
      tmpDir: directory,
      outDir: join(directory, 'out'),
      rate: { num: 30, den: 1 },
      log: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      signal: new AbortController().signal,
      findings: {
        add: (item) => {
          findings.push(item);
        },
      },
      locks: fakeLocks,
    };
    const { windows } = await createReframeNode().execute(context);
    return {
      assetType: windows.type,
      findings,
      document: JSON.parse(readFileSync(windows.path, 'utf8')) as unknown,
    };
  }

  const smallParams: ReframeParams = ReframeParamsSchema.parse({
    presets: [{ id: 'feed45', width: 1080, height: 1350 }],
    smoothingRadiusFrames: 0,
  });

  it('stamps per-frame windows that contain the tracked face', async () => {
    const { assetType, findings, document } = await runWithTrack(
      [trackPoint(0, 0.5, 0.25), trackPoint(1, 0.5, 0.25), trackPoint(2, 0.5, 0.25)],
      smallParams,
    );
    expect(assetType).toBe('json');
    // The probe may add an info finding for the untagged fixture; the
    // reframe itself must report no warning or error.
    expect(findings.filter((item) => item.severity !== 'info')).toEqual([]);
    const parsed = ReframeWindowsDocumentSchema.parse(document);
    expect(parsed.source).toEqual({ width: 96, height: 64 });
    const presetWindows = parsed.presets[0];
    expect(presetWindows?.frames).toHaveLength(3);
    for (const window of presetWindows?.frames ?? []) {
      // The face point (48 px, 16 px) sits inside every window.
      expect(48).toBeGreaterThanOrEqual(window.x);
      expect(48).toBeLessThan(window.x + window.width);
      expect(16).toBeGreaterThanOrEqual(window.y);
      expect(16).toBeLessThan(window.y + window.height);
    }
  });

  it('forwards CR-W3601 to the finding sink when the face is in the button column', async () => {
    const { findings } = await runWithTrack([trackPoint(0, 0.95, 0.25)], smallParams);
    const warnings = findings.filter((item) => item.code === 'CR-W3601');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data?.frames).toEqual([0, 1, 2]);
  });

  it('refuses to run without a head track input', async () => {
    const node = createReframeNode();
    const directory = mkdtempSync(join(root, 'run-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const context: NodeContext<ReframeParams> = {
      params: smallParams,
      inputs: {},
      tmpDir: directory,
      outDir: join(directory, 'out'),
      rate: { num: 30, den: 1 },
      log: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      signal: new AbortController().signal,
      findings: { add: () => undefined },
      locks: fakeLocks,
    };
    let caught: unknown = null;
    try {
      await node.execute(context);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E2001');
  });
});
