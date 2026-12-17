import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { planCameraRows, takeIdForSegment } from '../src/camera.js';
import type { CameraSegmentInput } from '../src/camera.js';
import { MatteHeadDocumentSchema } from '../src/head-track.js';

/**
 * Real-world camera check (task P4.06, `@real`): reel 15's stored kit
 * timeline (`edit/timeline.json`), its cut list (`edit/cut.yaml`:
 * camera block and segment shots in exact source seconds), the matte
 * head rows and takes index (`tmp/matte/`) go through the real
 * planner, and every row must match the stored kit
 * `edit/camera.json` within 1 px. This is the task's Done-when.
 *
 * The exact cut.yaml shot seconds matter: the stored timeline keeps
 * only rounded reel frames, and re-deriving a shot's source second
 * from them shifts one reel-15 shot's head anchor by a frame (rows
 * off by up to 9 px). The cut list lines are one-line flow maps, so
 * this test reads them with anchored regexes and validates the
 * result with zod instead of adding a YAML dependency to the
 * package for one fixture file.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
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
/** The kit cut list: camera block plus segment shots in source seconds. */
const cutPath = join(reel15Dir, 'edit/cut.yaml');
/** Whether every reel-15 fixture is on this machine. */
const fixturesPresent =
  existsSync(timelinePath) &&
  existsSync(cameraPath) &&
  existsSync(takesPath) &&
  existsSync(headPath) &&
  existsSync(cutPath);

/** One cut-list segment as read from its one-line flow map. */
const CutSegmentSchema = z.strictObject({
  id: z.string().min(1),
  srcInSeconds: z.number().nonnegative(),
  shots: z
    .array(
      z.strictObject({
        srcSeconds: z.number().nonnegative(),
        layout: z.enum(['F', 'S', 'P']),
        zoom: z.number().positive(),
      }),
    )
    .min(1),
});

/** The camera block of the cut list, as read by anchored regexes. */
const CutCameraSchema = z.strictObject({
  driftRate: z.number().nonnegative(),
  driftCap: z.number().nonnegative(),
  eyeOffset1080: z.number(),
  eyeX: z.number(),
  eyeF: z.record(z.string(), z.number()),
  eyeS: z.union([z.number(), z.record(z.string(), z.number())]),
});

/**
 * Reads one required regex capture from the cut list text.
 *
 * @param text - Cut list text.
 * @param pattern - Anchored capture pattern over the whole text.
 * @param label - What the capture holds, for the failure message.
 * @returns The captured text.
 */
function cutCapture(text: string, pattern: RegExp, label: string): string {
  const match = pattern.exec(text);
  const captured = match?.[1];
  if (captured === undefined) {
    throw new Error(`cut.yaml: no ${label} found`);
  }
  return captured;
}

/**
 * Reads a zoom-to-eye map body such as `1.00: 690, 1.08: 740`.
 *
 * @param body - Map body text between the braces.
 * @returns The numeric map.
 */
function eyeMapFrom(body: string): Record<string, number> {
  const map: Record<string, number> = {};
  for (const match of body.matchAll(/([0-9.]+)\s*:\s*([0-9.]+)/g)) {
    const key = match[1];
    if (key !== undefined) {
      map[key] = Number(match[2]);
    }
  }
  if (Object.keys(map).length === 0) {
    throw new Error('cut.yaml: empty eye map');
  }
  return map;
}

/**
 * Reads reel 15's cut list: the camera block and every segment's
 * source-time shots.
 *
 * @param text - Cut list text.
 * @returns The parsed camera block and segments keyed by id.
 */
function parseCutList(text: string): {
  camera: z.infer<typeof CutCameraSchema>;
  segmentsById: Map<string, z.infer<typeof CutSegmentSchema>>;
} {
  const eyeFText = cutCapture(text, /eye_F:\s*\{([^}]*)\}/, 'eye_F table');
  const eyeSMap = /eye_S:\s*\{([^}]*)\}/.exec(text);
  const camera = CutCameraSchema.parse({
    driftRate: Number(cutCapture(text, /drift_rate:\s*([0-9.]+)/, 'drift_rate')),
    driftCap: Number(cutCapture(text, /drift_cap:\s*([0-9.]+)/, 'drift_cap')),
    eyeOffset1080: Number(cutCapture(text, /eye_offset_1080:\s*([0-9.]+)/, 'eye_offset_1080')),
    eyeX: Number(cutCapture(text, /eye_x:\s*([0-9.]+)/, 'eye_x')),
    eyeF: eyeMapFrom(eyeFText),
    eyeS:
      eyeSMap?.[1] === undefined
        ? Number(cutCapture(text, /eye_S:\s*([0-9.]+)/, 'eye_S'))
        : eyeMapFrom(eyeSMap[1]),
  });
  const segmentsById = new Map<string, z.infer<typeof CutSegmentSchema>>();
  for (const line of text.split('\n')) {
    const match =
      /^\s*- \{id: ([^,]+), in: ([0-9.]+), out: [0-9.]+, gap: \d+, shots: \[(.*)\]\}\s*$/.exec(
        line,
      );
    if (match === null) {
      continue;
    }
    const shotsBody = match[3] ?? '';
    const shots = [...shotsBody.matchAll(/\[\s*([0-9.]+)\s*,\s*([FSP])\s*,\s*([0-9.]+)\s*\]/g)].map(
      (shotMatch) => ({
        srcSeconds: Number(shotMatch[1]),
        layout: shotMatch[2] as 'F' | 'S' | 'P',
        zoom: Number(shotMatch[3]),
      }),
    );
    const segment = CutSegmentSchema.parse({
      id: match[1] ?? '',
      srcInSeconds: Number(match[2]),
      shots,
    });
    segmentsById.set(segment.id, segment);
  }
  if (segmentsById.size === 0) {
    throw new Error('cut.yaml: no segments found');
  }
  return { camera, segmentsById };
}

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
    const takes = StoredTakesSchema.parse(JSON.parse(readFileSync(takesPath, 'utf8')) as unknown);
    const head = MatteHeadDocumentSchema.parse(
      JSON.parse(readFileSync(headPath, 'utf8')) as unknown,
    );
    const cut = parseCutList(readFileSync(cutPath, 'utf8'));
    const fps = Math.round(timeline.fps);
    const takeById = new Map(takes.takes.map((take) => [take.id, take]));
    const segments: CameraSegmentInput[] = timeline.segments.map((segment) => {
      const take = takeById.get(takeIdForSegment(segment.id));
      if (take === undefined) {
        throw new Error(`takes index has no take for segment ${segment.id}`);
      }
      const cutSegment = cut.segmentsById.get(segment.id);
      if (cutSegment === undefined) {
        throw new Error(`cut.yaml has no segment ${segment.id}`);
      }
      // Reel span from the stored timeline (the kit tiling), shot
      // source seconds and zooms from the cut list (exact, unrounded).
      return {
        id: segment.id,
        f0: segment.f0,
        f1: segment.f1,
        srcInSeconds: cutSegment.srcInSeconds,
        shots: cutSegment.shots,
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
      driftRate: cut.camera.driftRate,
      driftCap: cut.camera.driftCap,
      eyeOffset1080: cut.camera.eyeOffset1080,
      eyeX: cut.camera.eyeX,
      eyeF: cut.camera.eyeF,
      eyeS: cut.camera.eyeS,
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
