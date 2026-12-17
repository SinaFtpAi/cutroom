import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Asset, Finding, NodeContext, NodeKind } from '@cutwright/core';
import { CutwrightError, finding, toFrame } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { z } from 'zod';

import type { HeadTrackDocument } from './head-track.js';
import { HeadTrackDocumentSchema } from './head-track.js';
import { displayedSize } from './internal/media-helpers.js';
import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { punchCropRectangle } from './punch.js';
import type { PunchHeadTrackFrame } from './punch.js';

/**
 * The `reframe` node kind (task P4.09, feature F-37): crop windows per
 * export preset from the smoothed head track. One video output cannot
 * hold both the 4:5 and the 3:4 crops, so this node writes the windows
 * as data (`reframe-windows.json`, output port `windows`) and the
 * export node crops from them for non-9:16 presets (task P6.05 owns
 * that wiring and the `exports.yaml` safe zones). Until then the
 * button-column share and the safe-area shares below are this node's
 * params and constants, documented where they are declared.
 *
 * Placement follows a deadband, the way a broadcast auto-reframe
 * behaves: the crop window is centred on the face point of the first
 * frame, then held still while the smoothed face point stays inside
 * the safe area of the crop, and moved only as far as needed when the
 * point leaves it. A following crop that recentres every frame would
 * pan constantly behind a talking head; a window that never moves
 * would lose the face when the speaker drifts. The face point is the
 * head-track contract point (centre x share, top y share): the track
 * carries no face extent, so "the face inside the crop" is checked at
 * that point, with the safe-area margins below standing in for the
 * face around it.
 *
 * When no placement can keep the point in the safe area (a face in
 * the right-hand button column of a full-width crop is the common
 * case), the best clamped window is still emitted and a `CR-W3601`
 * warning names the preset, the reason and every impossible frame.
 */

/**
 * Memory cap for one reframe run, in megabytes: probing the source and
 * planning windows over its frames is arithmetic over one JSON track,
 * so the compiler's provisional 1024 MB declaration for this kind
 * stands. Probing decodes no frame, so no heavy lock or 4K decoder
 * slot is declared.
 */
export const REFRAME_MEMORY_MB = 1024;

/**
 * Version of this node kind; bumped when its output can change.
 */
const REFRAME_NODE_VERSION = '1' as const;

/**
 * Finding code for a frame where no crop window can keep the face in
 * the safe area (task P4.09 names this code, with the frames).
 */
export const REFRAME_IMPOSSIBLE_CODE = 'CR-W3601' as const;

/**
 * Finding code for invalid reframe inputs handed to the pure planner
 * (direct callers bypass the params schema, as in punch).
 */
export const REFRAME_INVALID_CODE = 'CR-E3601' as const;

/**
 * Default share of the export width taken by the right-hand button
 * column (the reel overlay buttons): a face point at or beyond
 * `1 - share` of the crop width sits under the buttons. Provisional
 * until the P6.05 `exports.yaml` safe zones own the value per preset;
 * a preset may override it with `buttonColumnShare`.
 */
export const REFRAME_DEFAULT_BUTTON_COLUMN_SHARE = 0.15;

/**
 * Largest button-column share the schema accepts. Above 0.8 the
 * button column's left edge (`1 - share` of the crop width) sits left
 * of the 0.2 safe-left edge below, so the interval a face point can
 * rest in is inverted and the deadband would move the window to one
 * edge on one frame and the other edge on the next. The planner
 * refuses tighter cases too: a deadband under the 2 px even-snap
 * quantum (which the schema cap still allows, including 0.8 itself,
 * where the deadband is 0 px) cannot hold a snapped origin either.
 */
export const REFRAME_MAX_BUTTON_COLUMN_SHARE = 0.8;

/**
 * Safe-area shares of the crop for the face point, left and vertical.
 * The left share keeps the point a fifth of the crop width from the
 * left edge; the right edge is the button column above, not a share
 * here. Provisional with the button share until P6.05, for the same
 * reason: one tested default beats a second config surface nobody
 * reads yet.
 */
export const REFRAME_SAFE_LEFT_SHARE = 0.2;

/** Safe-area top share of the crop height for the face point. */
export const REFRAME_SAFE_TOP_SHARE = 0.1;

/** Safe-area bottom share of the crop height for the face point. */
export const REFRAME_SAFE_BOTTOM_SHARE = 0.9;

/**
 * Default smoothing radius in frames for the dense face track: a
 * moving average over plus/minus this many frames (about half a
 * second each way at 30 fps) removes single-frame tracking jitter
 * while still following a real lean. The head-track node already
 * limits jumps to 40 px; this smoothing is what keeps the crop from
 * breathing on the residue.
 */
export const REFRAME_DEFAULT_SMOOTHING_RADIUS_FRAMES = 15;

/**
 * One export preset to plan a crop window for: its delivery size (the
 * aspect comes from width/height; the export node scales the crop to
 * exactly this size) and the share of its width taken by the
 * right-hand button column.
 */
export const ReframePresetSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .describe('Preset id written to the windows document, such as feed45.'),
  width: z.number().int().positive().describe('Export width in pixels, such as 1080.'),
  height: z.number().int().positive().describe('Export height in pixels, such as 1350 for 4:5.'),
  buttonColumnShare: z
    .number()
    .min(0)
    .max(REFRAME_MAX_BUTTON_COLUMN_SHARE)
    .default(REFRAME_DEFAULT_BUTTON_COLUMN_SHARE)
    .describe('Share of the export width taken by the right-hand button column.'),
});

/**
 * Parsed reframe preset.
 */
export type ReframePreset = z.infer<typeof ReframePresetSchema>;

/**
 * Params of the `reframe` node kind: the export presets to plan
 * windows for (the feed 4:5 and 3:4 sizes at the 1080 delivery width
 * by default, the sizes task P4.09 names) and the smoothing radius of
 * the dense face track. The compiler's planned entry for this kind
 * passes only the rate today; the preset-aware wiring lands with the
 * P6.05 export node, so these params are the node's own contract
 * until then (the head-track node did the same ahead of its wiring).
 */
export const ReframeParamsSchema = z.strictObject({
  presets: z
    .array(ReframePresetSchema)
    .min(1)
    .default([
      {
        id: 'feed45',
        width: 1080,
        height: 1350,
        buttonColumnShare: REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
      },
      {
        id: 'feed34',
        width: 1080,
        height: 1440,
        buttonColumnShare: REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
      },
    ])
    .describe('Export presets to plan crop windows for, in document order.'),
  smoothingRadiusFrames: z
    .number()
    .int()
    .nonnegative()
    .default(REFRAME_DEFAULT_SMOOTHING_RADIUS_FRAMES)
    .describe('Moving-average radius, in frames, applied to the dense face track.'),
});

/**
 * Parsed params of the `reframe` node kind.
 */
export type ReframeParams = z.infer<typeof ReframeParamsSchema>;

/**
 * One per-frame crop window in source pixels: the rectangle of the
 * source frame at `frame`, in the even-snapped geometry the punch
 * crop uses, so an export crop from these numbers is the geometry
 * the encode actually uses.
 */
export const ReframeWindowFrameSchema = z.strictObject({
  frame: z.number().int().nonnegative().describe('Timeline frame number.'),
  x: z.number().int().nonnegative().describe('Left edge of the crop in source pixels.'),
  y: z.number().int().nonnegative().describe('Top edge of the crop in source pixels.'),
  width: z.number().int().positive().describe('Crop width in source pixels.'),
  height: z.number().int().positive().describe('Crop height in source pixels.'),
});

/**
 * Parsed per-frame crop window.
 */
export type ReframeWindowFrame = z.infer<typeof ReframeWindowFrameSchema>;

/**
 * The windows of one export preset: the constant crop size and one
 * window per source frame, in frame order.
 */
export const ReframePresetWindowsSchema = z.strictObject({
  id: z.string().min(1).describe('Preset id, as declared in params.'),
  width: z.number().int().positive().describe('Export width in pixels.'),
  height: z.number().int().positive().describe('Export height in pixels.'),
  cropWidth: z.number().int().positive().describe('Crop width in source pixels.'),
  cropHeight: z.number().int().positive().describe('Crop height in source pixels.'),
  frames: z.array(ReframeWindowFrameSchema).describe('One crop window per source frame.'),
});

/**
 * Parsed per-preset windows document section.
 */
export type ReframePresetWindows = z.infer<typeof ReframePresetWindowsSchema>;

/**
 * The `reframe-windows.json` document this node writes and the export
 * node reads: version 1, the source picture size the windows were
 * planned against, and per-preset windows.
 */
export const ReframeWindowsDocumentSchema = z.strictObject({
  version: z.literal(1),
  source: z.strictObject({
    width: z.number().int().positive().describe('Source width in pixels.'),
    height: z.number().int().positive().describe('Source height in pixels.'),
  }),
  presets: z.array(ReframePresetWindowsSchema),
});

/**
 * Parsed reframe windows document written by this node.
 */
export type ReframeWindowsDocument = z.infer<typeof ReframeWindowsDocumentSchema>;

/**
 * One dense face point of the smoothed track: the head centre x share
 * and head top y share of one source frame, interpolated across
 * person-free gaps and moving-averaged over the smoothing radius.
 */
export interface ReframeFacePoint {
  /** Timeline frame number. */
  frame: number;
  /** Head centre as a share of the source width, 0 to 1. */
  xShare: number;
  /** Head top as a share of the source height, 0 to 1. */
  yShare: number;
}

/**
 * Why a frame could not be kept in the safe area: the face sits in
 * the right-hand button column, outside the safe area for another
 * reason (a clamped window edge), or no head track exists at all.
 */
export type ReframeImpossibleReason = 'button-column' | 'outside-safe-area' | 'head-not-tracked';

/**
 * Options for {@link planReframeWindows}.
 */
export interface PlanReframeWindowsOptions {
  /** Source picture width in pixels. */
  sourceWidth: number;
  /** Source picture height in pixels. */
  sourceHeight: number;
  /** Exact number of source frames the windows must cover. */
  totalFrames: number;
  /** Head track document (shares; person-free frames omitted). */
  headTrack: HeadTrackDocument;
  /** Export presets to plan windows for, in document order. */
  presets: readonly ReframePreset[];
  /** Moving-average radius in frames; 0 keeps the interpolated track. */
  smoothingRadiusFrames: number;
}

/**
 * The result of {@link planReframeWindows}: the windows document plus
 * one CR-W3601 finding per preset and impossibility reason.
 */
export interface ReframePlan {
  /** The windows document to write. */
  document: ReframeWindowsDocument;
  /** CR-W3601 warnings for frames no placement could satisfy. */
  findings: Finding[];
}

/**
 * Builds the CR-E3601 error for one invalid planner input.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function reframeInvalid(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(
    finding(REFRAME_INVALID_CODE, {
      message,
      hint: 'Fix the reframe input named in the message, then run the node again.',
      data,
    }),
  );
}

/**
 * Throws CR-E3601 unless a value is a positive whole number.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 */
function requirePositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw reframeInvalid(`${label} must be a positive whole number; got ${String(value)}.`, {
      field: label,
      value,
    });
  }
}

/**
 * Throws CR-E3601 unless a value is a finite share from 0 to 1.
 *
 * @param value - Share to check.
 * @param label - Argument name for error messages.
 * @param data - Extra machine-readable details.
 */
function requireShare(value: number, label: string, data: Record<string, unknown>): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw reframeInvalid(`${label} must be a share between 0 and 1; got ${String(value)}.`, {
      ...data,
      field: label,
      value,
    });
  }
}

/**
 * Rebuilds a dense, smoothed face track from the sparse head track:
 * one point per source frame, linearly interpolated between tracked
 * entries, held at the ends, then moving-averaged over the radius.
 * The head-track node omits person-free frames, so gaps are normal
 * input, not an error; an empty track yields no points (the planner
 * then centres its windows and warns CR-W3601 head-not-tracked).
 * Direct callers bypass the head-track schema, so frames and shares
 * are re-checked here (the punch precedent).
 *
 * @param frames - Tracked entries (any order; sorted here).
 * @param totalFrames - Exact source frame count to densify to.
 * @param smoothingRadiusFrames - Moving-average radius; 0 interpolates only.
 * @returns One face point per frame, in frame order, or [] when untracked.
 * @throws {CutwrightError} CR-E3601 for a non-positive frame count, a
 *   negative or non-whole radius, a duplicate or malformed track
 *   entry, or a share outside 0 to 1.
 */
export function denseSmoothedFacePoints(
  frames: readonly PunchHeadTrackFrame[],
  totalFrames: number,
  smoothingRadiusFrames: number,
): ReframeFacePoint[] {
  requirePositiveInt(totalFrames, 'totalFrames');
  if (!Number.isInteger(smoothingRadiusFrames) || smoothingRadiusFrames < 0) {
    throw reframeInvalid(
      `Smoothing radius must be a whole number of frames at or above 0; got ${String(smoothingRadiusFrames)}.`,
      { field: 'smoothingRadiusFrames', value: smoothingRadiusFrames },
    );
  }
  const sorted = [...frames].sort((first, second) => first.frame - second.frame);
  for (const [index, entry] of sorted.entries()) {
    if (!Number.isInteger(entry.frame) || entry.frame < 0) {
      throw reframeInvalid(
        `Head track frame must be a whole frame number of 0 or more; got ${String(entry.frame)}.`,
        { field: 'frame', value: entry.frame },
      );
    }
    requireShare(entry.x_share, 'Head track x share', { frame: entry.frame });
    requireShare(entry.y_share, 'Head track y share', { frame: entry.frame });
    const previous = sorted[index - 1];
    if (previous?.frame === entry.frame) {
      throw reframeInvalid(`Head track holds two entries at frame ${String(entry.frame)}.`, {
        field: 'frame',
        value: entry.frame,
        reason: 'duplicate-track-frame',
      });
    }
  }
  if (sorted.length === 0) {
    return [];
  }
  // Dense reconstruction: walk the sorted entries once, holding the
  // ends and interpolating linearly between neighbours, so a
  // person-free gap crosses at walking pace instead of teleporting
  // the crop when the person reappears.
  const dense: ReframeFacePoint[] = [];
  let segmentIndex = 0;
  for (let frameNumber = 0; frameNumber < totalFrames; frameNumber += 1) {
    while (
      segmentIndex + 1 < sorted.length &&
      (sorted[segmentIndex + 1]?.frame ?? Number.POSITIVE_INFINITY) <= frameNumber
    ) {
      segmentIndex += 1;
    }
    const startEntry = sorted[segmentIndex] ?? sorted[0];
    if (startEntry === undefined) {
      return [];
    }
    const endEntry = sorted[segmentIndex + 1];
    if (frameNumber <= startEntry.frame || endEntry === undefined) {
      dense.push({ frame: frameNumber, xShare: startEntry.x_share, yShare: startEntry.y_share });
      continue;
    }
    const span = endEntry.frame - startEntry.frame;
    const fraction = span === 0 ? 0 : (frameNumber - startEntry.frame) / span;
    dense.push({
      frame: frameNumber,
      xShare: startEntry.x_share + (endEntry.x_share - startEntry.x_share) * fraction,
      yShare: startEntry.y_share + (endEntry.y_share - startEntry.y_share) * fraction,
    });
  }
  if (smoothingRadiusFrames === 0) {
    return dense;
  }
  // Moving average via prefix sums: O(n) for any radius, with the
  // window clamped at the track ends (a shorter average there, not a
  // repeat of the edge point, so the ends keep their measured place).
  const prefixX = [0];
  const prefixY = [0];
  for (const point of dense) {
    prefixX.push((prefixX.at(-1) ?? 0) + point.xShare);
    prefixY.push((prefixY.at(-1) ?? 0) + point.yShare);
  }
  return dense.map((point, index) => {
    const lowIndex = Math.max(0, index - smoothingRadiusFrames);
    const highIndex = Math.min(dense.length - 1, index + smoothingRadiusFrames);
    const count = highIndex - lowIndex + 1;
    return {
      frame: point.frame,
      xShare: ((prefixX[highIndex + 1] ?? 0) - (prefixX[lowIndex] ?? 0)) / count,
      yShare: ((prefixY[highIndex + 1] ?? 0) - (prefixY[lowIndex] ?? 0)) / count,
    };
  });
}

/**
 * Moves one window origin along one axis the least amount that puts
 * the face point back inside the safe interval, clamps it inside the
 * source, and snaps it to even pixels in the direction of the move:
 * snapping down after a rightward move would push the face back past
 * the edge the move just cleared, so the snap follows the move (the
 * punch even snap, direction-aware). An origin the clamp pins at an
 * odd bound stays odd; the caller records the frame as impossible
 * when the point is still outside after this.
 *
 * @param origin - Current window origin on this axis, in pixels.
 * @param facePx - Face point on this axis, in source pixels.
 * @param safeMinPx - Smallest allowed face offset inside the window.
 * @param safeMaxPx - Largest allowed face offset inside the window.
 * @param maxOrigin - Largest origin that keeps the window in the source.
 * @returns The new origin in pixels.
 */
function adjustAxisOrigin(
  origin: number,
  facePx: number,
  safeMinPx: number,
  safeMaxPx: number,
  maxOrigin: number,
): number {
  const faceOffsetPx = facePx - origin;
  let desiredOrigin = origin;
  if (faceOffsetPx < safeMinPx) {
    desiredOrigin = origin - (safeMinPx - faceOffsetPx);
  } else if (faceOffsetPx > safeMaxPx) {
    desiredOrigin = origin + (faceOffsetPx - safeMaxPx);
  }
  const clampedOrigin = Math.min(maxOrigin, Math.max(0, desiredOrigin));
  if (clampedOrigin > origin) {
    return Math.min(maxOrigin, Math.ceil(clampedOrigin / 2) * 2);
  }
  if (clampedOrigin < origin) {
    return Math.max(0, Math.floor(clampedOrigin / 2) * 2);
  }
  return clampedOrigin;
}

/**
 * Builds the CR-W3601 warnings for one preset's impossible frames,
 * grouped by reason so each finding names one cause with its frames.
 *
 * @param presetId - Preset id written to every finding.
 * @param impossibleFrames - Frame numbers per reason, in frame order.
 * @returns One finding per reason present.
 */
function impossibleFindings(
  presetId: string,
  impossibleFrames: ReadonlyMap<ReframeImpossibleReason, readonly number[]>,
): Finding[] {
  const messages: Record<ReframeImpossibleReason, string> = {
    'button-column': 'cannot keep the face clear of the right-hand button column',
    'outside-safe-area': 'cannot keep the face inside the safe area of the crop',
    'head-not-tracked': 'has no head track to keep the face inside its crop',
  };
  const hints: Record<ReframeImpossibleReason, string> = {
    'button-column':
      'Move the speaker left in the frame, or accept the overlap with the right-hand buttons on the flagged frames.',
    'outside-safe-area':
      'Move the speaker toward the centre of the frame, or widen the export preset crop on the flagged frames.',
    'head-not-tracked': 'Run the head-track node so a head track exists, then run reframe again.',
  };
  const findings: Finding[] = [];
  for (const [reason, frames] of impossibleFrames) {
    if (frames.length === 0) {
      continue;
    }
    const firstFrame = frames[0] ?? 0;
    findings.push(
      finding(REFRAME_IMPOSSIBLE_CODE, {
        message: `Reframe preset "${presetId}" ${messages[reason]} on ${String(frames.length)} frame(s).`,
        hint: hints[reason],
        location: { frame: toFrame(firstFrame) },
        data: { presetId, reason, frames: [...frames], frameCount: frames.length },
      }),
    );
  }
  return findings;
}

/**
 * Plans the per-preset crop windows for one source picture. Pure:
 * the same options always give the same document and findings. The
 * crop size of each preset is the largest rectangle of its aspect
 * inside the source, centred on the first face point exactly as the
 * punch crop computes it ({@link punchCropRectangle}, zoom 1), so a
 * reframe window and a punch crop of the same preset agree; the
 * deadband then holds or moves that window per frame.
 *
 * Runs past 50 lines on purpose: validation, densification and the
 * per-preset deadband pass share the smoothed points and the
 * impossible-frame groups, so splitting them would only pass that
 * state between helpers (the shape the other planner functions in
 * this package take).
 *
 * @param options - Source size, frame count, head track and presets.
 * @returns The windows document and the CR-W3601 findings.
 * @throws {CutwrightError} CR-E3601 for an invalid source size, frame
 *   count, preset list (empty, duplicate ids, bad sizes or button
 *   shares, including a share whose safe deadband on the crop is
 *   below 2 px) or head track entry; CR-E3003 from the punch crop when
 *   the source is too small for a 2 px crop at a preset aspect.
 */
export function planReframeWindows(options: PlanReframeWindowsOptions): ReframePlan {
  requirePositiveInt(options.sourceWidth, 'sourceWidth');
  requirePositiveInt(options.sourceHeight, 'sourceHeight');
  requirePositiveInt(options.totalFrames, 'totalFrames');
  if (options.presets.length === 0) {
    throw reframeInvalid('Reframe needs at least one export preset.', {
      field: 'presets',
      value: options.presets.length,
    });
  }
  const presetIds = new Set<string>();
  for (const preset of options.presets) {
    if (typeof preset.id !== 'string' || preset.id.trim() === '') {
      throw reframeInvalid('Reframe preset id must be a non-empty string.', {
        field: 'presets.id',
        value: preset.id,
      });
    }
    if (presetIds.has(preset.id)) {
      throw reframeInvalid(`Reframe presets hold two entries with id "${preset.id}".`, {
        field: 'presets.id',
        value: preset.id,
        reason: 'duplicate-preset-id',
      });
    }
    presetIds.add(preset.id);
    requirePositiveInt(preset.width, `Preset ${preset.id} width`);
    requirePositiveInt(preset.height, `Preset ${preset.id} height`);
    if (
      typeof preset.buttonColumnShare !== 'number' ||
      !Number.isFinite(preset.buttonColumnShare) ||
      preset.buttonColumnShare < 0 ||
      preset.buttonColumnShare > REFRAME_MAX_BUTTON_COLUMN_SHARE
    ) {
      throw reframeInvalid(
        `Preset ${preset.id} button column share must be between 0 and ${String(REFRAME_MAX_BUTTON_COLUMN_SHARE)}; got ${String(preset.buttonColumnShare)}.`,
        {
          field: 'presets.buttonColumnShare',
          value: preset.buttonColumnShare,
          presetId: preset.id,
        },
      );
    }
  }
  const points = denseSmoothedFacePoints(
    options.headTrack.frames,
    options.totalFrames,
    options.smoothingRadiusFrames,
  );
  const findings: Finding[] = [];
  const presetDocuments: ReframePresetWindows[] = [];
  for (const preset of options.presets) {
    const firstPoint = points[0] ?? { xShare: 0.5, yShare: 0.5 };
    const initialRectangle = punchCropRectangle({
      sourceWidth: options.sourceWidth,
      sourceHeight: options.sourceHeight,
      zoom: 1,
      anchorXShare: firstPoint.xShare,
      anchorYShare: firstPoint.yShare,
      outputWidth: preset.width,
      outputHeight: preset.height,
    });
    const cropWidth = initialRectangle.width;
    const cropHeight = initialRectangle.height;
    const maxOriginX = options.sourceWidth - cropWidth;
    const maxOriginY = options.sourceHeight - cropHeight;
    const safeLeftPx = REFRAME_SAFE_LEFT_SHARE * cropWidth;
    const safeRightPx = (1 - preset.buttonColumnShare) * cropWidth;
    const safeTopPx = REFRAME_SAFE_TOP_SHARE * cropHeight;
    const safeBottomPx = REFRAME_SAFE_BOTTOM_SHARE * cropHeight;
    // The even snap moves an origin by up to 2 px, so a deadband under
    // 2 px cannot hold a static face: the snap that clears the right
    // edge pushes the point past the left edge and the next frame
    // snaps back, alternating the window every frame. Refuse the
    // preset instead of emitting an oscillating plan.
    const safeDeadbandPx = safeRightPx - safeLeftPx;
    if (safeDeadbandPx < 2) {
      throw reframeInvalid(
        `Preset ${preset.id} button column share ${String(preset.buttonColumnShare)} leaves a safe-area deadband of ${String(safeDeadbandPx)} px, below the 2 px even-snap quantum.`,
        {
          field: 'presets.buttonColumnShare',
          value: preset.buttonColumnShare,
          presetId: preset.id,
          cropWidth,
          safeLeftPx,
          safeRightPx,
          deadbandPx: safeDeadbandPx,
        },
      );
    }
    const impossibleFrames = new Map<ReframeImpossibleReason, number[]>();
    const recordImpossible = (reason: ReframeImpossibleReason, frame: number): void => {
      const framesForReason = impossibleFrames.get(reason) ?? [];
      framesForReason.push(frame);
      impossibleFrames.set(reason, framesForReason);
    };
    let windowX = initialRectangle.x;
    let windowY = initialRectangle.y;
    const windows: ReframeWindowFrame[] = [];
    for (let frameNumber = 0; frameNumber < options.totalFrames; frameNumber += 1) {
      const point = points[frameNumber];
      if (point === undefined) {
        // No track at all: the centred window stands for every frame,
        // and the finding below names every frame it covers.
        recordImpossible('head-not-tracked', frameNumber);
      } else {
        const faceXPx = point.xShare * options.sourceWidth;
        const faceYPx = point.yShare * options.sourceHeight;
        windowX = adjustAxisOrigin(windowX, faceXPx, safeLeftPx, safeRightPx, maxOriginX);
        windowY = adjustAxisOrigin(windowY, faceYPx, safeTopPx, safeBottomPx, maxOriginY);
        const exportXPx = faceXPx - windowX;
        const exportYPx = faceYPx - windowY;
        if (exportXPx > safeRightPx) {
          recordImpossible('button-column', frameNumber);
        } else if (exportXPx < safeLeftPx || exportYPx < safeTopPx || exportYPx > safeBottomPx) {
          recordImpossible('outside-safe-area', frameNumber);
        }
      }
      windows.push({
        frame: frameNumber,
        x: windowX,
        y: windowY,
        width: cropWidth,
        height: cropHeight,
      });
    }
    findings.push(...impossibleFindings(preset.id, impossibleFrames));
    presetDocuments.push({
      id: preset.id,
      width: preset.width,
      height: preset.height,
      cropWidth,
      cropHeight,
      frames: windows,
    });
  }
  return {
    document: {
      version: 1,
      source: { width: options.sourceWidth, height: options.sourceHeight },
      presets: presetDocuments,
    },
    findings,
  };
}

/**
 * Creates the `reframe` node kind: probes the video for its size and
 * frame count, reads the head-track input at its boundary, plans the
 * windows, forwards every CR-W3601 warning to the context sink (the
 * export still proceeds with the best clamped windows), and stamps
 * `reframe-windows.json` under `tmpDir`. Deterministic: the same
 * inputs always produce the same bytes.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must check both inputs, probe the source,
 * read and parse the track, plan, report, and stamp its asset in one
 * dispatch (the same shape as the other node kinds in this package).
 *
 * @returns The `reframe` node kind.
 */
export function createReframeNode(): NodeKind<ReframeParams, { windows: 'json' }> {
  return {
    kind: 'reframe',
    version: REFRAME_NODE_VERSION,
    params: ReframeParamsSchema,
    inputs: { video: 'video', headTrack: 'json' },
    outputs: { windows: 'json' },
    resources: { memoryMb: REFRAME_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<ReframeParams>): Promise<Record<'windows', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The reframe node has no video input.',
          'Connect a video asset to the video input of the reframe node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const headTrackInput = ctx.inputs.headTrack;
      if (headTrackInput === undefined) {
        throw processFailure(
          'The reframe node has no head track input.',
          'Connect a head track json asset to the headTrack input of the reframe node.',
          { reason: 'missing-input', input: 'headTrack' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null || probe.durationFrames < 1) {
        throw processFailure(
          `Media file has no usable picture to reframe: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            reason: displayed === null ? 'no-picture-size' : 'no-frames',
            path: video.path,
          },
        );
      }
      let trackText: string;
      try {
        trackText = await readFile(headTrackInput.path, { encoding: 'utf8', signal: ctx.signal });
      } catch (error) {
        throw processFailure(
          'The head track input of the reframe node could not be read.',
          'Check that the head track asset exists and is readable, then run the node again.',
          { reason: 'unreadable-head-track', path: headTrackInput.path },
          error,
        );
      }
      let trackJson: unknown;
      try {
        trackJson = JSON.parse(trackText) as unknown;
      } catch (error) {
        throw processFailure(
          'The head track input of the reframe node is not valid JSON.',
          'Regenerate the head track asset, or fix its JSON, then run the node again.',
          { reason: 'invalid-head-track-json', path: headTrackInput.path },
          error,
        );
      }
      const parsedTrack = HeadTrackDocumentSchema.safeParse(trackJson);
      if (!parsedTrack.success) {
        throw processFailure(
          'The head track input of the reframe node is not a version 1 head track document.',
          'Regenerate the head track asset with the head-track node, then run the node again.',
          { reason: 'invalid-head-track-document', path: headTrackInput.path },
        );
      }
      const plan = planReframeWindows({
        sourceWidth: displayed.width,
        sourceHeight: displayed.height,
        totalFrames: Number(probe.durationFrames),
        headTrack: parsedTrack.data,
        presets: ctx.params.presets,
        smoothingRadiusFrames: ctx.params.smoothingRadiusFrames,
      });
      for (const item of plan.findings) {
        ctx.findings.add(item);
      }
      const outputPath = join(ctx.tmpDir, 'out', 'reframe-windows.json');
      const tempPath = join(ctx.tmpDir, 'out', 'reframe-windows.json.tmp');
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(plan.document)}\n`, 'utf8');
      await rename(tempPath, outputPath);
      const windowsAsset = await stampJsonAsset({
        outputPath,
        assetType: 'json',
        node: 'reframe',
        kind: 'reframe',
        kindVersion: REFRAME_NODE_VERSION,
        inputs: [video.key, headTrackInput.key],
        outputName: 'windows',
        toolName: 'reframe',
      });
      const impossibleFrameCount = plan.findings.reduce(
        (total, item) => total + (Array.isArray(item.data?.frames) ? item.data.frames.length : 0),
        0,
      );
      ctx.log.info(
        `Reframe: ${String(plan.document.presets.length)} preset(s) over ${String(Number(probe.durationFrames))} frame(s), ${String(impossibleFrameCount)} impossible frame(s) (sha ${windowsAsset.sha256.slice(0, 12)}).`,
      );
      return { windows: windowsAsset };
    },
  };
}

/**
 * The `reframe` node kind, ready to register.
 */
export const reframeNode: NodeKind<ReframeParams, { windows: 'json' }> = createReframeNode();
