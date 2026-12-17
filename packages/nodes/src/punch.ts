import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate, Timeline } from '@cutroom/core';
import {
  concat as concatFilter,
  crop as cropFilter,
  format as pixelFormat,
  fps,
  isFourKInput,
  probeMedia,
  run,
  scale,
  setsar,
  setpts,
  setptsForRate,
  split as splitFilter,
  trim as trimFilter,
  unsharp,
} from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `punch` node kind (task P3.02): per-shot framing of a cut video.
 * Every shot tiles its span of the input exactly (the first shot starts
 * at frame 0, each shot starts where the previous ended, and the last
 * ends at the final frame), and each shot is framed on its own: a crop
 * rectangle is cut from the full-resolution source around the shot
 * anchor at the shot zoom, then scaled to the output size with lanczos,
 * sharpened with the preset `unsharp`, and stamped with `format`, in
 * the order Studio's Siavash `build.py` runs its punch
 * (`crop=iw/ZOOM:ih/ZOOM:(iw-ow)/2:(ih-oh)*0.42,scale=1080:1920:flags=lanczos,setsar=1,unsharp=5:5:0.45:5:5:0.0,format=yuv420p,fps=25` - the
 * `setsar=1` stamp is this node's addition so concat accepts every
 * branch, see the shot chain below). Two deviations guard frame
 * identity and aspect (findings 5 and 6): each branch stamps
 * monotonic PTS from its joined frame index before its CFR `fps`
 * stamp (and the joined stream stamps monotonically again after
 * `concat`), and the crop is fitted to the
 * output aspect (through the source SAR) around the anchor so the
 * scale never stretches a mismatched source.
 * One ffmpeg pass decodes the source once (`split` feeds one trimmed
 * branch per shot into `concat`), so a 4K source costs one 4K decoder,
 * held via `decoders4k: 1` (constitution C9). The output is an
 * intermediate encode: the source audio is copied untouched (shots tile
 * the whole input, so nothing is dropped or reordered) and the picture
 * is encoded at a high-quality CRF the later final encode replaces.
 * Like every node, it writes its output under `ctx.tmpDir` and returns
 * that path; the executor publishes it into the store.
 *
 * Anchors: `centre` keeps the source centre, `manual` names the anchor
 * as shares of the source width and height, and `head` reads the head
 * centre from the JSON head-track input. Port contract: `headTrack` is
 * declared like every other input, and core graph semantics require
 * every declared input to be wired (`buildPlan` in graph.ts and the
 * executor both refuse an unwired port); there is no optional-port
 * concept. Anyone planning or executing this kind must therefore
 * always wire `headTrack`: the real track when any shot anchors on the
 * head, otherwise a dummy json asset, which `execute` never reads on
 * the centre/manual path. The P3.09 run wiring owns emitting that dummy
 * (see the TODO(#P3.09|lane-b) on `createPunchNode`). The crop window is
 * centred on the anchor point and clamped inside the source, so the
 * anchor lands on the output centre unless the clamp moves it. The
 * rectangle is snapped down to even pixels because ffmpeg's `crop`
 * snaps sizes and offsets to even internally for subsampled formats
 * such as yuv420p; snapping here first keeps the computed geometry
 * the geometry the encode actually uses. A head
 * anchor is resolved at the shot's first frame: the head track entries
 * are per-frame data, but a punch crop is static within a shot (the
 * build.py form above), and per-frame following belongs to the camera
 * rows of P4.06, which depend on the P4.08a head track.
 * TODO(P4.06): follow the head track per frame inside a head-anchored
 * shot; fix when the P4.08a head-track node supplies the track this
 * node consumes and the P4.06 camera rows define per-frame crop
 * following for it.
 */

/**
 * Memory cap for one punch run, in megabytes: decoding one 4K stream
 * (constitution C9, held via `decoders4k: 1`), splitting it across the
 * shot branches and re-encoding the output must fit inside it.
 */
export const PUNCH_MEMORY_MB = 2048;

/**
 * Default preset unsharp of the punch node: the Siavash story form
 * `unsharp=5:5:0.45:5:5:0.0` its build.py runs after the lanczos scale
 * (task P3.02), with the trailing zero written as `0`, which ffmpeg
 * reads identically.
 */
export const PUNCH_DEFAULT_UNSHARP = {
  lumaMatrixX: 5,
  lumaMatrixY: 5,
  lumaAmount: 0.45,
  chromaMatrixX: 5,
  chromaMatrixY: 5,
  chromaAmount: 0,
} as const;

/**
 * x264 CRF of the punch output: this file is an intermediate the final
 * encode re-encodes, so it is encoded near-losslessly at the level the
 * overlay node uses, never at a delivery CRF.
 */
const PUNCH_VIDEO_CRF = 12;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const PUNCH_NODE_VERSION = '3' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Odd matrix size check for one unsharp matrix field: ffmpeg accepts
 * odd sizes from 3 to 23, matching the media filter builder's range.
 */
const UnsharpMatrixSchema = z
  .number()
  .int()
  .min(3)
  .max(23)
  .refine((value) => value % 2 === 1, { error: 'must be an odd whole number' });

/** One unsharp strength in ffmpeg's own -2 to 5 amount range. */
const UnsharpAmountSchema = z.number().min(-2).max(5);

/**
 * Preset `unsharp` settings of the punch node. Every field is optional
 * so a preset may override only the strength it cares about; the media
 * `unsharp` builder supplies the matrix defaults. When the whole
 * object is absent, the params default spells the build.py values.
 */
export const PunchUnsharpSchema = z.strictObject({
  lumaMatrixX: UnsharpMatrixSchema.optional(),
  lumaMatrixY: UnsharpMatrixSchema.optional(),
  lumaAmount: UnsharpAmountSchema.optional(),
  chromaMatrixX: UnsharpMatrixSchema.optional(),
  chromaMatrixY: UnsharpMatrixSchema.optional(),
  chromaAmount: UnsharpAmountSchema.optional(),
});

/**
 * Parsed preset unsharp settings of the punch node.
 */
export type PunchUnsharpParams = z.infer<typeof PunchUnsharpSchema>;

/**
 * Where a shot's crop window centres: the literal `centre`, the literal
 * `head` (only when a head track input exists), or a `manual` point as
 * shares of the source width (`x_share`) and height (`y_share`).
 */
export const PunchAnchorSchema = z.union([
  z.literal('centre'),
  z.literal('head'),
  z.strictObject({
    manual: z.strictObject({
      x_share: z.number().min(0).max(1),
      y_share: z.number().min(0).max(1),
    }),
  }),
]);

/**
 * Parsed shot anchor of the punch node.
 */
export type PunchAnchor = z.infer<typeof PunchAnchorSchema>;

/**
 * Params of one shot of the `punch` node: the frame span it covers in
 * the input video (`endFrame` exclusive), its zoom (1 keeps the whole
 * frame, above 1 crops in), and its anchor. Zoom and anchor default to
 * the unpunched centre framing.
 */
export const PunchShotParamsSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  zoom: z.number().positive().default(1),
  anchor: PunchAnchorSchema.default('centre'),
});

/**
 * Parsed params of one punch shot.
 */
export type PunchShotParams = z.infer<typeof PunchShotParamsSchema>;

/**
 * One declared camera shot of the blueprint the compiler emits: the
 * segment it belongs to and its start frame in SOURCE time, plus its
 * zoom. With the measured timeline wired, the node derives timeline
 * shots from this blueprint ({@link derivePunchShotsFromTimeline});
 * it is never a timeline span itself, because measured segment edges
 * move every span boundary.
 */
export const PunchDeclaredShotSchema = z.strictObject({
  segmentId: z.string().min(1),
  startFrame: z.number().int().nonnegative(),
  zoom: z.number().positive().default(1),
});

/**
 * Parsed params of one declared punch shot.
 */
export type PunchDeclaredShotParams = z.infer<typeof PunchDeclaredShotSchema>;

/**
 * Params of the `punch` node kind: the timeline rate (falling back to
 * the node context rate when omitted), the output size and pixel
 * format, the preset unsharp, and either the shots tiling the input
 * video (direct callers) or the declared-shot blueprint the measured
 * timeline derives shots from (compiled runs).
 */
export const PunchParamsSchema = z
  .strictObject({
    rate: RateSchema.optional(),
    outputWidth: z.number().int().positive().default(1080),
    outputHeight: z.number().int().positive().default(1920),
    pixelFormat: z.string().min(1).default('yuv420p'),
    unsharp: PunchUnsharpSchema.default({ ...PUNCH_DEFAULT_UNSHARP }),
    shots: z.array(PunchShotParamsSchema).min(1).optional(),
    declaredShots: z.array(PunchDeclaredShotSchema).optional(),
  })
  .refine((params) => params.shots !== undefined || (params.declaredShots?.length ?? 0) > 0, {
    error: 'Punch params need shots or a non-empty declaredShots blueprint.',
    path: ['shots'],
  });

/**
 * Parsed params of the `punch` node kind.
 */
export type PunchParams = z.infer<typeof PunchParamsSchema>;

/**
 * One per-frame entry of a head track document: the head centre of one
 * frame as shares of the source width (`x_share`) and height
 * (`y_share`).
 */
export const PunchHeadTrackFrameSchema = z.strictObject({
  frame: z.number().int().nonnegative(),
  x_share: z.number().min(0).max(1),
  y_share: z.number().min(0).max(1),
});

/**
 * Parsed head track frame entry.
 */
export type PunchHeadTrackFrame = z.infer<typeof PunchHeadTrackFrameSchema>;

/**
 * The head track document the `punch` node reads from its `headTrack`
 * JSON input: version 1, with one entry per tracked frame. The port is
 * always wired (a dummy json asset stands in when no shot anchors on
 * the head); this document is read only when a shot actually does.
 */
export const PunchHeadTrackSchema = z.strictObject({
  version: z.literal(1),
  frames: z.array(PunchHeadTrackFrameSchema).min(1),
});

/**
 * Parsed head track document consumed by a head anchor.
 */
export type PunchHeadTrack = z.infer<typeof PunchHeadTrackSchema>;

/**
 * Options for {@link punchCropRectangle}.
 */
export interface PunchCropRectangleOptions {
  /** Full-resolution source width in pixels. */
  sourceWidth: number;
  /** Full-resolution source height in pixels. */
  sourceHeight: number;
  /** Shot zoom; 1 keeps the whole frame, above 1 crops in. */
  zoom: number;
  /** Anchor point as a share of the source width, 0 to 1. */
  anchorXShare: number;
  /** Anchor point as a share of the source height, 0 to 1. */
  anchorYShare: number;
  /**
   * Output width in pixels; with `outputHeight`, the crop fits the
   * output aspect around the anchor instead of stretching (finding
   * 6). Both or neither.
   */
  outputWidth?: number | undefined;
  /** Output height in pixels; see {@link PunchCropRectangleOptions.outputWidth}. */
  outputHeight?: number | undefined;
  /** Source sample aspect ratio; square pixels when omitted. */
  sourceSar?: Rate | undefined;
}

/**
 * One crop rectangle in source pixels: the window size and its
 * top-left corner inside the source frame.
 */
export interface PunchCropRectangle {
  /** Crop width in pixels. */
  width: number;
  /** Crop height in pixels. */
  height: number;
  /** Left edge of the crop inside the source frame, in pixels. */
  x: number;
  /** Top edge of the crop inside the source frame, in pixels. */
  y: number;
}

/**
 * Options for {@link buildPunchArgs}.
 */
export interface BuildPunchArgsOptions {
  /** Source media file to punch (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed punch params. */
  params: PunchParams;
  /** Displayed source width in pixels (the crop sees this size). */
  sourceWidth: number;
  /** Displayed source height in pixels. */
  sourceHeight: number;
  /** Exact number of frames the output must contain (the source count). */
  frameCount: Frame;
  /** Timeline frame rate; sets `setpts`, `fps` and the `-t` value. */
  frameRate: Rate;
  /** True when the source carries an audio stream to copy through. */
  hasAudio: boolean;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
  /** Parsed head track document, required by any `head` anchor. */
  headTrack?: PunchHeadTrack | undefined;
  /**
   * Probed source sample aspect ratio; the output-aspect crop reads
   * displayed pixels through it (finding 6). Square when omitted.
   */
  sourceSar?: Rate | undefined;
}

/**
 * Builds a registered error for one punch failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function punchFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Recomputes punch shots from a measured timeline (fix round,
 * finding 6): each measured clip starts a span at the clip's measured
 * timeline start, and every declared camera shot strictly inside the
 * clip's measured source range starts another span at the measured
 * offset with its zoom. Measured edges supersede declared ones, so
 * the result tiles the measured timeline the cut input actually has,
 * where the declared tiling would refuse `CR-E3003` against the
 * input's last frame. The opening span of a clip takes the zoom of
 * the clip's first declared shot (its framing, handles included);
 * spans for unnamed gap clips keep zoom 1 so the tiling stays exact.
 *
 * @param timeline - Measured cut-plan timeline document.
 * @param declaredShots - Declared camera shots in source frames.
 * @param expectedRate - Run rate the spans must be read at.
 * @returns Punch shots tiling the measured timeline, centre anchors.
 * @throws {CutroomError} CR-E3003 when the timeline has no clips, a
 *   declared shot names a segment the timeline lacks, or the timeline
 *   rate disagrees with `expectedRate`.
 */
export function derivePunchShotsFromTimeline(
  timeline: Timeline,
  declaredShots: readonly PunchDeclaredShotParams[],
  expectedRate?: Rate,
): PunchShotParams[] {
  if (
    expectedRate !== undefined &&
    timeline.rate.num * expectedRate.den !== expectedRate.num * timeline.rate.den
  ) {
    throw punchFailure(
      'CR-E3003',
      `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(expectedRate.num)}/${String(expectedRate.den)} fps.`,
      'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
      {
        reason: 'timeline-rate-mismatch',
        timelineRate: timeline.rate,
        expectedRate,
      },
    );
  }
  const spans = timelineVideoSpans(timeline);
  const clipNames = new Set(spans.flatMap((span) => (span.name === undefined ? [] : [span.name])));
  if (clipNames.size === 0) {
    throw punchFailure(
      'CR-E3003',
      'The measured timeline carries no video segments to derive punch shots from.',
      'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
      { reason: 'timeline-no-clips' },
    );
  }
  for (const declaredShot of declaredShots) {
    if (!clipNames.has(declaredShot.segmentId)) {
      throw punchFailure(
        'CR-E3003',
        `Declared punch shot names segment "${declaredShot.segmentId}", which the measured timeline has no segment for.`,
        'Declare shots only for segments in the edit, so the measured timeline carries their segments.',
        { segmentId: declaredShot.segmentId, reason: 'timeline-unknown-segment' },
      );
    }
  }
  const shots: PunchShotParams[] = [];
  for (const span of spans) {
    const segmentShots = [...declaredShots]
      .filter((declaredShot) => declaredShot.segmentId === span.name)
      .sort((first, second) => first.startFrame - second.startFrame);
    const headZoom = segmentShots[0]?.zoom ?? 1;
    const boundaries: { frame: number; zoom: number }[] = [
      { frame: span.timelineStartFrame, zoom: headZoom },
    ];
    if (
      span.name !== undefined &&
      span.sourceStartFrame !== undefined &&
      span.sourceEndFrame !== undefined
    ) {
      for (const declaredShot of segmentShots) {
        if (
          declaredShot.startFrame > span.sourceStartFrame &&
          declaredShot.startFrame < span.sourceEndFrame
        ) {
          boundaries.push({
            frame: span.timelineStartFrame + (declaredShot.startFrame - span.sourceStartFrame),
            zoom: declaredShot.zoom,
          });
        }
      }
    }
    boundaries.push({ frame: span.timelineEndFrame, zoom: 1 });
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startBoundary = boundaries[boundaryIndex] ?? {
        frame: span.timelineStartFrame,
        zoom: 1,
      };
      const endBoundary = boundaries[boundaryIndex + 1] ?? {
        frame: span.timelineEndFrame,
        zoom: 1,
      };
      if (endBoundary.frame > startBoundary.frame) {
        shots.push({
          startFrame: startBoundary.frame,
          endFrame: endBoundary.frame,
          zoom: startBoundary.zoom,
          anchor: 'centre',
        });
      }
    }
  }
  return shots;
}

/**
 * Throws CR-E3003 unless a share is a finite number from 0 to 1.
 *
 * @param value - Share to check.
 * @param label - Argument name for error messages.
 * @param data - Machine-readable details for the finding.
 */
function requireShare(value: number, label: string, data: Record<string, unknown>): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw punchFailure(
      'CR-E3003',
      `${label} must be a share between 0 and 1; got ${String(value)}.`,
      'Pass a share such as 0.5 for the centre of the source frame.',
      { ...data, field: label, value },
    );
  }
}

/**
 * Computes the crop rectangle of one shot: the source divided by the
 * zoom (rounded to whole pixels), fitted to the output aspect when
 * the caller names it (finding 6, accounting for source SAR),
 * centred on the anchor point and clamped so the window stays inside
 * the source. Pure: ffmpeg
 * evaluates crop sizes once at stream init, so the integer rectangle
 * is fixed in TypeScript per shot, never as a filter expression.
 *
 * @param options - Source size, zoom and anchor shares.
 * @returns The crop rectangle in source pixels.
 * @throws {CutroomError} CR-E3003 when a size is not a positive whole
 *   number, the zoom is below 1, a share is outside 0 to 1, or the zoom
 *   would crop either side below the 2 px minimum.
 */
export function punchCropRectangle(options: PunchCropRectangleOptions): PunchCropRectangle {
  if (!Number.isInteger(options.sourceWidth) || options.sourceWidth < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch source width must be a positive whole number of pixels; got ${String(options.sourceWidth)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceWidth', value: options.sourceWidth },
    );
  }
  if (!Number.isInteger(options.sourceHeight) || options.sourceHeight < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch source height must be a positive whole number of pixels; got ${String(options.sourceHeight)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceHeight', value: options.sourceHeight },
    );
  }
  // A zoom below 1 would name a crop larger than the source; a punch
  // only ever crops in, and zoom 1 already means the whole frame.
  if (typeof options.zoom !== 'number' || !Number.isFinite(options.zoom) || options.zoom < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch zoom must be 1 or more; got ${String(options.zoom)}.`,
      'Pass a zoom such as 1.45 for a gentle punch-in, or 1 for no punch.',
      { field: 'zoom', value: options.zoom },
    );
  }
  requireShare(options.anchorXShare, 'Punch anchor x share', { zoom: options.zoom });
  requireShare(options.anchorYShare, 'Punch anchor y share', { zoom: options.zoom });

  const roundedWidth = Math.round(options.sourceWidth / options.zoom);
  const roundedHeight = Math.round(options.sourceHeight / options.zoom);
  // Minimum 2 px crop: after the even snap below, a 1 px side would
  // snap to 0, and ffmpeg's own alignment for subsampled formats would
  // move a 1 px geometry this function promised. Such a zoom (or a
  // source too small to give 2 px at zoom 1) is refused here instead
  // of being emitted as a rectangle the encode cannot honour.
  if (roundedWidth < 2 || roundedHeight < 2) {
    throw punchFailure(
      'CR-E3003',
      `Punch zoom ${String(options.zoom)} on a ${String(options.sourceWidth)}x${String(options.sourceHeight)} source would crop to ${String(roundedWidth)}x${String(roundedHeight)} px, below the 2 px minimum crop.`,
      'Lower the shot zoom so both crop sides stay at least 2 px, or use a larger source.',
      {
        field: 'zoom',
        value: options.zoom,
        sourceWidth: options.sourceWidth,
        sourceHeight: options.sourceHeight,
        cropWidth: roundedWidth,
        cropHeight: roundedHeight,
      },
    );
  }
  let width = Math.min(options.sourceWidth, roundedWidth);
  let height = Math.min(options.sourceHeight, roundedHeight);
  // Output-aspect fit (finding 6): when the caller names the output
  // size, shrink the zoom window to the largest rectangle of the
  // output's displayed aspect inside it, centred on the anchor
  // below, so the lanczos scale to the output never stretches the
  // picture. Source SAR converts coded pixels to displayed pixels:
  // displayed width is `width * sarNum / sarDen`.
  if (options.outputWidth !== undefined || options.outputHeight !== undefined) {
    if (
      options.outputWidth === undefined ||
      options.outputHeight === undefined ||
      !Number.isInteger(options.outputWidth) ||
      options.outputWidth < 1 ||
      !Number.isInteger(options.outputHeight) ||
      options.outputHeight < 1
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch output size must give both width and height as positive whole pixels; got ${String(options.outputWidth)}x${String(options.outputHeight)}.`,
        'Pass an output width and height together, such as 1080x1920, or omit both.',
        { field: 'outputWidth/outputHeight', value: [options.outputWidth, options.outputHeight] },
      );
    }
    const sourceSar = options.sourceSar ?? { num: 1, den: 1 };
    if (
      !Number.isInteger(sourceSar.num) ||
      sourceSar.num < 1 ||
      !Number.isInteger(sourceSar.den) ||
      sourceSar.den < 1
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch source sample aspect ratio must be positive whole numbers; got ${String(sourceSar.num)}:${String(sourceSar.den)}.`,
        'Pass the probed source SAR such as 4/3, or omit it for square pixels.',
        { field: 'sourceSar', value: [sourceSar.num, sourceSar.den] },
      );
    }
    const outputAspect = options.outputWidth / options.outputHeight;
    const windowAspect = (width * sourceSar.num) / (sourceSar.den * height);
    if (windowAspect > outputAspect) {
      width = Math.min(width, Math.round((height * outputAspect * sourceSar.den) / sourceSar.num));
    } else if (windowAspect < outputAspect) {
      height = Math.min(
        height,
        Math.round((width * sourceSar.num) / (sourceSar.den * outputAspect)),
      );
    }
    if (width < 2 || height < 2) {
      throw punchFailure(
        'CR-E3003',
        `Punch output aspect ${String(options.outputWidth)}x${String(options.outputHeight)} on a ${String(options.sourceWidth)}x${String(options.sourceHeight)} source at zoom ${String(options.zoom)} would crop to ${String(width)}x${String(height)} px, below the 2 px minimum crop.`,
        'Use an output size closer to the source aspect, or lower the shot zoom.',
        {
          field: 'outputWidth/outputHeight',
          value: [options.outputWidth, options.outputHeight],
          sourceWidth: options.sourceWidth,
          sourceHeight: options.sourceHeight,
          cropWidth: width,
          cropHeight: height,
        },
      );
    }
  }
  // Centre the window on the anchor point, then clamp inside the
  // source: an anchor near an edge keeps the whole window on the
  // picture and lands off-centre in the output, never off-frame.
  const x = Math.min(
    options.sourceWidth - width,
    Math.max(0, Math.round(options.anchorXShare * options.sourceWidth - width / 2)),
  );
  const y = Math.min(
    options.sourceHeight - height,
    Math.max(0, Math.round(options.anchorYShare * options.sourceHeight - height / 2)),
  );
  // Snap down to even pixels, 1 included (a 1 px offset snaps to 0):
  // ffmpeg's crop snaps odd sizes and offsets to even for subsampled
  // formats, which would otherwise shift the window by a source pixel
  // after this function already promised its geometry. The 2 px
  // minimum above guarantees no size can snap to 0, and snapping down
  // keeps the window inside the source, because x+width and y+height
  // only shrink.
  const evenDown = (value: number): number => Math.floor(value / 2) * 2;
  return {
    width: evenDown(width),
    height: evenDown(height),
    x: evenDown(x),
    y: evenDown(y),
  };
}

/**
 * Resolves the anchor shares of one shot. `centre` is the source
 * centre, `manual` is the declared point, and `head` is the head
 * centre of the shot's first frame from the head track.
 *
 * @param anchor - Shot anchor to resolve.
 * @param shotStartFrame - First frame of the shot, in input frames.
 * @param headTrack - Parsed head track document, when one is wired.
 * @returns The anchor point as shares of the source width and height.
 * @throws {CutroomError} CR-E3003 when the start frame or a share is
 *   invalid, a `head` anchor has no track, or the track holds no entry
 *   at the shot start frame.
 */
export function anchorShareForShot(
  anchor: PunchAnchor,
  shotStartFrame: number,
  headTrack: PunchHeadTrack | undefined,
): { xShare: number; yShare: number } {
  if (!Number.isInteger(shotStartFrame) || shotStartFrame < 0) {
    throw punchFailure(
      'CR-E3003',
      `Punch shot start frame must be a whole frame number of 0 or more; got ${String(shotStartFrame)}.`,
      'Pass the shot start frame in input frames, such as 0.',
      { field: 'startFrame', value: shotStartFrame },
    );
  }
  if (anchor === 'centre') {
    return { xShare: 0.5, yShare: 0.5 };
  }
  if (anchor === 'head') {
    if (headTrack === undefined) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot at frame ${String(shotStartFrame)} anchors on the head but no head track was given.`,
        'Pass a parsed head track with the punch params, or use the centre or a manual anchor.',
        { field: 'anchor', value: 'head', startFrame: shotStartFrame },
      );
    }
    const entry = headTrack.frames.find((frame) => frame.frame === shotStartFrame);
    if (entry === undefined) {
      throw punchFailure(
        'CR-E3003',
        `Head track has no entry at frame ${String(shotStartFrame)} for the punch head anchor.`,
        'Add a head track entry at the shot start frame, or use the centre or a manual anchor.',
        { field: 'anchor', value: 'head', startFrame: shotStartFrame },
      );
    }
    requireShare(entry.x_share, 'Head track x share', { startFrame: shotStartFrame });
    requireShare(entry.y_share, 'Head track y share', { startFrame: shotStartFrame });
    return { xShare: entry.x_share, yShare: entry.y_share };
  }
  // The manual form: shares are re-checked here because direct
  // callers (tests, future compiler code) bypass the zod boundary.
  requireShare(anchor.manual.x_share, 'Punch manual anchor x share', {
    startFrame: shotStartFrame,
  });
  requireShare(anchor.manual.y_share, 'Punch manual anchor y share', {
    startFrame: shotStartFrame,
  });
  return { xShare: anchor.manual.x_share, yShare: anchor.manual.y_share };
}

/**
 * The filter chain of one shot branch: trim to the shot span, stamp
 * monotonic PTS from the joined frame index, crop from the
 * full-resolution source around the anchor, scale to the output with
 * lanczos, stamp square pixels, sharpen with the preset unsharp,
 * stamp `format`, enforce CFR with `fps`, then re-base to zero for
 * `concat` (see the inline note). {@link buildPunchArgs} stamps the
 * joined stream monotonically once more before its final `fps`.
 *
 * @param options - Shot, rectangle and shared filter texts.
 * @param options.shot - Shot params with span, zoom and anchor.
 * @param options.rectangle - Crop rectangle of this shot in source pixels.
 * @param options.rate - Effective timeline rate for `setpts`.
 * @param options.outputWidth - Output width in pixels.
 * @param options.outputHeight - Output height in pixels.
 * @param options.unsharpText - Built `unsharp` filter text.
 * @param options.formatText - Built `format` filter text.
 * @returns The comma-joined filter chain of this shot.
 */
function shotChain(options: {
  shot: PunchShotParams;
  rectangle: PunchCropRectangle;
  rate: Rate;
  outputWidth: number;
  outputHeight: number;
  unsharpText: string;
  formatText: string;
}): string {
  // Monotonic PTS from the joined frame index (finding 5): shots
  // tile the input from frame 0, so this branch's first frame is
  // joined frame `startFrame`. Stamping `(startFrame+N)/(FPS*TB)`
  // before the per-branch `fps` CFR stamp keeps a 1-frame shot's
  // identity through rounding; the closing reset re-bases the
  // branch to zero because `concat` offsets segments itself and
  // double-offsets absolute starts (verified against ffmpeg: an
  // absolute 1-frame branch truncates the join). The joined stream
  // stamps monotonic PTS once more before its final `fps`.
  const fpsValue = fps(options.rate).slice('fps='.length);
  const fpsExpression = options.rate.den === 1 ? fpsValue : `(${fpsValue})`;
  return [
    trimFilter({ startFrame: options.shot.startFrame, endFrame: options.shot.endFrame }),
    setpts(`(${String(options.shot.startFrame)}+N)/(${fpsExpression}*TB)`),
    cropFilter({
      width: options.rectangle.width,
      height: options.rectangle.height,
      x: options.rectangle.x,
      y: options.rectangle.y,
    }),
    scale({
      width: options.outputWidth,
      height: options.outputHeight,
      flags: 'lanczos',
    }),
    // Square pixels on every branch (task P3.08 fix round, finding
    // 4): scaling a crop whose aspect differs from the output stamps
    // a non-square SAR on that branch (8000:8001 for the story-min
    // zoom-1.08 crop), and concat refuses mixed-SAR branches.
    setsar(1),
    options.unsharpText,
    options.formatText,
    fps(options.rate),
    setpts('PTS-STARTPTS'),
  ].join(',');
}

/**
 * Builds ffmpeg arguments for one punch encode, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * One decode feeds every shot branch through `split` (a single shot
 * needs no split), each branch trims, crops from the full-resolution
 * source, scales with lanczos, sharpens and stamps `format` then
 * `fps`, and `concat` joins the branches in shot order. The encode
 * passes both `-frames:v N` and the matching `-t`, copies the source
 * audio untouched (the shots tile the input, so no frame is dropped
 * or reordered), and strips all source metadata. 4K inputs run with
 * `-threads 2` on decode and encode (C9).
 *
 * @param options - Input, output, params and probed sizes.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for invalid sizes, shots that do not
 *   tile the input, a zoom below 1, a head anchor without its track
 *   entry, an invalid preset unsharp or pixel format; CR-E3101 for a
 *   zero frame count.
 */
export function buildPunchArgs(options: BuildPunchArgsOptions): string[] {
  const { params } = options;
  const rate = params.rate ?? options.frameRate;

  // Geometry and format texts are built (and thereby validated) before
  // the graph: a bad size, zoom or unsharp fails here, not in ffmpeg.
  if (!Number.isInteger(params.outputWidth) || params.outputWidth < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch output width must be a positive whole number of pixels; got ${String(params.outputWidth)}.`,
      'Pass an output width from the preset format, such as 1080.',
      { field: 'outputWidth', value: params.outputWidth },
    );
  }
  if (!Number.isInteger(params.outputHeight) || params.outputHeight < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch output height must be a positive whole number of pixels; got ${String(params.outputHeight)}.`,
      'Pass an output height from the preset format, such as 1920.',
      { field: 'outputHeight', value: params.outputHeight },
    );
  }
  // Preset fields the caller left unset stay absent, so the media
  // builder supplies its own defaults (matrices 5, chroma amount 0)
  // instead of receiving explicit undefined values.
  const presetUnsharp = params.unsharp;
  const unsharpText = unsharp({
    ...(presetUnsharp.lumaMatrixX === undefined ? {} : { lumaMatrixX: presetUnsharp.lumaMatrixX }),
    ...(presetUnsharp.lumaMatrixY === undefined ? {} : { lumaMatrixY: presetUnsharp.lumaMatrixY }),
    ...(presetUnsharp.lumaAmount === undefined ? {} : { lumaAmount: presetUnsharp.lumaAmount }),
    ...(presetUnsharp.chromaMatrixX === undefined
      ? {}
      : { chromaMatrixX: presetUnsharp.chromaMatrixX }),
    ...(presetUnsharp.chromaMatrixY === undefined
      ? {}
      : { chromaMatrixY: presetUnsharp.chromaMatrixY }),
    ...(presetUnsharp.chromaAmount === undefined
      ? {}
      : { chromaAmount: presetUnsharp.chromaAmount }),
  });
  const formatText = pixelFormat(params.pixelFormat);
  if (options.frameCount < 1) {
    throw punchFailure(
      'CR-E3101',
      `Punch encode needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the source again so the punch frame count is the source frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }

  // Shots must tile the input exactly: a gap would drop frames and an
  // overlap would repeat them, and neither may pass silently. Direct
  // callers pass `shots`; compiled runs pass the timeline-derived
  // shots `execute` computed into this same shape.
  const shots = params.shots ?? [];
  if (shots.length < 1) {
    throw punchFailure(
      'CR-E3003',
      'Punch needs at least one shot.',
      'Declare one shot spanning the whole input, such as startFrame 0 to the last frame.',
      { field: 'shots', value: shots.length },
    );
  }
  const totalFrames = Number(options.frameCount);
  const chains: string[] = [];
  let expectedStartFrame = 0;
  for (const shot of shots) {
    if (
      !Number.isInteger(shot.startFrame) ||
      shot.startFrame < 0 ||
      !Number.isInteger(shot.endFrame) ||
      shot.endFrame <= shot.startFrame
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot frames ${String(shot.startFrame)} to ${String(shot.endFrame)} are invalid.`,
        'Pass a shot start frame at or above 0 and an end frame after it.',
        { startFrame: shot.startFrame, endFrame: shot.endFrame },
      );
    }
    if (shot.startFrame !== expectedStartFrame) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot at frame ${String(shot.startFrame)} does not continue the previous shot ending at frame ${String(expectedStartFrame)}; the shots must tile the input without gaps or overlaps.`,
        'Make each shot start where the previous shot ended, from frame 0 to the last frame.',
        {
          startFrame: shot.startFrame,
          expectedStartFrame,
          endFrame: shot.endFrame,
          frameCount: totalFrames,
        },
      );
    }
    const share = anchorShareForShot(shot.anchor, shot.startFrame, options.headTrack);
    const rectangle = punchCropRectangle({
      sourceWidth: options.sourceWidth,
      sourceHeight: options.sourceHeight,
      zoom: shot.zoom,
      anchorXShare: share.xShare,
      anchorYShare: share.yShare,
      outputWidth: params.outputWidth,
      outputHeight: params.outputHeight,
      ...(options.sourceSar === undefined ? {} : { sourceSar: options.sourceSar }),
    });
    chains.push(
      shotChain({
        shot,
        rectangle,
        rate,
        outputWidth: params.outputWidth,
        outputHeight: params.outputHeight,
        unsharpText,
        formatText,
      }),
    );
    expectedStartFrame = shot.endFrame;
  }
  if (expectedStartFrame !== totalFrames) {
    throw punchFailure(
      'CR-E3003',
      `Punch shots end at frame ${String(expectedStartFrame)}, not at the input's last frame ${String(totalFrames)}; the shots must tile the whole input.`,
      'End the last shot at the source frame count.',
      { endFrame: expectedStartFrame, frameCount: totalFrames },
    );
  }

  // The graph: one decode, one trimmed branch per shot (each stamped
  // with monotonic joined PTS before its CFR stamp, see shotChain),
  // then concat in shot order and the joined monotonic stamp plus
  // final CFR enforcement below (finding 5).
  // Labels are numbered by shot so the graph stays readable in
  // failure output. Every branch carries setsar=1 (see shotChain),
  // so concat never sees the mixed SARs different zooms would stamp.
  const graphParts: string[] = [];
  if (chains.length === 1) {
    const onlyChain = chains[0] ?? '';
    graphParts.push(`[0:v]${onlyChain}[p0]`);
  } else {
    const splitLabels = chains.map((unused, shotIndex) => `[s${String(shotIndex)}]`).join('');
    graphParts.push(`[0:v]${splitFilter(chains.length)}${splitLabels}`);
    chains.forEach((chain, shotIndex) => {
      graphParts.push(`[s${String(shotIndex)}]${chain}[p${String(shotIndex)}]`);
    });
    const concatLabels = chains.map((unused, shotIndex) => `[p${String(shotIndex)}]`).join('');
    graphParts.push(
      `${concatLabels}${concatFilter({ segments: chains.length, videoStreams: 1, audioStreams: 0 })}[joined]`,
    );
  }
  // Joined stamp (finding 5): monotonic PTS from the joined frame
  // index `N`, then the single CFR `fps` enforcement on the joined
  // stream, so no segment rounding can drop or duplicate a frame.
  graphParts.push(
    `[${chains.length === 1 ? 'p0' : 'joined'}]${setptsForRate(rate)},${fps(rate)}[vout]`,
  );
  const graph = graphParts.join(';');

  const durationSeconds = frameToSeconds(options.frameCount, rate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-filter_complex', graph, '-map', '[vout]');
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    params.pixelFormat,
    '-crf',
    String(PUNCH_VIDEO_CRF),
    '-preset',
    'veryfast',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
  );
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
  );
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertPunchOutput}.
 */
export interface AssertPunchOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was punched, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the source count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have. */
  expectedWidth: number;
  /** Exact displayed height the output must have. */
  expectedHeight: number;
  /** Probe result of the finished punch file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished punch holds the source frame count and the output
 * size and is H.264, throwing CR-E3101 on any mismatch. Exported as
 * the test seam for the post-encode guard `execute` runs before the
 * output is renamed into place: a normal encode cannot disagree, so
 * tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutroomError} CR-E3101 when frames, codec or size disagree.
 */
export function assertPunchOutput(options: AssertPunchOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw punchFailure(
      'CR-E3101',
      `Punch frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the punch so it is encoded again with the exact source frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  if (
    options.outputProbe.video?.codecName !== 'h264' ||
    options.outputProbe.width !== options.expectedWidth ||
    options.outputProbe.height !== options.expectedHeight
  ) {
    throw punchFailure(
      'CR-E3101',
      `Punch size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the punch so it is encoded again at the output size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
}

/**
 * Reads and parses the head track JSON input at its boundary.
 *
 * @param path - Head track file path from the wired asset.
 * @returns The parsed head track document.
 * @throws {CutroomError} CR-E4303 when the file cannot be read;
 *   CR-E3003 when its JSON or shape is not a version 1 head track.
 */
async function readHeadTrack(path: string): Promise<PunchHeadTrack> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the head track file: ${path}.`,
        hint: 'Check that the head track asset exists and is readable, then run again.',
        location: { file: path },
        data: { path, reason: 'head-track-unreadable' },
      }),
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3003', {
        message: `Head track file is not valid JSON: ${path}.`,
        hint: 'Fix the head track JSON to version 1 with per-frame x_share and y_share entries.',
        location: { file: path },
        data: { path, reason: 'head-track-invalid' },
      }),
      { cause: error },
    );
  }
  const result = PunchHeadTrackSchema.safeParse(parsedJson);
  if (!result.success) {
    throw punchFailure(
      'CR-E3003',
      `Head track file does not match the version 1 head track shape: ${path}.`,
      'Fix the head track JSON to version 1 with per-frame x_share and y_share entries.',
      { path, reason: 'head-track-invalid' },
    );
  }
  return result.data;
}

/**
 * Creates the `punch` node kind.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe the source, read the head track
 * when a shot anchors on it, punch, verify the output and stamp its
 * asset in one dispatch (the same shape as the other node kinds in
 * this package).
 *
 * `headTrack` is not an optional port. Core requires every declared
 * input wired (`buildPlan` refuses an unwired port with CR-E4203 and
 * the executor refuses it the same way), so planning or executing
 * this kind always wires it: the real head track when any shot is
 * head-anchored, otherwise a dummy json asset, which `execute` never
 * reads on the centre/manual path (the plan-level and dummy-track
 * tests in punch.test.ts pin both halves of this contract). Support
 * for an unwired centre punch would need optional-input support in
 * core graph and executor, taken deliberately in P3.08 or by a
 * decisions.md ruling, never assumed by this node.
 *
 * @returns The `punch` node kind.
 */
export function createPunchNode(): NodeKind<PunchParams, { video: 'video' }> {
  return {
    kind: 'punch',
    version: PUNCH_NODE_VERSION,
    params: PunchParamsSchema,
    inputs: { video: 'video', headTrack: 'json', timeline: 'timeline' },
    outputs: { video: 'video' },
    // Contract (fix round): the compiler declares punch video,
    // headTrack and the measured timeline in, video out at 2048 MB
    // with one 4K decoder, emits the declared-shot blueprint, and
    // wires the dummy head-track external asset the run supplies.
    // headTrack is always wired - the real track when a shot anchors
    // on the head, otherwise the dummy json asset that execute never
    // reads - because core buildPlan and the executor require every
    // declared input (an unwired centre punch is refused with
    // CR-E4203 at plan time). Direct callers that wire no timeline
    // keep the params `shots` fallback, as audio-chain does.
    resources: { heavy: true, memoryMb: PUNCH_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<PunchParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw punchFailure(
          'CR-E2001',
          'The punch node has no video input.',
          'Connect a video asset to the video input of the punch node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // Measured spans win over the declared tiling (finding 6): a
      // wired timeline recomputes the shots from measured edges;
      // without one, direct callers keep the params `shots` fallback.
      const earlyRate: Rate = ctx.params.rate ?? ctx.rate;
      const timelineInput = ctx.inputs.timeline;
      const effectiveParams: PunchParams =
        timelineInput === undefined
          ? ctx.params
          : {
              ...ctx.params,
              shots: derivePunchShotsFromTimeline(
                await readMeasuredTimeline(timelineInput.path),
                ctx.params.declaredShots ?? [],
                earlyRate,
              ),
            };
      // A head anchor without a wired track can never resolve; refuse
      // before probing so the wiring error names the missing port.
      const needsHeadTrack = (effectiveParams.shots ?? []).some((shot) => shot.anchor === 'head');
      const headTrackInput = ctx.inputs.headTrack;
      if (needsHeadTrack && headTrackInput === undefined) {
        throw punchFailure(
          'CR-E2001',
          'The punch node has a head anchor but no head track input.',
          'Connect a head track json asset to the headTrack input of the punch node, or use the centre or a manual anchor.',
          { reason: 'missing-input', input: 'headTrack' },
        );
      }

      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.video === null || probe.frameRate === null) {
        throw punchFailure(
          'CR-E3002',
          `Media file has no usable video stream to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The builder trims by frame number and copies the audio
      // untouched, and the trailing `fps` stamps the timeline rate, so
      // a video probed at any other rate would be silently retimed and
      // its audio desynced. Cross-multiplication compares speeds, so
      // an unreduced spelling such as 60/2 still matches 30/1.
      if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
        throw punchFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      if (probe.durationFrames < 1) {
        throw punchFailure(
          'CR-E3002',
          `Media file has no frames to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const sourceSize = displayedSize(probe.width, probe.height, probe.rotation);
      // Displayed SAR for the output-aspect crop (finding 6): a
      // quarter-turn display swaps the coded sides, so it also swaps
      // the SAR squares. Unknown SAR reads as square pixels.
      const probedSar = probe.video.sampleAspectRatio ?? undefined;
      const displayRotation = ((probe.rotation % 360) + 360) % 360;
      const sourceSar =
        probedSar === undefined
          ? undefined
          : displayRotation === 90 || displayRotation === 270
            ? { num: probedSar.den, den: probedSar.num }
            : probedSar;
      if (sourceSize === null) {
        throw punchFailure(
          'CR-E3002',
          `Media file reports no picture size to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }

      // The head track is read only when a shot anchors on it: an
      // unused track file must not fail an ordinary centre punch.
      const headTrack =
        needsHeadTrack && headTrackInput !== undefined
          ? await readHeadTrack(headTrackInput.path)
          : undefined;

      // The node contract: outputs are written under `ctx.tmpDir` by
      // the temp sibling and only renamed into place once verified.
      const outputPath = join(ctx.tmpDir, 'punch.mp4');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = buildPunchArgs({
          inputPath: video.path,
          outputPath: tempPath,
          params: effectiveParams,
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          frameCount: probe.durationFrames,
          frameRate: rate,
          hasAudio: probe.audio !== null,
          inputWidth: probe.width,
          inputHeight: probe.height,
          ...(headTrack === undefined ? {} : { headTrack }),
          ...(sourceSar === undefined ? {} : { sourceSar }),
        });
        await run('ffmpeg', argv, { memoryMb: PUNCH_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertPunchOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          expectedWidth: ctx.params.outputWidth,
          expectedHeight: ctx.params.outputHeight,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the punch output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished punch output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Punched ${video.path} in ${String(effectiveParams.shots?.length ?? 0)} shot(s) at ${String(ctx.params.outputWidth)}x${String(ctx.params.outputHeight)}.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'punch',
            kind: 'punch',
            kindVersion: PUNCH_NODE_VERSION,
            inputs: [
              video.key,
              ...(needsHeadTrack && headTrackInput !== undefined ? [headTrackInput.key] : []),
              ...(timelineInput === undefined ? [] : [timelineInput.key]),
            ],
          },
        },
      };
    },
  };
}

/**
 * The `punch` node kind: the shared instance planners and executors
 * register.
 */
export const punchNode: NodeKind<PunchParams, { video: 'video' }> = createPunchNode();
