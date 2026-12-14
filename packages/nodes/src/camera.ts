import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { z } from 'zod';

import { MatteHeadDocumentSchema } from './head-track.js';
import type { MatteHeadRow } from './head-track.js';
import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `camera` node kind (task P4.06, feature F-35): one camera row
 * per reel frame, ported from the Studio series kit `build.py`
 * `camera` command. For every frame the row names its segment,
 * layout (`F`, `S` or `P`), shot and shot start, the drifted zoom,
 * the source window (`x0`, `y0`, `scale`) that maps output pixels to
 * source pixels, the eye anchor in output pixels, and the head
 * position and shoulder width in output pixels, so the base node
 * (P4.07) warps the footage with one row per frame and graphics can
 * follow the head without re-deriving the framing.
 *
 * The pure planner ({@link planCameraRows}) owns every frame
 * decision; `execute` only reads the tighten timeline and the matte
 * head document, maps them onto planner segments, and writes
 * `camera.json` in the kit document shape (`{fps, frames, rows}`).
 *
 * Shot starts follow the 2026-11-11 playbook lesson: every shot's
 * start frame is computed before any end frame, because computing
 * them in one loop once left the first shot's end at 0 and silently
 * skipped every layout switch and punch inside a take. Layout `P`
 * (paper, 2026-11-27) frames like `F` but its rows are flagged
 * `personFree`, because the paper sheet covers the person in the
 * base render; a frame whose head row measures nobody is flagged
 * the same way and carries null head fields instead of invented
 * numbers.
 */

/**
 * Memory cap for one camera run, in megabytes: the planner reads two
 * JSON documents and writes one, with no media decode, so it stays
 * inside the compiler's planned 1024 MB camera budget and declares
 * no 4K decoder and no heavy lock (constitution C9).
 */
export const CAMERA_MEMORY_MB = 1024;

/** Version of this node kind; bumped when its output can change. */
const CAMERA_NODE_VERSION = '1' as const;

/**
 * Kit default `eye_F` table (reel 15 `cut.yaml` camera block): output
 * eye y per zoom for layouts `F` and `P`. Used only when neither the
 * params nor a preset layout supplies a table.
 */
export const CAMERA_DEFAULT_EYE_F: Record<string, number> = {
  '1': 690,
  '1.08': 740,
  '1.16': 760,
  '1.24': 770,
  '1.3': 780,
};

/**
 * Kit default `eye_S` table (reel 15 `cut.yaml` camera block): output
 * eye y per zoom for layout `S`, where the face sits lower under the
 * top band. Used only when neither the params nor a preset layout
 * supplies a table.
 */
export const CAMERA_DEFAULT_EYE_S: Record<string, number> = {
  '1': 990,
  '1.08': 1000,
  '1.16': 1015,
};

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * One preset eye table: either the eye y for every zoom (a scalar, as
 * reel 06's `eye_S: 990`) or a zoom-to-eye-y map whose nearest key
 * wins (the kit lookup).
 */
export const CameraEyeTableSchema = z.union([z.number(), z.record(z.string(), z.number())]);

/**
 * Parsed preset eye table.
 */
export type CameraEyeTable = z.infer<typeof CameraEyeTableSchema>;

/**
 * Params of the `camera` node kind. The surface starts from the
 * compiler's camera params (`layouts`, `drift`, `anchor`) and adds
 * the kit geometry the planner needs: source and output sizes, the
 * alpha scale between the head document and the source, the eye
 * offset below the head top at alpha width, the eye x, and the eye
 * tables. An eye table resolves in this order: the explicit `eyeF` /
 * `eyeS` param, then a preset layout's `eye` entry under `layouts`,
 * then the kit defaults above. Inside one segment a shot inherits
 * the previous shot's layout and zoom when its own row carries null
 * there (the architecture section 3.3 zoom-only second shot);
 * `defaultLayout` / `defaultZoom` fill only a first shot that
 * declared neither.
 */
export const CameraParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  layouts: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  drift: z
    .strictObject({
      rate: z.number().nonnegative().default(0.005),
      cap: z.number().nonnegative().default(0.03),
    })
    .default({ rate: 0.005, cap: 0.03 }),
  anchor: z.string().trim().min(1).default('head'),
  sourceWidth: z.number().int().positive().default(2160),
  sourceHeight: z.number().int().positive().default(3840),
  outputWidth: z.number().int().positive().default(1080),
  outputHeight: z.number().int().positive().default(1920),
  alphaScale: z.number().positive().default(0.5),
  eyeOffset1080: z.number().default(200),
  eyeX: z.number().default(540),
  eyeF: CameraEyeTableSchema.optional(),
  eyeS: CameraEyeTableSchema.optional(),
  defaultLayout: z.enum(['F', 'S', 'P']).default('F'),
  defaultZoom: z.number().positive().default(1),
});

/**
 * Parsed params of the `camera` node kind.
 */
export type CameraParams = z.infer<typeof CameraParamsSchema>;

/**
 * One camera layout id: `F` full frame, `S` split layout with the
 * face under the top band, `P` paper sheet over the full frame.
 */
export type CameraLayout = 'F' | 'S' | 'P';

/**
 * Where one segment's take sits inside the concatenated head rows:
 * the source second its first head row was cut at (`src0`), the
 * alpha frame that row starts at (`frame0`), and how many rows the
 * take holds. This is the kit `takes.json` index entry, and it is
 * what maps a source second to a head row.
 */
export interface CameraHeadOffset {
  /** Source second the take's first head row was cut at. */
  src0Seconds: number;
  /** Alpha frame index of the take's first head row. */
  frame0: number;
  /** Head rows the take holds. */
  frames: number;
}

/**
 * One declared shot of a planner segment, in source seconds: the
 * second the shot starts (its first shot starts at the segment
 * start), its layout and zoom, and an optional `zoomEnd` that ramps
 * the zoom linearly to the shot's last frame instead of drifting
 * (the kit `zoom_end`, used by loop shots).
 */
export interface CameraShotInput {
  /** Shot start in source seconds. */
  srcSeconds: number;
  /** Camera layout of the shot. */
  layout: CameraLayout;
  /** Shot zoom; the drift adds to it per frame. */
  zoom: number;
  /** Zoom on the shot's last frame; absent keeps the drift rule. */
  zoomEnd?: number | undefined;
}

/**
 * One segment of the pure planner: its reel frame span, its source
 * start second, its declared shots in source seconds, and where its
 * take sits in the head rows.
 */
export interface CameraSegmentInput {
  /** Segment id, such as `L01B`. */
  id: string;
  /** Spoken line id; defaults to the kit take id of the segment. */
  line?: string | undefined;
  /** First reel frame of the segment. */
  f0: number;
  /** End reel frame of the segment (exclusive). */
  f1: number;
  /** Segment start in source seconds. */
  srcInSeconds: number;
  /** Declared shots in source-second order; the first starts here. */
  shots: readonly CameraShotInput[];
  /** Where the segment's take sits in the concatenated head rows. */
  headOffset: CameraHeadOffset;
}

/**
 * Options of {@link planCameraRows}: the frame rate, the source and
 * output geometry, the alpha-to-source scale, the drift rule, the
 * eye anchor settings and tables, the segments, and the matte head
 * rows in alpha pixels (`[top_y, center_x, shoulder_w]`, nulls when
 * nobody is measured, the matte producer's row shape).
 */
export interface CameraPlanInput {
  /** Timeline frame rate every frame count is read at. */
  rate: Rate;
  /** Full-resolution source width in pixels. */
  sourceWidth: number;
  /** Full-resolution source height in pixels. */
  sourceHeight: number;
  /** Output width in pixels. */
  outputWidth: number;
  /** Output height in pixels. */
  outputHeight: number;
  /** Alpha pixels per source pixel (0.5 in the kit: head at half scale). */
  alphaScale: number;
  /** Drift zoom added per second inside a shot. */
  driftRate: number;
  /** Maximum drift zoom added inside a shot. */
  driftCap: number;
  /** Eye offset below the head top, in alpha pixels at 1080 wide. */
  eyeOffset1080: number;
  /** Output x the eye anchor sits on, in output pixels. */
  eyeX: number;
  /** Eye table for layouts `F` and `P`. */
  eyeF: CameraEyeTable;
  /** Eye table for layout `S`. */
  eyeS: CameraEyeTable;
  /** Segments tiling the reel contiguously from frame 0. */
  segments: readonly CameraSegmentInput[];
  /** Matte head rows in alpha pixels, concatenated over takes. */
  headFrames: readonly MatteHeadRow[];
}

/**
 * One per-frame camera row of `camera.json`, in the kit row shape
 * plus `personFree`. Head fields are null on a frame whose head row
 * measured nobody; `eye` always comes from the shot-start anchor.
 */
export interface CameraRow {
  /** Reel frame number. */
  f: number;
  /** Segment id owning the frame. */
  seg: string;
  /** Spoken line id of the segment. */
  line: string;
  /** Layout of the shot owning the frame. */
  layout: CameraLayout;
  /** Index of the shot inside its segment. */
  shot: number;
  /** First reel frame of the shot. */
  shot_f0: number;
  /** Drifted zoom at this frame, rounded to 5 decimals like the kit. */
  zoom: number;
  /** Left edge of the source window, in source pixels. */
  x0: number;
  /** Top edge of the source window, in source pixels. */
  y0: number;
  /** Scale from source pixels to output pixels. */
  scale: number;
  /** Eye anchor in output pixels, `[x, y]`. */
  eye: [number, number];
  /** Head top in output pixels, or null when nobody is measured. */
  head_top: number | null;
  /** Head centre x in output pixels, or null when nobody is measured. */
  head_cx: number | null;
  /** Shoulder width in output pixels, or null when nobody is measured. */
  shoulder: number | null;
  /** True on layout `P` frames and frames with no measured person. */
  personFree: boolean;
}

/**
 * The `camera.json` document this node writes and the base node
 * reads: the kit shape of fps, total frames and one row per frame.
 */
export interface CameraDocument {
  /** Timeline frame rate as a plain number (30 for 30/1). */
  fps: number;
  /** Total reel frames, one row each. */
  frames: number;
  /** Camera rows in reel order. */
  rows: CameraRow[];
}

/** One camera row at the JSON boundary, as written by this node. */
export const CameraRowSchema = z.strictObject({
  f: z.number().int().nonnegative(),
  seg: z.string().min(1),
  line: z.string().min(1),
  layout: z.enum(['F', 'S', 'P']),
  shot: z.number().int().nonnegative(),
  shot_f0: z.number().int().nonnegative(),
  zoom: z.number(),
  x0: z.number(),
  y0: z.number(),
  scale: z.number(),
  eye: z.tuple([z.number(), z.number()]),
  head_top: z.number().nullable(),
  head_cx: z.number().nullable(),
  shoulder: z.number().nullable(),
  personFree: z.boolean(),
});

/** The `camera.json` document at the JSON boundary. */
export const CameraDocumentSchema = z.strictObject({
  fps: z.number().positive(),
  frames: z.number().int().nonnegative(),
  rows: z.array(CameraRowSchema),
});

/**
 * Builds a registered error for one camera failure.
 *
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function cameraFailure(message: string, hint: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding('CR-E3502', { message, hint, data }));
}

/**
 * Rounds to a fixed decimal count like the kit `round()` calls, so
 * documents stay byte-stable for identical inputs (C3). Negative
 * zero folds to zero so a clamped window never serialises as `-0`.
 *
 * @param value - Number to round.
 * @param decimals - Decimal places in the kit row shape.
 * @returns The rounded number.
 */
function roundTo(value: number, decimals: number): number {
  const rounded = Number(value.toFixed(decimals));
  return rounded === 0 ? 0 : rounded;
}

/**
 * The take id a segment id belongs to, by the kit rule: strip the
 * lowercase take suffix letters (`a` to `h`) the edit spec adds for
 * split lines, keeping uppercase (`L14Ba` is take `L14B`, `L01B` is
 * its own take).
 *
 * @param segmentId - Segment id as written in the edit.
 * @returns The take id the segment's head rows are indexed under.
 */
export function takeIdForSegment(segmentId: string): string {
  const stripped = segmentId.replace(/[a-h]+$/, '');
  return stripped === '' ? segmentId : stripped;
}

/**
 * Resolves the output eye y for one zoom from an eye table: a scalar
 * table answers itself; a map answers its nearest zoom key. An exact
 * tie goes to the lower key (the kit `min` over ascending keys), with
 * an epsilon so binary floating point cannot flip a decimal tie.
 *
 * @param table - Scalar or zoom-to-eye-y map.
 * @param zoom - Shot zoom to resolve.
 * @returns The output eye y in output pixels.
 * @throws {CutroomError} CR-E3502 for an empty map or non-numeric key.
 */
function eyeYForZoom(table: CameraEyeTable, zoom: number): number {
  if (typeof table === 'number') {
    return table;
  }
  const entries = Object.entries(table)
    .map(([key, value]) => ({ keyZoom: Number(key), value }))
    .filter((entry) => Number.isFinite(entry.keyZoom))
    .sort((first, second) => first.keyZoom - second.keyZoom);
  const first = entries[0];
  if (first === undefined) {
    throw cameraFailure(
      'Camera eye table has no numeric zoom keys.',
      'Give the eye table at least one numeric zoom key, such as "1": 690.',
      { zoom, reason: 'eye-table-empty' },
    );
  }
  let best = first;
  let bestDistance = Math.abs(first.keyZoom - zoom);
  for (const entry of entries) {
    const distance = Math.abs(entry.keyZoom - zoom);
    // Strictly nearer wins; within epsilon keeps the lower key, the
    // kit's first-minimum choice over its ascending YAML keys.
    if (distance < bestDistance - 1e-9) {
      best = entry;
      bestDistance = distance;
    }
  }
  return best.value;
}

/**
 * Reads the head row for one source second of one segment, clamped
 * into the take's head range exactly like the kit `alpha_index`: a
 * source second past the take end reuses its last row instead of
 * running into the next take.
 *
 * @param input - Planner input carrying the head rows.
 * @param segment - Segment whose take offset maps the second.
 * @param srcSeconds - Source second to read.
 * @returns The head row in alpha pixels.
 * @throws {CutroomError} CR-E3502 when the mapped row falls outside
 *   the head document.
 */
function headRowAt(
  input: CameraPlanInput,
  segment: CameraSegmentInput,
  srcSeconds: number,
): MatteHeadRow {
  const fpsFloat = input.rate.num / input.rate.den;
  const offset = Math.round((srcSeconds - segment.headOffset.src0Seconds) * fpsFloat);
  const clamped = Math.max(0, Math.min(segment.headOffset.frames - 1, offset));
  const rowIndex = segment.headOffset.frame0 + clamped;
  const row = input.headFrames[rowIndex];
  if (row === undefined) {
    throw cameraFailure(
      `Head track has no row ${String(rowIndex)} for segment "${segment.id}" at source second ${String(srcSeconds)}.`,
      'Re-run the matte so its head rows cover every take frame the timeline uses.',
      {
        segment: segment.id,
        rowIndex,
        srcSeconds,
        reason: 'head-row-missing',
      },
    );
  }
  return row;
}

/**
 * Plans one camera row per reel frame (task P4.06). Pure: no file or
 * process access, so the shot-change, drift and clamp rules are
 * pinned by unit tests. All shot start frames of a segment are
 * computed before any end frame (the 2026-11-11 lesson): starts come
 * from the declared source seconds, then each end is the next start
 * or the segment end. Each shot anchors its eye on the head row at
 * its own first source second; the zoom drifts linearly inside the
 * shot up to the cap, or ramps to `zoomEnd` when one is declared.
 *
 * @param input - Geometry, segments and head rows to plan from.
 * @returns The camera document with one row per reel frame.
 * @throws {CutroomError} CR-E3502 for invalid geometry, segments that
 *   do not tile the reel from frame 0, a first shot not starting at
 *   its segment, an unknown layout, a window wider than the source,
 *   or a missing head row at a shot start.
 */
export function planCameraRows(input: CameraPlanInput): CameraDocument {
  const fpsFloat = input.rate.num / input.rate.den;
  // Scalar geometry is checked once here: a zero or negative size
  // would make every window computation divide or clamp nonsense.
  if (
    !Number.isInteger(input.rate.num) ||
    input.rate.num < 1 ||
    !Number.isInteger(input.rate.den) ||
    input.rate.den < 1 ||
    !Number.isInteger(input.sourceWidth) ||
    input.sourceWidth < 1 ||
    !Number.isInteger(input.sourceHeight) ||
    input.sourceHeight < 1 ||
    !Number.isInteger(input.outputWidth) ||
    input.outputWidth < 1 ||
    !Number.isInteger(input.outputHeight) ||
    input.outputHeight < 1 ||
    !Number.isFinite(input.alphaScale) ||
    input.alphaScale <= 0 ||
    !Number.isFinite(input.driftRate) ||
    input.driftRate < 0 ||
    !Number.isFinite(input.driftCap) ||
    input.driftCap < 0 ||
    !Number.isFinite(input.eyeOffset1080) ||
    !Number.isFinite(input.eyeX)
  ) {
    throw cameraFailure(
      'Camera geometry is invalid (rate, sizes, alpha scale, drift or eye anchor).',
      'Pass a positive frame rate and picture sizes, a positive alpha scale, and nonnegative drift values.',
      { reason: 'geometry-invalid' },
    );
  }
  if (input.segments.length === 0) {
    throw cameraFailure(
      'Camera planning has no segments to plan.',
      'Wire a timeline with at least one segment, then run again.',
      { reason: 'segments-empty' },
    );
  }
  // Segments must tile the reel contiguously from frame 0: the rows
  // are one per reel frame, so a gap or overlap here is a wiring bug
  // the planner refuses instead of guessing around.
  const segmentIds = new Set<string>();
  let expectedStartFrame = 0;
  for (const segment of input.segments) {
    if (
      segment.id === '' ||
      segmentIds.has(segment.id) ||
      !Number.isInteger(segment.f0) ||
      !Number.isInteger(segment.f1) ||
      segment.f1 <= segment.f0 ||
      segment.f0 !== expectedStartFrame ||
      !Number.isFinite(segment.srcInSeconds) ||
      segment.srcInSeconds < 0 ||
      !Number.isInteger(segment.headOffset.frame0) ||
      segment.headOffset.frame0 < 0 ||
      !Number.isInteger(segment.headOffset.frames) ||
      segment.headOffset.frames < 1 ||
      !Number.isFinite(segment.headOffset.src0Seconds)
    ) {
      throw cameraFailure(
        `Segment "${segment.id}" has an invalid span or does not continue the reel at frame ${String(expectedStartFrame)}.`,
        'Pass segments in reel order, tiling contiguously from frame 0 with whole frame spans.',
        {
          segment: segment.id,
          f0: segment.f0,
          f1: segment.f1,
          expectedStartFrame,
          reason: 'segment-span-invalid',
        },
      );
    }
    segmentIds.add(segment.id);
    expectedStartFrame = segment.f1;
  }

  const rows: CameraRow[] = [];
  for (const segment of input.segments) {
    if (segment.shots.length === 0) {
      throw cameraFailure(
        `Segment "${segment.id}" declares no camera shots.`,
        'Declare at least one shot per segment, starting at the segment start.',
        { segment: segment.id, reason: 'shots-empty' },
      );
    }
    // Every shot start frame first (2026-11-11 lesson), only then
    // ends: an end derived inside the start loop read the next
    // shot's still-zero start and collapsed the first shot.
    const shotStarts: number[] = [];
    let previousSrcSeconds = Number.NEGATIVE_INFINITY;
    for (const [shotIndex, shot] of segment.shots.entries()) {
      // Widened to string first: direct callers can hand in a layout
      // the typed union never allows, and that must refuse here.
      const layoutValue: string = shot.layout;
      if (
        (layoutValue !== 'F' && layoutValue !== 'S' && layoutValue !== 'P') ||
        !Number.isFinite(shot.zoom) ||
        shot.zoom <= 0 ||
        (shot.zoomEnd !== undefined && (!Number.isFinite(shot.zoomEnd) || shot.zoomEnd <= 0)) ||
        !Number.isFinite(shot.srcSeconds) ||
        shot.srcSeconds < segment.srcInSeconds - 1e-9 ||
        shot.srcSeconds <= previousSrcSeconds
      ) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" has an invalid layout, zoom or start second.`,
          'Declare shots in source-second order with layout F, S or P and a positive zoom.',
          {
            segment: segment.id,
            shot: shotIndex,
            layout: shot.layout,
            zoom: shot.zoom,
            reason: 'shot-invalid',
          },
        );
      }
      previousSrcSeconds = shot.srcSeconds;
      shotStarts.push(segment.f0 + Math.round((shot.srcSeconds - segment.srcInSeconds) * fpsFloat));
    }
    const firstShot = segment.shots[0];
    const firstShotStart = shotStarts[0];
    if (firstShot === undefined || firstShotStart !== segment.f0) {
      throw cameraFailure(
        `First shot of segment "${segment.id}" starts at reel frame ${String(firstShotStart)}, not at the segment start ${String(segment.f0)}.`,
        'Start the first declared shot at the segment source start.',
        {
          segment: segment.id,
          shotStartFrame: firstShotStart,
          segmentStartFrame: segment.f0,
          reason: 'first-shot-not-at-segment-start',
        },
      );
    }
    for (const [shotIndex, shotStart] of shotStarts.entries()) {
      if (shotIndex === 0) {
        continue;
      }
      const previousStart = shotStarts[shotIndex - 1] ?? segment.f0;
      if (shotStart <= previousStart || shotStart >= segment.f1) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" starts at reel frame ${String(shotStart)}, which is not strictly inside the segment.`,
          'Move the shot start inside the segment, after the previous shot start.',
          {
            segment: segment.id,
            shot: shotIndex,
            shotStartFrame: shotStart,
            reason: 'shot-start-outside-segment',
          },
        );
      }
    }

    // Anchors: each shot fixes its eye source point from the head row
    // at its own start (the kit `_anchor`), once per shot, not per
    // frame, so the window only moves as the zoom drifts.
    const line = segment.line ?? takeIdForSegment(segment.id);
    for (const [shotIndex, shot] of segment.shots.entries()) {
      const shotF0 = shotStarts[shotIndex] ?? segment.f0;
      const shotF1 = shotStarts[shotIndex + 1] ?? segment.f1;
      const anchorRow = headRowAt(input, segment, shot.srcSeconds);
      const anchorTop = anchorRow[0];
      const anchorCx = anchorRow[1];
      if (anchorTop === null || anchorCx === null) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" starts on a frame with no measured head to anchor on.`,
          'Re-run the matte head track so the shot start frame measures the person, or move the shot start.',
          {
            segment: segment.id,
            shot: shotIndex,
            shotStartFrame: shotF0,
            reason: 'anchor-head-missing',
          },
        );
      }
      const eyeSrc: [number, number] = [
        anchorCx / input.alphaScale,
        anchorTop / input.alphaScale + input.eyeOffset1080 / input.alphaScale,
      ];
      const eyeTable = shot.layout === 'S' ? input.eyeS : input.eyeF;
      const eyeOut: [number, number] = [input.eyeX, eyeYForZoom(eyeTable, shot.zoom)];
      for (let frame = shotF0; frame < shotF1; frame += 1) {
        const zoomAt =
          shot.zoomEnd === undefined
            ? shot.zoom + Math.min(input.driftCap, (input.driftRate * (frame - shotF0)) / fpsFloat)
            : shot.zoom +
              ((shot.zoomEnd - shot.zoom) * (frame - shotF0)) / Math.max(1, shotF1 - 1 - shotF0);
        const scale = input.alphaScale * zoomAt;
        const windowWidth = input.outputWidth / scale;
        const windowHeight = input.outputHeight / scale;
        if (windowWidth > input.sourceWidth || windowHeight > input.sourceHeight) {
          throw cameraFailure(
            `Shot ${String(shotIndex)} of segment "${segment.id}" at zoom ${String(zoomAt)} windows ${String(windowWidth)}x${String(windowHeight)} source pixels, larger than the ${String(input.sourceWidth)}x${String(input.sourceHeight)} source.`,
            'Raise the shot zoom so the window fits inside the source picture.',
            {
              segment: segment.id,
              shot: shotIndex,
              frame,
              zoom: zoomAt,
              reason: 'window-larger-than-source',
            },
          );
        }
        // Raw window from the anchor, then the kit clamps: x inside
        // the source always; y inside for F and P, but S may start
        // above the source because that band sits under the bench.
        const rawX0 = eyeSrc[0] - eyeOut[0] / scale;
        const rawY0 = eyeSrc[1] - eyeOut[1] / scale;
        const x0 = Math.min(Math.max(rawX0, 0), input.sourceWidth - windowWidth);
        const y0 =
          shot.layout === 'S'
            ? Math.min(rawY0, input.sourceHeight - windowHeight)
            : Math.min(Math.max(rawY0, 0), input.sourceHeight - windowHeight);
        const srcSecondsAtFrame = segment.srcInSeconds + (frame - segment.f0) / fpsFloat;
        const headRow = headRowAt(input, segment, srcSecondsAtFrame);
        const [topAlpha, cxAlpha, shoulderAlpha] = headRow;
        const personFree = shot.layout === 'P' || topAlpha === null || cxAlpha === null;
        rows.push({
          f: frame,
          seg: segment.id,
          line,
          layout: shot.layout,
          shot: shotIndex,
          shot_f0: shotF0,
          zoom: roundTo(zoomAt, 5),
          x0: roundTo(x0, 2),
          y0: roundTo(y0, 2),
          scale: roundTo(scale, 6),
          eye: [roundTo((eyeSrc[0] - x0) * scale, 1), roundTo((eyeSrc[1] - y0) * scale, 1)],
          head_top:
            topAlpha === null ? null : roundTo((topAlpha / input.alphaScale - y0) * scale, 1),
          head_cx: cxAlpha === null ? null : roundTo((cxAlpha / input.alphaScale - x0) * scale, 1),
          shoulder:
            shoulderAlpha === null ? null : roundTo((shoulderAlpha / input.alphaScale) * scale, 1),
          personFree,
        });
      }
    }
  }
  return { fps: fpsFloat, frames: expectedStartFrame, rows };
}

/** The tighten timeline shot row shape this node reads at its boundary. */
const CameraTimelineShotSchema = z.looseObject({
  f0: z.number().int().nonnegative(),
  layout: z.string().nullable().optional(),
  zoom: z.number().positive().nullable().optional(),
  zoom_end: z.number().positive().nullable().optional(),
});

/** The tighten timeline segment row shape this node reads. */
const CameraTimelineSegmentSchema = z.looseObject({
  id: z.string().min(1),
  f0: z.number().int().nonnegative(),
  f1: z.number().int().positive(),
  src_in: z.number().nonnegative(),
  shots: z.array(CameraTimelineShotSchema).default([]),
});

/** The tighten `timeline.json` shape this node reads. */
const CameraTimelineDocumentSchema = z.looseObject({
  rate: RateSchema.optional(),
  frames: z.number().int().nonnegative(),
  segments: z.array(CameraTimelineSegmentSchema),
});

/** The matte takes index shape (`takes.json`) this node reads. */
const CameraTakesDocumentSchema = z.looseObject({
  takes: z.array(
    z.looseObject({
      id: z.string().min(1),
      src0: z.number(),
      frame0: z.number().int().nonnegative(),
      frames: z.number().int().positive(),
    }),
  ),
});

/**
 * Reads one JSON input document at the node boundary.
 *
 * @param path - Input asset path.
 * @param label - Document name for messages, such as `timeline`.
 * @returns The parsed JSON value.
 * @throws {CutroomError} CR-E4303 when the file cannot be read;
 *   CR-E3502 when it is not valid JSON.
 */
async function readJsonDocument(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the ${label} file: ${path}.`,
        hint: `Check that the ${label} asset exists and is readable, then run again.`,
        location: { file: path },
        data: { path, label, reason: `${label}-unreadable` },
      }),
      { cause: error },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw cameraFailure(
      `The ${label} file is not valid JSON: ${path}.`,
      `Wire the ${label} asset this node reads, then run again.`,
      { path, label, reason: `${label}-invalid-json` },
    );
  }
}

/**
 * Resolves one layout's eye table for execution: the explicit param
 * wins, then a preset layout's numeric `eye` entry, then the kit
 * default table.
 *
 * @param params - Parsed camera params.
 * @param layout - Layout whose table is resolved (`F` group or `S`).
 * @returns The eye table to plan with.
 * @throws {CutroomError} CR-E3502 when a preset layout eye entry is
 *   neither a number nor a numeric zoom map.
 */
function executionEyeTable(params: CameraParams, layout: 'F' | 'S'): CameraEyeTable {
  const explicit = layout === 'F' ? params.eyeF : params.eyeS;
  if (explicit !== undefined) {
    return explicit;
  }
  const presetEye = params.layouts[layout]?.eye;
  if (presetEye !== undefined) {
    if (typeof presetEye === 'number' && Number.isFinite(presetEye)) {
      return presetEye;
    }
    if (typeof presetEye === 'object' && presetEye !== null && !Array.isArray(presetEye)) {
      const entries = Object.entries(presetEye as Record<string, unknown>);
      if (
        entries.length > 0 &&
        entries.every(
          ([key, value]) =>
            Number.isFinite(Number(key)) && typeof value === 'number' && Number.isFinite(value),
        )
      ) {
        return presetEye as Record<string, number>;
      }
    }
    throw cameraFailure(
      `Preset camera layout "${layout}" has an eye entry that is not a number or a zoom-to-eye map.`,
      'Set the layout eye entry to a number such as 990, or a map such as {"1": 990, "1.16": 1015}.',
      { layout, reason: 'preset-eye-invalid' },
    );
  }
  return layout === 'F' ? CAMERA_DEFAULT_EYE_F : CAMERA_DEFAULT_EYE_S;
}

/**
 * Creates the `camera` node kind.
 *
 * The timeline input is the tighten node's `timeline.json` (segments
 * with `f0`/`f1`/`src_in` and shots in reel frames); shot source
 * seconds are re-derived from those frames so the planner owns the
 * shot-start computation in one place. The `headTrack` input is the
 * matte head document (`{fps, width, height, frames}` in alpha
 * pixels, the P4.08 matte producer shape) because camera rows need
 * the shoulder width the share track drops. The optional `takes`
 * input is the matte takes index mapping each take to its head
 * rows; without it, head rows are read by reel frame (identity
 * mapping), for head tracks already cut onto the reel timeline.
 *
 * @returns The camera node kind.
 */
export function createCameraNode(): NodeKind<CameraParams, { camera: 'json' }> {
  return {
    kind: 'camera',
    version: CAMERA_NODE_VERSION,
    params: CameraParamsSchema,
    inputs: { timeline: 'timeline', headTrack: 'json' },
    optionalInputs: { takes: 'json' },
    outputs: { camera: 'json' },
    // Two JSON documents in, one out: no decode, no GPU, no lock.
    resources: { memoryMb: CAMERA_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<CameraParams>): Promise<{ camera: Asset }> {
      // The planner anchors on the measured head only, so any other
      // anchor named here must refuse by name instead of silently
      // head-anchoring (the compile.ts punch-anchor refusal).
      if (ctx.params.anchor !== 'head') {
        throw cameraFailure(
          `Camera anchor "${ctx.params.anchor}" is not supported; this node anchors on the head only.`,
          'Set the camera anchor to head, or remove it so the head default applies.',
          { anchor: ctx.params.anchor, reason: 'anchor-not-head' },
        );
      }
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw processFailure(
          'The camera node has no timeline input.',
          'Connect the tighten timeline asset to the timeline input of the camera node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const headInput = ctx.inputs.headTrack;
      if (headInput === undefined) {
        throw processFailure(
          'The camera node has no head track input.',
          'Connect a matte head document json asset to the headTrack input of the camera node.',
          { reason: 'missing-input', input: 'headTrack' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const fpsFloat = rate.num / rate.den;
      const timelineResult = CameraTimelineDocumentSchema.safeParse(
        await readJsonDocument(timelineInput.path, 'timeline'),
      );
      if (!timelineResult.success) {
        throw cameraFailure(
          `Timeline file does not match the tighten timeline shape: ${timelineInput.path}.`,
          'Wire the timeline.json asset the tighten node wrote, then run again.',
          { path: timelineInput.path, reason: 'timeline-invalid' },
        );
      }
      const timeline = timelineResult.data;
      if (
        timeline.rate !== undefined &&
        timeline.rate.num * rate.den !== rate.num * timeline.rate.den
      ) {
        throw cameraFailure(
          `Timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the camera rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the tighten node measured at the run frame rate, or set the run rate to the timeline rate.',
          {
            reason: 'timeline-rate-mismatch',
            timelineRate: timeline.rate,
            expectedRate: rate,
          },
        );
      }
      const headResult = MatteHeadDocumentSchema.safeParse(
        await readJsonDocument(headInput.path, 'head track'),
      );
      if (!headResult.success) {
        throw cameraFailure(
          `Head track file does not match the matte head document shape: ${headInput.path}.`,
          'Wire the head.json document the matte tool wrote (fps, width, height, frames), then run again.',
          { path: headInput.path, reason: 'head-track-invalid' },
        );
      }
      const head = headResult.data;
      if (Math.abs(head.fps - fpsFloat) > 0.01) {
        throw cameraFailure(
          `Head track rate ${String(head.fps)} fps does not match the camera rate ${String(fpsFloat)} fps.`,
          'Re-run the matte head track at the timeline frame rate.',
          { headFps: head.fps, expectedFps: fpsFloat, reason: 'head-rate-mismatch' },
        );
      }
      // Head rows are measured in alpha pixels, so the head document
      // size must be the source size times the alpha scale: a size
      // from another scale would silently mis-scale every row by
      // that ratio. Half a pixel of slack allows the alpha producer
      // to round an odd scaled size to a whole pixel.
      const expectedHeadWidth = ctx.params.sourceWidth * ctx.params.alphaScale;
      const expectedHeadHeight = ctx.params.sourceHeight * ctx.params.alphaScale;
      if (
        Math.abs(head.width - expectedHeadWidth) > 0.5 ||
        Math.abs(head.height - expectedHeadHeight) > 0.5
      ) {
        throw cameraFailure(
          `Head track size ${String(head.width)}x${String(head.height)} does not match the expected ${String(expectedHeadWidth)}x${String(expectedHeadHeight)} (source ${String(ctx.params.sourceWidth)}x${String(ctx.params.sourceHeight)} at alpha scale ${String(ctx.params.alphaScale)}).`,
          'Re-run the matte head track at the alpha scale the camera params declare, or fix the source size and alpha scale.',
          {
            headWidth: head.width,
            headHeight: head.height,
            expectedHeadWidth,
            expectedHeadHeight,
            reason: 'head-size-mismatch',
          },
        );
      }
      let takesById:
        ReadonlyMap<string, { src0: number; frame0: number; frames: number }> | undefined;
      const takesInput = ctx.inputs.takes;
      if (takesInput !== undefined) {
        const takesResult = CameraTakesDocumentSchema.safeParse(
          await readJsonDocument(takesInput.path, 'takes index'),
        );
        if (!takesResult.success) {
          throw cameraFailure(
            `Takes index file does not match the matte takes shape: ${takesInput.path}.`,
            'Wire the takes.json index the matte tool wrote, then run again.',
            { path: takesInput.path, reason: 'takes-invalid' },
          );
        }
        takesById = new Map(
          takesResult.data.takes.map((take) => [
            take.id,
            { src0: take.src0, frame0: take.frame0, frames: take.frames },
          ]),
        );
      }

      const defaultLayout = ctx.params.defaultLayout;
      const segments: CameraSegmentInput[] = timeline.segments.map((segment) => {
        let headOffset: CameraHeadOffset;
        if (takesById === undefined) {
          // Identity mapping: head rows already sit on reel frames.
          headOffset = {
            src0Seconds: segment.src_in,
            frame0: segment.f0,
            frames: segment.f1 - segment.f0,
          };
        } else {
          const take = takesById.get(takeIdForSegment(segment.id));
          if (take === undefined) {
            throw cameraFailure(
              `Takes index has no take for segment "${segment.id}".`,
              'Wire the takes index that covers every segment take, or omit it to read head rows by reel frame.',
              { segment: segment.id, reason: 'take-missing' },
            );
          }
          headOffset = {
            src0Seconds: take.src0,
            frame0: take.frame0,
            frames: take.frames,
          };
        }
        // A partial shot inherits the previous shot's layout and
        // zoom within this segment (the architecture section 3.3
        // zoom-only second shot keeps layout S), resolved in shot
        // order; the params defaults fill only the first shot. An
        // unknown layout string passes through untouched so the
        // planner refuses it by name instead of framing it as F.
        let previousLayout: CameraLayout | undefined;
        let previousZoom: number | undefined;
        const shots: CameraSegmentInput['shots'][number][] = segment.shots.map((shot) => {
          const layout = (shot.layout ?? previousLayout ?? defaultLayout) as CameraLayout;
          const zoom = shot.zoom ?? previousZoom ?? ctx.params.defaultZoom;
          previousLayout = layout;
          previousZoom = zoom;
          return {
            srcSeconds: segment.src_in + (shot.f0 - segment.f0) / fpsFloat,
            layout,
            zoom,
            ...(shot.zoom_end == null ? {} : { zoomEnd: shot.zoom_end }),
          };
        });
        return {
          id: segment.id,
          f0: segment.f0,
          f1: segment.f1,
          srcInSeconds: segment.src_in,
          shots,
          headOffset,
        };
      });

      const document = planCameraRows({
        rate,
        sourceWidth: ctx.params.sourceWidth,
        sourceHeight: ctx.params.sourceHeight,
        outputWidth: ctx.params.outputWidth,
        outputHeight: ctx.params.outputHeight,
        alphaScale: ctx.params.alphaScale,
        driftRate: ctx.params.drift.rate,
        driftCap: ctx.params.drift.cap,
        eyeOffset1080: ctx.params.eyeOffset1080,
        eyeX: ctx.params.eyeX,
        eyeF: executionEyeTable(ctx.params, 'F'),
        eyeS: executionEyeTable(ctx.params, 'S'),
        segments,
        headFrames: head.frames,
      });

      const outputPath = join(ctx.tmpDir, 'out', 'camera.json');
      const tempPath = tempSiblingPath(outputPath);
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(document)}\n`, 'utf8');
      await rename(tempPath, outputPath);
      const camera = await stampJsonAsset({
        outputPath,
        assetType: 'json',
        node: 'camera',
        kind: 'camera',
        kindVersion: CAMERA_NODE_VERSION,
        inputs: [
          timelineInput.key,
          headInput.key,
          ...(takesInput === undefined ? [] : [takesInput.key]),
        ],
        outputName: 'camera',
        toolName: 'camera',
      });
      ctx.log.info(
        `Camera: ${String(document.rows.length)} rows from ${String(document.frames)} frames (sha ${camera.sha256.slice(0, 12)}).`,
      );
      return { camera };
    },
  };
}

/**
 * The `camera` node kind with the real inputs.
 */
export const cameraNode: NodeKind<CameraParams, { camera: 'json' }> = createCameraNode();
