import {
  DEFAULT_TRANSITION_DIRECTION,
  invalidTransitionArgument,
  transitionFramesToSeconds,
  validateTransitionSpec,
} from './model.js';
import type { TimelineTransitionSpec, TransitionDirection, TransitionKind } from './model.js';
import type { Rate } from '@cutwright/core';

/**
 * ffmpeg `xfade` mapping for timeline transitions (task P5.10):
 * the compositor chain that blends two segment streams at a join.
 * Fade, slide, wipe and zoom have exact `xfade` names; a cut maps
 * to no filter (the streams simply butt together), and blur has
 * no `xfade` equivalent, so it refuses here instead of silently
 * falling back to a different look. Seconds are formatted with
 * up to three decimals, because ffmpeg durations are decimal at
 * this boundary while every frame count stays an integer.
 */

/**
 * Formats seconds for an ffmpeg filter argument without trailing
 * noise: `1`, `2.5`, `0.133` (a 30000/1001 rate reads 0.133).
 *
 * @param seconds - Non-negative seconds.
 * @returns Decimal text ffmpeg accepts.
 */
function formatFilterSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 1000) / 1000;
  return String(rounded);
}

/**
 * Names the ffmpeg `xfade` transition for one kind and direction.
 *
 * @param kind - Transition kind.
 * @param direction - Travel direction for slide and wipe.
 * @returns The `xfade` transition name, or null for a cut.
 * @throws {CutwrightError} `CR-E6204` for blur, which `xfade` cannot do.
 */
export function ffmpegXfadeTransition(
  kind: TransitionKind,
  direction: TransitionDirection = DEFAULT_TRANSITION_DIRECTION,
): string | null {
  switch (kind) {
    case 'cut': {
      return null;
    }
    case 'fade': {
      return 'fade';
    }
    case 'slide': {
      return `slide${direction}`;
    }
    case 'wipe': {
      return `wipe${direction}`;
    }
    case 'zoom': {
      return 'zoomin';
    }
    case 'blur': {
      throw invalidTransitionArgument('A blur transition has no ffmpeg xfade equivalent.', {
        kind,
      });
    }
  }
}

/**
 * Builds the `xfade` filter for one segment join: duration is the
 * blend length and offset is the window start, both converted from
 * frames at `rate`. A cut returns null so the caller concatenates
 * the streams directly.
 *
 * @param spec - Transition on a segment join.
 * @param rate - Timeline frame rate.
 * @returns The filter text, or null for a hard cut.
 * @throws {CutwrightError} `CR-E6204` for an invalid spec, rate, or a
 *   blur transition.
 */
export function buildXfadeFilter(spec: TimelineTransitionSpec, rate: Rate): string | null {
  const window = validateTransitionSpec(spec);
  const transitionName = ffmpegXfadeTransition(spec.kind, spec.direction);
  if (transitionName === null) {
    return null;
  }
  const durationSeconds = formatFilterSeconds(transitionFramesToSeconds(spec.durationFrames, rate));
  const offsetSeconds = formatFilterSeconds(transitionFramesToSeconds(window.startFrame, rate));
  return `xfade=transition=${transitionName}:duration=${durationSeconds}:offset=${offsetSeconds}`;
}
