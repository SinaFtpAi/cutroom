import { secondsToFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';

import { malformedTimelineError } from './errors.js';

/**
 * Chunk planner for the chunked render (task P8.13, F-97): splits a
 * timeline into short contiguous frame ranges that each encode as one
 * closed GOP, so a change can rebuild a few seconds instead of a reel.
 *
 * Chunk starts snap to a cut within half a second of the target
 * boundary. A cut then sits exactly on a chunk start, never a frame
 * inside one, which keeps the cut's encoder context identical whether
 * the reel is rendered whole or in chunks (architecture section 8).
 */

/**
 * One contiguous render chunk. `startFrame` is inclusive and
 * `endFrame` exclusive, so adjacent chunks share no frame.
 */
export interface ChunkRange {
  /** Zero-based position of the chunk in the plan. */
  index: number;
  /** First timeline frame the chunk renders. */
  startFrame: number;
  /** First timeline frame after the chunk. */
  endFrame: number;
}

/** Options for {@link planRenderChunks}. */
export interface PlanRenderChunksOptions {
  /** Total frames of the timeline, at least 1. */
  frameCount: number;
  /** Timeline frame rate; converts the second-based targets to frames. */
  frameRate: Rate;
  /**
   * Cut frames to snap chunk starts to. Frames outside
   * `1..frameCount-1` are ignored, and duplicates count once.
   */
  cutFrames?: readonly number[];
  /** Target chunk length in seconds; 2 s is the F-97 default. */
  targetSeconds?: number;
  /** Farthest a chunk start may move to meet a cut, in seconds. */
  snapSeconds?: number;
}

/**
 * Rounds a second value to whole frames at a frame rate through the
 * core converter, so ties round to even like every other timeline
 * conversion instead of the planner inventing a second rule.
 *
 * @param seconds - Duration in seconds.
 * @param frameRate - Rate to convert at.
 * @returns The nearest whole frame count.
 */
function secondsToFrameCount(seconds: number, frameRate: Rate): number {
  return Number(secondsToFrame(seconds, frameRate, 'nearest'));
}

/**
 * Validates the planner boundary values before any frame is placed.
 *
 * @param options - Planner options to validate.
 * @throws {CutwrightError} CR-E4102 when the frame count or rate is not a
 *   positive whole number, or a duration is negative or not finite.
 */
function assertPlannerOptions(options: PlanRenderChunksOptions): void {
  const { frameCount, frameRate, targetSeconds = 2, snapSeconds = 0.5 } = options;
  if (!Number.isInteger(frameCount) || frameCount < 1) {
    throw malformedTimelineError(
      `Chunk planning needs a positive whole frame count; got ${String(frameCount)}.`,
      { frameCount },
    );
  }
  const ratePartsValid =
    Number.isInteger(frameRate.num) &&
    Number.isInteger(frameRate.den) &&
    frameRate.num > 0 &&
    frameRate.den > 0;
  if (!ratePartsValid) {
    throw malformedTimelineError(
      `Chunk planning needs a positive whole-number frame rate; got ${String(frameRate.num)}/${String(frameRate.den)}.`,
      { frameRate },
    );
  }
  for (const [label, value] of [
    ['targetSeconds', targetSeconds],
    ['snapSeconds', snapSeconds],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw malformedTimelineError(
        `Chunk planning needs a non-negative ${label}; got ${String(value)}.`,
        { [label]: value },
      );
    }
  }
}

/**
 * Picks the cut frame nearest one nominal chunk start, within the snap
 * window, that still leaves a non-empty chunk after the previous one.
 * Ties choose the earlier cut so the plan is deterministic.
 *
 * @param nominalStart - Unsnapped chunk start in frames.
 * @param previousStart - Start of the chunk before this one.
 * @param cutFrames - Sorted interior cut frames.
 * @param snapFrames - Half-width of the snap window in frames.
 * @param frameCount - Total timeline frames; a cut at the last frame
 *   would create an empty tail chunk and never snaps.
 * @returns The snapped start, or the nominal start when no cut fits.
 */
function snapStartToCut(
  nominalStart: number,
  previousStart: number,
  cutFrames: readonly number[],
  snapFrames: number,
  frameCount: number,
): number {
  let bestCut: number | undefined;
  for (const cutFrame of cutFrames) {
    if (cutFrame <= previousStart || cutFrame >= frameCount) {
      continue;
    }
    if (Math.abs(cutFrame - nominalStart) > snapFrames) {
      continue;
    }
    if (
      bestCut === undefined ||
      Math.abs(cutFrame - nominalStart) < Math.abs(bestCut - nominalStart) ||
      (Math.abs(cutFrame - nominalStart) === Math.abs(bestCut - nominalStart) && cutFrame < bestCut)
    ) {
      bestCut = cutFrame;
    }
  }
  return bestCut ?? nominalStart;
}

/**
 * Plans the render chunks of one timeline: about `targetSeconds` long,
 * split on frame boundaries, with every start snapped to a nearby cut.
 *
 * @param options - Frame count, rate, cuts and chunk targets.
 * @returns Contiguous chunks in timeline order; each is at least one
 *   frame, and the ranges together cover exactly `frameCount`.
 * @throws {CutwrightError} CR-E4102 when an option is not a valid value.
 */
export function planRenderChunks(options: PlanRenderChunksOptions): ChunkRange[] {
  assertPlannerOptions(options);
  const { frameCount, frameRate } = options;
  const targetSeconds = options.targetSeconds ?? 2;
  const snapSeconds = options.snapSeconds ?? 0.5;
  const chunkFrames = Math.max(1, secondsToFrameCount(targetSeconds, frameRate));
  const snapFrames = Math.max(0, secondsToFrameCount(snapSeconds, frameRate));
  const cutFrames = [...new Set(options.cutFrames ?? [])]
    .filter((cutFrame) => Number.isInteger(cutFrame))
    .sort((firstCut, secondCut) => firstCut - secondCut);

  const starts: number[] = [0];
  for (let nominalStart = chunkFrames; nominalStart < frameCount; nominalStart += chunkFrames) {
    const previousStart = starts[starts.length - 1] ?? 0;
    const snappedStart = snapStartToCut(
      nominalStart,
      previousStart,
      cutFrames,
      snapFrames,
      frameCount,
    );
    // A snap onto the previous chunk start would make an empty chunk;
    // skipping the nominal start keeps the plan contiguous instead.
    if (snappedStart > previousStart) {
      starts.push(snappedStart);
    }
  }

  return starts.map((startFrame, index) => ({
    index,
    startFrame,
    endFrame: index + 1 < starts.length ? (starts[index + 1] ?? frameCount) : frameCount,
  }));
}
