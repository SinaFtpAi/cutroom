import { CutroomError, finding } from '@cutroom/core';
import type { Rate } from '@cutroom/core';
import { z } from 'zod';
import type { MatteHeadRow } from './head-track.js';

/**
 * Memory cap for one camera run, in megabytes: the planner reads two
 * JSON documents and writes one, with no media decode, so it stays
 * inside the compiler's planned 1024 MB camera budget and declares
 * no 4K decoder and no heavy lock (constitution C9).
 */
export const CAMERA_MEMORY_MB = 1024;

/** Version of this node kind; bumped when its output can change. */
export const CAMERA_NODE_VERSION = '1' as const;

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
export const RateSchema = z.strictObject({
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
export function cameraFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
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
export function roundTo(value: number, decimals: number): number {
  const rounded = Number(value.toFixed(decimals));
  return rounded === 0 ? 0 : rounded;
}
