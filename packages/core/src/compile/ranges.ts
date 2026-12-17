import type { Layer } from '@cutwright/schema';

import { canonicalJson } from '../canonical.js';
import { CutwrightError, finding } from '../findings.js';
import type { FrameRange, Rate } from '../time.js';
import { frameRange, rangeLength, secondsToFrame, toFrame } from '../time.js';

/**
 * Matte on demand: range planning (task P8.06, feature F-93).
 *
 * Matting a whole reel with BiRefNet is the expensive path, and most
 * frames never show anything behind the person. So the compiler
 * computes, per source, only the frame ranges where a cue sits on a
 * layer that needs the person separated (`back` or `wall`), plus any
 * range a node declares it needs the person for, expands each range
 * by a handle, and merges overlaps. The matte node then runs once per
 * planned range (its cache key names the range, so adding a cue
 * mattes only the new range), and the compositor reads matte alpha
 * only inside those ranges; outside them the person is opaque over
 * the base, which is exactly what a missing matte would show anyway.
 *
 * Frames here are source frames: the caller maps timeline cue spans
 * onto their source (the compiler owns that mapping, as it does for
 * captions segments). Handles exist because a cue block fades or
 * scales in around its first frame; matting right up to the cue edge
 * would clip that motion.
 */

/**
 * Default matte handle in seconds, applied on both sides of every
 * planned range. This is the value the preset `matte.handle_s` key
 * will carry (task P8.06); until that preset key lands, callers pass
 * it explicitly through {@link MatteRangePlanOptions.handleSeconds}.
 */
export const MATTE_HANDLE_SECONDS_DEFAULT = 0.5;

/**
 * One resolved cue span in source frame space: which source it plays
 * from, the layer it renders on, and the frames it covers.
 */
export interface MatteCueSpan {
  /** Source id the span plays from, such as `take-a`. */
  sourceId: string;
  /** Graphics layer the cue renders on; only `back` and `wall` need a matte. */
  layer: Layer;
  /** Frames the cue covers on its source, end-exclusive. */
  range: FrameRange;
}

/**
 * One frame range on one source that a node declares it needs the
 * person separated for (for example a head-track or grade consumer),
 * independent of any cue layer.
 */
export interface PersonRangeRequest {
  /** Source id the range plays from. */
  sourceId: string;
  /** Frames that need the person, end-exclusive. */
  range: FrameRange;
}

/**
 * Options for {@link planMatteRanges}.
 */
export interface MatteRangePlanOptions {
  /** Rational timeline rate the handle seconds convert at. */
  rate: Rate;
  /**
   * Handle added on both sides of every range, in seconds (the
   * preset `matte.handle_s` value when wired). Defaults to
   * {@link MATTE_HANDLE_SECONDS_DEFAULT}.
   */
  handleSeconds?: number;
  /**
   * Total frames per source, used to clamp expanded ranges so a
   * handle never plans frames past the end of the source. Sources
   * absent here are clamped only at frame 0.
   */
  sourceLengths?: Readonly<Record<string, number>>;
}

/**
 * The planned matte ranges: per source id, the sorted, merged,
 * non-overlapping ranges to matte. Sources needing no matte are
 * absent, never present with an empty list.
 */
export interface MatteRangePlan {
  /** Planned ranges keyed by source id. */
  bySource: ReadonlyMap<string, readonly FrameRange[]>;
}

/**
 * Finding code for every invalid planner input (bad handle, bad
 * source length): the `E1xxx` range of `CR-E1001` invalid-time errors
 * this module already throws through the time helpers.
 */
const INVALID_RANGE_PLAN_CODE = 'CR-E1001';

/**
 * Builds the error for one invalid planner input, with the fix named
 * in plain words (constitution C4).
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
function invalidRangePlanError(message: string, hint: string): CutwrightError {
  return new CutwrightError(
    finding(INVALID_RANGE_PLAN_CODE, { message, hint }),
    // The constructor wraps a finding; severity stays error.
  );
}

/**
 * Validates one handle frame count.
 *
 * @param handleFrames - Handle to check.
 * @returns The same count validated.
 * @throws {CutwrightError} `CR-E1001` when the handle is negative or fractional.
 */
function validatedHandleFrames(handleFrames: number): number {
  if (!Number.isInteger(handleFrames) || handleFrames < 0) {
    throw invalidRangePlanError(
      `Matte handle must be a whole number of frames at or above 0; got ${String(handleFrames)}.`,
      'Pass a handle of 0 or more whole frames, converted from seconds at the timeline rate.',
    );
  }
  return handleFrames;
}

/**
 * Validates one declared source length.
 *
 * @param sourceId - Source the length belongs to, for the message.
 * @param lengthFrames - Declared total frames.
 * @returns The same count validated.
 * @throws {CutwrightError} `CR-E1001` when the length is negative or fractional.
 */
function validatedSourceLength(sourceId: string, lengthFrames: number): number {
  if (!Number.isInteger(lengthFrames) || lengthFrames < 0) {
    throw invalidRangePlanError(
      `Source "${sourceId}" length must be a whole number of frames at or above 0; got ${String(lengthFrames)}.`,
      'Pass the measured source frame count, or omit the source length to skip end clamping.',
    );
  }
  return lengthFrames;
}

/**
 * Sorts ranges by start (then end) and merges every pair that
 * overlaps or touches: touching ranges (`[10, 20)` and `[20, 35)`)
 * cover a continuous run of frames, so matting them separately would
 * plan two bridge runs for one span. Empty ranges cover no frames
 * and are dropped. The result covers exactly the same frames as the
 * input, sorted, disjoint, and separated by at least one frame.
 *
 * @param ranges - Ranges to merge, in any order.
 * @returns The merged ranges, frozen per range.
 */
export function mergeFrameRanges(ranges: readonly FrameRange[]): FrameRange[] {
  const sorted = ranges
    .filter((range) => rangeLength(range) > 0)
    .map((range) => frameRange(toFrame(range.start), toFrame(range.end)))
    .sort((first, second) => first.start - second.start || first.end - second.end);
  const merged: FrameRange[] = [];
  for (const range of sorted) {
    const current: FrameRange | undefined = merged[merged.length - 1];
    if (current === undefined || range.start > current.end) {
      merged.push(range);
    } else if (range.end > current.end) {
      // Replace the tail: ranges are frozen, so grow by rebuilding.
      merged[merged.length - 1] = frameRange(current.start, range.end);
    }
  }
  return merged;
}

/**
 * Expands one range by a handle on both sides, clamped at frame 0
 * and, when the source length is known, at the source end. A handle
 * of 0 returns the range unchanged (still clamped).
 *
 * @param range - Range to expand.
 * @param handleFrames - Whole frames added on each side.
 * @param sourceLengthFrames - Total frames of the source, when known.
 * @returns The expanded, clamped range.
 * @throws {CutwrightError} `CR-E1001` when the handle or length is invalid.
 */
export function expandFrameRange(
  range: FrameRange,
  handleFrames: number,
  sourceLengthFrames?: number,
): FrameRange {
  const handle = validatedHandleFrames(handleFrames);
  const start = Math.max(0, range.start - handle);
  let end = range.end + handle;
  if (sourceLengthFrames !== undefined) {
    const length = validatedSourceLength('source', sourceLengthFrames);
    end = Math.min(end, length);
  }
  // Clamping can only shrink the outside; a range fully inside the
  // source keeps start <= end, and a range starting past the source
  // end collapses to an empty range at the clamped end instead of
  // inverting.
  const clampedEnd = Math.max(start, end);
  return frameRange(toFrame(start), toFrame(clampedEnd));
}

/**
 * Plans the matte ranges for one edit: per source, the merged ranges
 * to matte. Cues on `back` or `wall` contribute their spans, cues on
 * `front` or `full` never do (front graphics cover the person
 * opaquely; a `full` cue drops the person by design), and every
 * person-needed range is added. Each contributing span is expanded
 * by the handle and clamped to its source length before merging, so
 * two cues whose handles meet matte in one run.
 *
 * @param cues - Resolved cue spans in source frame space.
 * @param personRanges - Ranges nodes declare they need the person for.
 * @param options - Rate, handle seconds, and optional source lengths.
 * @returns The plan, keyed by source id.
 * @throws {CutwrightError} `CR-E1001` when the handle seconds are
 *   negative or another numeric input is invalid (through the time
 *   helpers and the validators above).
 */
export function planMatteRanges(
  cues: readonly MatteCueSpan[],
  personRanges: readonly PersonRangeRequest[],
  options: MatteRangePlanOptions,
): MatteRangePlan {
  const handleSeconds = options.handleSeconds ?? MATTE_HANDLE_SECONDS_DEFAULT;
  // Ceil so any positive handle covers at least the seconds asked
  // for: at 29.97 fps a 0.5 s handle is 14.985 frames, and flooring
  // to 14 would matte slightly less than the preset promises.
  const handleFrames =
    handleSeconds === 0 ? 0 : secondsToFrame(handleSeconds, options.rate, 'ceil');
  const expandedBySource = new Map<string, FrameRange[]>();
  const addSpan = (sourceId: string, range: FrameRange): void => {
    if (rangeLength(range) === 0) {
      return;
    }
    const sourceLength = options.sourceLengths?.[sourceId];
    if (sourceLength !== undefined) {
      // A span starting at or past the known source end means the
      // caller mapped the cue onto the wrong source frames. Planning
      // nothing for it (the clamp below would collapse it to empty)
      // would composite the person opaque over the back with no error
      // anywhere, so refuse it loudly with the source named.
      const length = validatedSourceLength(sourceId, sourceLength);
      if (range.start >= length) {
        throw invalidRangePlanError(
          `Cue range for source "${sourceId}" starts at frame ${String(range.start)}, at or past the source length of ${String(length)} frames.`,
          'Map the cue onto frames inside the source, or pass the measured source length that covers it.',
        );
      }
    }
    const expanded = expandFrameRange(range, handleFrames, sourceLength);
    if (rangeLength(expanded) === 0) {
      return;
    }
    const existing = expandedBySource.get(sourceId) ?? [];
    existing.push(expanded);
    expandedBySource.set(sourceId, existing);
  };
  for (const cue of cues) {
    if (cue.layer === 'back' || cue.layer === 'wall') {
      addSpan(cue.sourceId, cue.range);
    }
  }
  for (const request of personRanges) {
    addSpan(request.sourceId, request.range);
  }
  const bySource = new Map<string, readonly FrameRange[]>();
  for (const [sourceId, ranges] of expandedBySource) {
    const merged = mergeFrameRanges(ranges);
    if (merged.length > 0) {
      bySource.set(sourceId, merged);
    }
  }
  return { bySource };
}

/**
 * Counts every frame the plan would matte, summed over sources and
 * ranges: the number a run report compares against matting the whole
 * reel.
 *
 * @param plan - The matte range plan.
 * @returns Total frames to matte.
 */
export function totalMatteFrames(plan: MatteRangePlan): number {
  let total = 0;
  for (const ranges of plan.bySource.values()) {
    for (const range of ranges) {
      total += rangeLength(range);
    }
  }
  return total;
}

/**
 * Builds the cache-key part for one planned range: the source, the
 * exact frame span, and the matte parameters (engine, device, and
 * friends) serialised canonically, so object key order never changes
 * the key. A range planned before a new cue was added keeps the same
 * key, which is what lets adding a cue matte only the new range:
 * the executor reuses every range whose key already has an output.
 *
 * @param sourceId - Source the range plays from.
 * @param range - The exact planned frame span.
 * @param matteParams - Matte parameters that change the alpha, as plain JSON data.
 * @returns The stable per-range cache key text.
 * @throws {CutwrightError} `CR-E4501` when a matte param is not plain JSON data.
 */
export function matteRangeCacheKey(
  sourceId: string,
  range: FrameRange,
  matteParams: Readonly<Record<string, unknown>>,
): string {
  return canonicalJson({
    sourceId,
    startFrame: range.start,
    endFrame: range.end,
    matte: matteParams,
  });
}
