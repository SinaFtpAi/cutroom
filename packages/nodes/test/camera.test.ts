import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterAll, describe, expect, it } from 'vitest';

import {
  CAMERA_MEMORY_MB,
  CameraParamsSchema,
  createCameraNode,
  planCameraRows,
  takeIdForSegment,
} from '../src/camera.js';
import type { CameraPlanInput, CameraSegmentInput } from '../src/camera.js';
import type { MatteHeadRow } from '../src/head-track.js';

/**
 * Tests for the `camera` node kind (task P4.06): per-reel-frame camera
 * rows ported from the series kit `build.py` `camera` command. The
 * shot-change test pins the 2026-11-11 playbook lesson (every shot
 * start frame computed before any end frame leaves the first shot
 * open): rows on both sides of an in-segment shot change must carry
 * their own shot, anchor and zoom.
 */

/**
 * Constant alpha head rows: top y 500, centre x 1000, shoulder 800,
 * all in half-scale alpha pixels, so source pixels double them.
 *
 * @param count - Number of rows to make.
 * @returns The rows.
 */
function constantHead(count: number): MatteHeadRow[] {
  return Array.from({ length: count }, () => [500, 1000, 800] as MatteHeadRow);
}

/**
 * One segment starting at reel frame 0, source second 0, with its
 * head rows starting at alpha frame 0 (the identity take mapping).
 *
 * @param overrides - Segment fields to replace.
 * @returns The segment input.
 */
function segmentWith(overrides: Partial<CameraSegmentInput> = {}): CameraSegmentInput {
  return {
    id: 'L01',
    f0: 0,
    f1: 10,
    srcInSeconds: 0,
    shots: [{ srcSeconds: 0, layout: 'S', zoom: 1 }],
    headOffset: { src0Seconds: 0, frame0: 0, frames: 10 },
    ...overrides,
  };
}

/**
 * A planner input at the kit geometry: 2160x3840 source, 1080x1920
 * output, alpha at half scale, reel 15's camera block values.
 *
 * @param overrides - Input fields to replace.
 * @returns The planner input.
 */
function planWith(overrides: Partial<CameraPlanInput> = {}): CameraPlanInput {
  return {
    rate: { num: 30, den: 1 },
    sourceWidth: 2160,
    sourceHeight: 3840,
    outputWidth: 1080,
    outputHeight: 1920,
    alphaScale: 0.5,
    driftRate: 0.005,
    driftCap: 0.03,
    eyeOffset1080: 200,
    eyeX: 540,
    eyeF: { 1: 690, 1.08: 740, 1.16: 760 },
    eyeS: { 1: 990, 1.08: 1000, 1.16: 1015 },
    segments: [segmentWith()],
    headFrames: constantHead(10),
    ...overrides,
  };
}

describe('CameraParamsSchema', () => {
  it('parses the compiler camera params and fills the kit geometry defaults', () => {
    const params = CameraParamsSchema.parse({
      layouts: { F: {}, S: {} },
      drift: { rate: 0.005, cap: 0.03 },
      anchor: 'head',
    });
    expect(params.drift).toEqual({ rate: 0.005, cap: 0.03 });
    expect(params.anchor).toBe('head');
    expect(params.sourceWidth).toBe(2160);
    expect(params.sourceHeight).toBe(3840);
    expect(params.outputWidth).toBe(1080);
    expect(params.outputHeight).toBe(1920);
    expect(params.alphaScale).toBe(0.5);
    expect(params.eyeOffset1080).toBe(200);
    expect(params.eyeX).toBe(540);
    expect(params.defaultLayout).toBe('F');
    expect(params.defaultZoom).toBe(1);
  });

  it('declares the planned 1024 MB memory cap and no decoder, because rows are pure math', () => {
    expect(CAMERA_MEMORY_MB).toBe(1024);
    const { resources } = createCameraNode();
    expect(resources.memoryMb).toBe(CAMERA_MEMORY_MB);
    expect(resources).not.toHaveProperty('decoders4k');
    expect(resources).not.toHaveProperty('heavy');
  });
});

describe('takeIdForSegment', () => {
  it('strips only lowercase take suffix letters like the kit Seg.take', () => {
    expect(takeIdForSegment('L04b')).toBe('L04');
    expect(takeIdForSegment('L14Ba')).toBe('L14B');
    expect(takeIdForSegment('L17Aa')).toBe('L17A');
    // Uppercase letters stay: L01B is its own take in reel 15.
    expect(takeIdForSegment('L01B')).toBe('L01B');
    expect(takeIdForSegment('L01')).toBe('L01');
  });
});

describe('planCameraRows shot changes', () => {
  it('puts each side of an in-segment shot change in its own shot with its own anchor and zoom', () => {
    // The second shot starts at source second 5/30 (reel frame 5) and
    // the head sits 200 alpha px further right from that frame on, so
    // row 5 must anchor on the new head position, not the shot start
    // of shot 0 (the 2026-11-11 shot-start bug lesson).
    const headFrames = constantHead(10).map((row, index) =>
      index >= 5 ? ([500, 1200, 800] as MatteHeadRow) : row,
    );
    const document = planCameraRows(
      planWith({
        segments: [
          segmentWith({
            shots: [
              { srcSeconds: 0, layout: 'S', zoom: 1 },
              { srcSeconds: 5 / 30, layout: 'S', zoom: 1.08 },
            ],
          }),
        ],
        headFrames,
      }),
    );
    expect(document.frames).toBe(10);
    const row4 = document.rows[4];
    const row5 = document.rows[5];
    expect(row4).toMatchObject({ f: 4, shot: 0, shot_f0: 0, layout: 'S' });
    expect(row5).toMatchObject({ f: 5, shot: 1, shot_f0: 5, layout: 'S' });
    expect(row4?.zoom).toBeCloseTo(1 + (0.005 * 4) / 30, 5);
    expect(row5?.zoom).toBe(1.08);
    // Shot 1 anchors on the head at its own first frame (centre x
    // 1200 alpha px = 2400 source px), so its eye lands right of
    // shot 0's eye (centre x 1000 alpha px = 2000 source px).
    expect((row5?.eye[0] ?? 0) - (row4?.eye[0] ?? 0)).toBeGreaterThan(50);
    // The window stays inside the 2160-wide source on the right edge
    // (x0 clamped to sourceWidth - windowWidth = 2160 - 2000), so the
    // eye can sit past the output centre.
    expect(row5?.x0).toBe(160);
  });

  it('tiles contiguous segments with one row per reel frame', () => {
    const document = planCameraRows(
      planWith({
        segments: [
          segmentWith(),
          segmentWith({
            id: 'L02',
            f0: 10,
            f1: 13,
            srcInSeconds: 20,
            shots: [{ srcSeconds: 20, layout: 'F', zoom: 1.16 }],
            headOffset: { src0Seconds: 20, frame0: 10, frames: 3 },
          }),
        ],
        headFrames: constantHead(13),
      }),
    );
    expect(document.frames).toBe(13);
    expect(document.rows.map((row) => row.f)).toEqual(
      Array.from({ length: 13 }, (unused, index) => index),
    );
    expect(document.rows[10]).toMatchObject({ seg: 'L02', line: 'L02', shot_f0: 10 });
    // Layout F reads the eye_F table at zoom 1.16: eye y 760.
    expect(document.rows[10]?.eye[1]).toBe(760);
  });
});

describe('planCameraRows drift and zoom', () => {
  it('caps the slow drift at the preset cap', () => {
    const document = planCameraRows(
      planWith({
        segments: [
          segmentWith({
            f1: 300,
            headOffset: { src0Seconds: 0, frame0: 0, frames: 300 },
          }),
        ],
        headFrames: constantHead(300),
      }),
    );
    expect(document.rows[0]?.zoom).toBe(1);
    expect(document.rows[179]?.zoom).toBeCloseTo(1.0298333, 5);
    expect(document.rows[180]?.zoom).toBe(1.03);
    expect(document.rows[299]?.zoom).toBe(1.03);
    expect(document.rows[299]?.scale).toBeCloseTo(0.5 * 1.03, 6);
  });

  it('ramps linearly to zoomEnd on a shot that carries one instead of drifting', () => {
    const document = planCameraRows(
      planWith({
        segments: [
          segmentWith({
            shots: [{ srcSeconds: 0, layout: 'F', zoom: 1, zoomEnd: 1.2 }],
          }),
        ],
      }),
    );
    expect(document.rows[0]?.zoom).toBe(1);
    // Last frame of the 10-frame shot: zoom + (end-start) * 9/9.
    expect(document.rows[9]?.zoom).toBe(1.2);
    expect(document.rows[5]?.zoom).toBeCloseTo(1 + (0.2 * 5) / 9, 5);
  });
});

describe('planCameraRows window and eye tables', () => {
  it('lets layout S start above the source while layout F clamps y0 to the source', () => {
    const headTop = constantHead(10).map(() => [100, 1000, 800] as MatteHeadRow);
    const layoutS = planCameraRows(planWith({ headFrames: headTop }));
    // Eye source y is 100/0.5 + 200/0.5 = 600; eye out 990 at scale 0.5
    // puts y0 at 600 - 1980 = -1380, kept for S (the band sits under
    // the bench), clamped to 0 for F.
    expect(layoutS.rows[0]?.y0).toBe(-1380);
    const layoutF = planCameraRows(
      planWith({
        headFrames: headTop,
        segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'F', zoom: 1 }] })],
      }),
    );
    expect(layoutF.rows[0]?.y0).toBe(0);
    expect(layoutF.rows[0]?.eye[1]).toBe(600 * 0.5);
  });

  it('picks the nearest eye table key and the lower key on a tie', () => {
    const document = planCameraRows(
      planWith({
        eyeF: { 1: 690, 1.16: 760 },
        segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'F', zoom: 1.08 }] })],
      }),
    );
    // 1.08 is equidistant from 1.00 and 1.16; the kit takes the first.
    expect(document.rows[0]?.eye[1]).toBe(690);
  });

  it('accepts a scalar eye table for a layout', () => {
    const document = planCameraRows(planWith({ eyeS: 990 }));
    expect(document.rows[0]?.eye[1]).toBe(990);
  });
});

describe('planCameraRows person-free frames', () => {
  it('flags layout P rows person-free and keeps the F eye table', () => {
    const document = planCameraRows(
      planWith({
        segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'P', zoom: 1 }] })],
      }),
    );
    expect(document.rows[0]).toMatchObject({ layout: 'P', personFree: true });
    // P uses the F eye table (690), but the F/P window clamp at y0=0
    // moves the realised eye: (1400 - 0) * 0.5 = 700, as in the kit.
    expect(document.rows[0]?.eye[1]).toBe(700);
    expect(document.rows[0]?.head_top).not.toBeNull();
  });

  it('flags a frame whose head row measures no person and nulls its head fields', () => {
    const headFrames = constantHead(10).map((row, index) =>
      index === 3 ? ([null, null, null] as MatteHeadRow) : row,
    );
    const document = planCameraRows(planWith({ headFrames }));
    expect(document.rows[3]).toMatchObject({ personFree: true, head_top: null });
    expect(document.rows[3]?.head_cx).toBeNull();
    expect(document.rows[3]?.shoulder).toBeNull();
    expect(document.rows[2]).toMatchObject({ personFree: false });
    // The window still exists: it comes from the shot-start anchor.
    expect(document.rows[3]?.eye[1]).toBe(990);
  });
});

describe('planCameraRows refusals', () => {
  /**
   * Runs the planner and returns the finding code it threw.
   *
   * @param input - Planner input to run.
   * @returns The thrown finding code.
   */
  function codeOf(input: CameraPlanInput): string {
    try {
      planCameraRows(input);
    } catch (error) {
      expect(error).toBeInstanceOf(CutwrightError);
      return (error as CutwrightError).finding.code;
    }
    throw new Error('expected planCameraRows to throw');
  }

  it('refuses a first shot that does not start at the segment start', () => {
    expect(
      codeOf(
        planWith({
          segments: [segmentWith({ shots: [{ srcSeconds: 1 / 30, layout: 'S', zoom: 1 }] })],
        }),
      ),
    ).toBe('CR-E3502');
  });

  it('refuses segments that do not tile the reel contiguously from frame 0', () => {
    expect(
      codeOf(
        planWith({
          segments: [segmentWith(), segmentWith({ id: 'L02', f0: 11, f1: 13, srcInSeconds: 20 })],
          headFrames: constantHead(13),
        }),
      ),
    ).toBe('CR-E3502');
  });

  it('refuses when no head row exists at a shot start', () => {
    const headFrames = constantHead(10).map((row, index) =>
      index === 0 ? ([null, null, null] as MatteHeadRow) : row,
    );
    expect(codeOf(planWith({ headFrames }))).toBe('CR-E3502');
  });

  it('refuses invalid geometry, an empty eye table and a non-positive zoomEnd', () => {
    expect(codeOf(planWith({ sourceWidth: 0 }))).toBe('CR-E3502');
    expect(
      codeOf(
        planWith({
          eyeF: {},
          segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'F', zoom: 1 }] })],
        }),
      ),
    ).toBe('CR-E3502');
    expect(
      codeOf(
        planWith({
          segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'F', zoom: 1, zoomEnd: 0 }] })],
        }),
      ),
    ).toBe('CR-E3502');
  });

  it('refuses empty shots, a shot starting at the segment end and head rows out of range', () => {
    expect(codeOf(planWith({ segments: [segmentWith({ shots: [] })] }))).toBe('CR-E3502');
    expect(
      codeOf(
        planWith({
          segments: [
            segmentWith({
              shots: [
                { srcSeconds: 0, layout: 'S', zoom: 1 },
                { srcSeconds: 10 / 30, layout: 'S', zoom: 1.08 },
              ],
            }),
          ],
        }),
      ),
    ).toBe('CR-E3502');
    expect(
      codeOf(
        planWith({
          segments: [segmentWith({ headOffset: { src0Seconds: 0, frame0: 50, frames: 10 } })],
        }),
      ),
    ).toBe('CR-E3502');
  });

  it('refuses an unknown layout and a window wider than the source', () => {
    expect(
      codeOf(
        planWith({
          segments: [
            segmentWith({
              shots: [{ srcSeconds: 0, layout: 'X', zoom: 1 } as never],
            }),
          ],
        }),
      ),
    ).toBe('CR-E3502');
    // Zoom 0.4 at alpha scale 0.5 windows 5400 source px wide.
    expect(
      codeOf(
        planWith({
          segments: [segmentWith({ shots: [{ srcSeconds: 0, layout: 'F', zoom: 0.4 }] })],
        }),
      ),
    ).toBe('CR-E3502');
  });
});

/** Fake locks that never block a unit test. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

describe('cameraNode.execute', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-camera-node-'));

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Writes one timeline, head and takes document set and runs the node.
   *
   * @param options - Documents to write; takes omitted for identity mode.
   * @returns The written camera document.
   */
  async function runExecute(options: {
    timeline: unknown;
    head: unknown;
    takes?: unknown;
    params?: unknown;
  }): Promise<{ camera: Asset; document: unknown }> {
    const directory = mkdtempSync(join(root, 'run-'));
    const timelinePath = join(directory, 'timeline.json');
    const headPath = join(directory, 'head.json');
    writeFileSync(timelinePath, JSON.stringify(options.timeline), 'utf8');
    writeFileSync(headPath, JSON.stringify(options.head), 'utf8');
    const inputs: Record<string, Asset> = {
      timeline: {
        key: 'timeline-key',
        type: 'timeline',
        path: timelinePath,
        sha256: 'a'.repeat(64),
        bytes: 1,
        producedBy: { node: 'tighten', kind: 'tighten', kindVersion: '1', inputs: [] },
      },
      headTrack: {
        key: 'head-key',
        type: 'json',
        path: headPath,
        sha256: 'b'.repeat(64),
        bytes: 1,
        producedBy: { node: 'head-track', kind: 'head-track', kindVersion: '2', inputs: [] },
      },
    };
    if (options.takes !== undefined) {
      const takesPath = join(directory, 'takes.json');
      writeFileSync(takesPath, JSON.stringify(options.takes), 'utf8');
      inputs.takes = {
        key: 'takes-key',
        type: 'json',
        path: takesPath,
        sha256: 'c'.repeat(64),
        bytes: 1,
        producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
      };
    }
    const context: NodeContext<ReturnType<typeof CameraParamsSchema.parse>> = {
      params: CameraParamsSchema.parse(options.params ?? {}),
      inputs,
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
    const { camera } = await createCameraNode().execute(context);
    return { camera, document: JSON.parse(readFileSync(camera.path, 'utf8')) as unknown };
  }

  it('writes kit-shaped rows from a tighten timeline in identity head mode', async () => {
    const { camera, document } = await runExecute({
      timeline: {
        version: 1,
        rate: { num: 30, den: 1 },
        frames: 10,
        segments: [
          {
            id: 'L01',
            f0: 0,
            f1: 10,
            src_in: 0,
            src_out: 10 / 30,
            shots: [{ f0: 0, f1: 10, layout: 'S', zoom: 1 }],
          },
        ],
      },
      head: { fps: 30, width: 1080, height: 1920, frames: constantHead(10) },
    });
    expect(camera.type).toBe('json');
    expect(document).toMatchObject({ fps: 30, frames: 10 });
    const rows = (document as { rows: Record<string, unknown>[] }).rows;
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatchObject({
      f: 0,
      seg: 'L01',
      line: 'L01',
      layout: 'S',
      shot: 0,
      shot_f0: 0,
      personFree: false,
    });
  });

  it('maps head rows through the takes index when one is wired', async () => {
    // Take L01 sits at alpha frames 100..109 with src0 at second 40,
    // while the segment starts at source second 40: head row 100 is
    // the anchor, and a constant row there must surface in row 0.
    const headFrames = constantHead(110).map((row, index) =>
      index === 100 ? ([400, 1100, 700] as MatteHeadRow) : row,
    );
    const { document } = await runExecute({
      timeline: {
        version: 1,
        rate: { num: 30, den: 1 },
        frames: 10,
        segments: [
          {
            id: 'L01',
            f0: 0,
            f1: 10,
            src_in: 40,
            src_out: 40 + 10 / 30,
            shots: [{ f0: 0, f1: 10, layout: 'S', zoom: 1 }],
          },
        ],
      },
      head: { fps: 30, width: 1080, height: 1920, frames: headFrames },
      takes: { takes: [{ id: 'L01', src0: 40, frame0: 100, frames: 10 }] },
    });
    const rows = (document as { rows: { head_cx: number }[] }).rows;
    // Centre x 1100 alpha px = 2200 source px, clamped window at x0
    // 0 (window is 2160 wide at zoom 1), so head_cx is 2200 * 0.5.
    expect(rows[0]?.head_cx).toBe(1100);
  });

  /** The smallest valid tighten timeline document for execute tests. */
  const validTimeline = {
    version: 1,
    rate: { num: 30, den: 1 },
    frames: 10,
    segments: [
      {
        id: 'L01',
        f0: 0,
        f1: 10,
        src_in: 0,
        src_out: 10 / 30,
        shots: [{ f0: 0, f1: 10, layout: 'S', zoom: 1 }],
      },
    ],
  };
  /** The smallest valid matte head document for execute tests. */
  const validHead = { fps: 30, width: 1080, height: 1920, frames: constantHead(10) };

  it('reads the eye table from a preset layout when no eye param is set', async () => {
    const { document } = await runExecute({
      timeline: validTimeline,
      head: validHead,
      params: { layouts: { S: { eye: 900 } } },
    });
    const rows = (document as { rows: { eye: [number, number] }[] }).rows;
    expect(rows[0]?.eye[1]).toBe(900);
  });

  it('prefers an explicit eye param over the preset layout table', async () => {
    const { document } = await runExecute({
      timeline: validTimeline,
      head: validHead,
      params: { layouts: { S: { eye: 900 } }, eyeS: 950 },
    });
    const rows = (document as { rows: { eye: [number, number] }[] }).rows;
    expect(rows[0]?.eye[1]).toBe(950);
  });

  it('refuses a preset layout eye entry that is neither number nor zoom map', async () => {
    await expect(
      runExecute({
        timeline: validTimeline,
        head: validHead,
        params: { layouts: { S: { eye: 'low' } } },
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3502' } });
  });

  it('refuses a head track at a different rate and a takes index missing the take', async () => {
    await expect(
      runExecute({ timeline: validTimeline, head: { ...validHead, fps: 25 } }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3502' } });
    await expect(
      runExecute({
        timeline: validTimeline,
        head: validHead,
        takes: { takes: [{ id: 'L99', src0: 0, frame0: 0, frames: 10 }] },
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3502' } });
  });

  it('refuses a timeline at a different rate than the run', async () => {
    await expect(
      runExecute({
        timeline: { ...validTimeline, rate: { num: 25, den: 1 } },
        head: validHead,
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3502' } });
  });

  it('inherits the previous shot layout and zoom inside a segment for partial shots', async () => {
    // Shot 1 declares only a zoom (null layout, the architecture
    // section 3.3 example) so it keeps shot 0 layout S instead of
    // the F default; shot 2 declares only a layout so it keeps
    // shot 1 zoom 1.08 instead of the default zoom 1.
    const { document } = await runExecute({
      timeline: {
        version: 1,
        rate: { num: 30, den: 1 },
        frames: 15,
        segments: [
          {
            id: 'L01',
            f0: 0,
            f1: 15,
            src_in: 0,
            src_out: 15 / 30,
            shots: [
              { f0: 0, f1: 5, layout: 'S', zoom: 1.16 },
              { f0: 5, f1: 10, layout: null, zoom: 1.08 },
              { f0: 10, f1: 15, layout: 'F', zoom: null },
            ],
          },
        ],
      },
      head: { fps: 30, width: 1080, height: 1920, frames: constantHead(15) },
    });
    const rows = (document as { rows: { layout: string; shot: number; zoom: number }[] }).rows;
    expect(rows[5]).toMatchObject({ layout: 'S', shot: 1 });
    expect(rows[5]?.zoom).toBe(1.08);
    expect(rows[10]).toMatchObject({ layout: 'F', shot: 2 });
    expect(rows[10]?.zoom).toBe(1.08);
  });

  it('refuses a non-head anchor by name instead of silently head-anchoring', async () => {
    let caught: unknown;
    try {
      await runExecute({
        timeline: validTimeline,
        head: validHead,
        params: { anchor: 'centre' },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E3502');
      expect(caught.finding.message).toContain('"centre"');
      expect(caught.finding.data).toMatchObject({ anchor: 'centre' });
    }
  });

  it('refuses a head track whose size disagrees with source times alpha scale', async () => {
    // Expected head size is 2160x3840 source at alpha scale 0.5, so
    // 1080x1920; a 720-wide head document would silently mis-scale
    // every row by 1080/720 if it were accepted.
    let caught: unknown;
    try {
      await runExecute({
        timeline: validTimeline,
        head: { ...validHead, width: 720 },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E3502');
      expect(caught.finding.message).toContain('720x1920');
      expect(caught.finding.message).toContain('1080x1920');
      expect(caught.finding.data).toMatchObject({
        headWidth: 720,
        expectedHeadWidth: 1080,
        headHeight: 1920,
        expectedHeadHeight: 1920,
      });
    }
    await expect(
      runExecute({ timeline: validTimeline, head: { ...validHead, height: 960 } }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3502' } });
  });

  it('refuses a missing timeline input', async () => {
    const directory = mkdtempSync(join(root, 'run-'));
    const context: NodeContext<ReturnType<typeof CameraParamsSchema.parse>> = {
      params: CameraParamsSchema.parse({}),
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
    await expect(createCameraNode().execute(context)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });
});
