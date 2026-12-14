import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { planCameraRows, takeIdForSegment } from '../src/camera.js';
import type { CameraSegmentInput } from '../src/camera.js';
import { MatteHeadDocumentSchema } from '../src/head-track.js';

/**
 * Real-world camera check (task P4.06, `@real`): reel 15's stored kit
 * timeline (`edit/timeline.json`), its camera block (`edit/cut.yaml`),
 * the matte head rows and takes index (`tmp/matte/`) go through the
 * real planner, and every row must match the stored kit
 * `edit/camera.json` within 1 px. This is the task's Done-when. The
 * camera block values below are cut.yaml's, quoted here because the
 * test reads the stored JSON documents, not YAML.
 */

/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** The kit timeline document beside the stored camera rows. */
const timelinePath = join(reel15Dir, 'edit/timeline.json');
/** The stored kit camera rows this test must reproduce. */
const cameraPath = join(reel15Dir, 'edit/camera.json');
/** The matte takes index mapping source seconds to head rows. */
const takesPath = join(reel15Dir, 'tmp/matte/takes.json');
/** The matte head rows in half-scale alpha pixels. */
const headPath = join(reel15Dir, 'tmp/matte/head.json');
/** Whether every reel-15 fixture is on this machine. */
const fixturesPresent =
  existsSync(timelinePath) &&
  existsSync(cameraPath) &&
  existsSync(takesPath) &&
  existsSync(headPath);

/** One stored shot row of the kit timeline document. */
const StoredShotSchema = z.looseObject({
  f0: z.number().int().nonnegative(),
  f1: z.number().int().nonnegative(),
  layout: z.string().nullable().optional(),
  zoom: z.number().nullable().optional(),
  zoom_end: z.number().nullable().optional(),
});

/** One stored segment row of the kit timeline document. */
const StoredSegmentSchema = z.looseObject({
  id: z.string().min(1),
  f0: z.number().int().nonnegative(),
  f1: z.number().int().nonnegative(),
  src_in: z.number().nonnegative(),
  shots: z.array(StoredShotSchema),
});

/** The stored kit timeline document (fps, frames, segments). */
const StoredTimelineSchema = z.looseObject({
  fps: z.number().positive(),
  frames: z.number().int().positive(),
  segments: z.array(StoredSegmentSchema).min(1),
});

/** One stored take row of the matte takes index. */
const StoredTakeSchema = z.looseObject({
  id: z.string().min(1),
  src0: z.number().nonnegative(),
  frame0: z.number().int().nonnegative(),
  frames: z.number().int().positive(),
});

/** The matte takes index document. */
const StoredTakesSchema = z.looseObject({ takes: z.array(StoredTakeSchema) });

/** One stored kit camera row. */
const StoredRowSchema = z.looseObject({
  f: z.number().int().nonnegative(),
  seg: z.string().min(1),
  line: z.string().min(1),
  layout: z.string().min(1),
  shot: z.number().int().nonnegative(),
  shot_f0: z.number().int().nonnegative(),
  zoom: z.number(),
  x0: z.number(),
  y0: z.number(),
  scale: z.number(),
  eye: z.tuple([z.number(), z.number()]),
  head_top: z.number(),
  head_cx: z.number(),
  shoulder: z.number(),
});

/** The stored kit camera document (fps, frames, rows). */
const StoredCameraSchema = z.looseObject({
  fps: z.number().positive(),
  frames: z.number().int().positive(),
  rows: z.array(StoredRowSchema).min(1),
});

describe('camera planner on reel 15 (@real)', () => {
  it.skipIf(!fixturesPresent)('matches the stored camera.json within 1 px', () => {
    const timeline = StoredTimelineSchema.parse(
      JSON.parse(readFileSync(timelinePath, 'utf8')) as unknown,
    );
    const stored = StoredCameraSchema.parse(
      JSON.parse(readFileSync(cameraPath, 'utf8')) as unknown,
    );
    const takes = StoredTakesSchema.parse(
      JSON.parse(readFileSync(takesPath, 'utf8')) as unknown,
    );
    const head = MatteHeadDocumentSchema.parse(
      JSON.parse(readFileSync(headPath, 'utf8')) as unknown,
    );
    const fps = Math.round(timeline.fps);
    const takeById = new Map(takes.takes.map((take) => [take.id, take]));
    const segments: CameraSegmentInput[] = timeline.segments.map((segment) => {
      const take = takeById.get(takeIdForSegment(segment.id));
      if (take === undefined) {
        throw new Error(`takes index has no take for segment ${segment.id}`);
      }
      return {
        id: segment.id,
        f0: segment.f0,
        f1: segment.f1,
        srcInSeconds: segment.src_in,
        shots: segment.shots.map((shot) => ({
          // The kit shot source seconds round-trip through the stored
          // reel frames: f0 was computed from them by the same rule.
          srcSeconds: segment.src_in + (shot.f0 - segment.f0) / fps,
          layout: shot.layout ?? 'S',
          zoom: shot.zoom ?? 1,
          ...(shot.zoom_end == null ? {} : { zoomEnd: shot.zoom_end }),
        })),
        headOffset: { src0Seconds: take.src0, frame0: take.frame0, frames: take.frames },
      };
    });
    const document = planCameraRows({
      rate: { num: fps, den: 1 },
      sourceWidth: 2160,
      sourceHeight: 3840,
      outputWidth: 1080,
      outputHeight: 1920,
      alphaScale: 0.5,
      // Reel 15 cut.yaml camera block, quoted.
      driftRate: 0.005,
      driftCap: 0.03,
      eyeOffset1080: 200,
      eyeX: 540,
      eyeF: { 1: 690, 1.08: 740, 1.16: 760, 1.24: 770, 1.3: 780 },
      eyeS: { 1: 990, 1.08: 1000, 1.16: 1015 },
      segments,
      headFrames: head.frames,
    });
    expect(document.frames).toBe(stored.frames);
    expect(document.rows).toHaveLength(stored.rows.length);
    for (const [index, row] of document.rows.entries()) {
      const expected = stored.rows[index];
      if (expected === undefined) {
        throw new Error(`stored camera row ${String(index)} is missing`);
      }
      expect(row.f).toBe(expected.f);
      expect(row.seg).toBe(expected.seg);
      expect(row.line).toBe(expected.line);
      expect(row.layout).toBe(expected.layout);
      expect(row.shot).toBe(expected.shot);
      expect(row.shot_f0).toBe(expected.shot_f0);
      expect(Math.abs(row.zoom - expected.zoom)).toBeLessThanOrEqual(0.00001);
      expect(Math.abs(row.scale - expected.scale)).toBeLessThanOrEqual(0.000001);
      expect(Math.abs(row.x0 - expected.x0)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.y0 - expected.y0)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.eye[0] - expected.eye[0])).toBeLessThanOrEqual(1);
      expect(Math.abs(row.eye[1] - expected.eye[1])).toBeLessThanOrEqual(1);
      expect(row.head_top).not.toBeNull();
      expect(Math.abs((row.head_top ?? 0) - expected.head_top)).toBeLessThanOrEqual(1);
      expect(row.head_cx).not.toBeNull();
      expect(Math.abs((row.head_cx ?? 0) - expected.head_cx)).toBeLessThanOrEqual(1);
      expect(row.shoulder).not.toBeNull();
      expect(Math.abs((row.shoulder ?? 0) - expected.shoulder)).toBeLessThanOrEqual(1);
    }
  });
});
