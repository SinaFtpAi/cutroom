import { CutwrightError, finding } from '@cutwright/core';
import type { Rate } from '@cutwright/core';

/**
 * Timeline transition model (task P5.10, feature F-48): the six
 * segment-join kinds a spec may name, the symmetric window each
 * timed kind straddles around its join frame, and the constants
 * the flash lint enforces. Pure values only; per-frame state lives
 * in `evaluate.ts`, the flash lint in `flash.ts`, and the ffmpeg
 * mapping in `ffmpeg.ts`.
 */

/**
 * Finding code for an invalid transition argument. Shared with the
 * layer-render codes registered by P5.09, so every render input
 * error keeps one code and one hint.
 */
export const TRANSITION_INVALID_ARGUMENT_CODE = 'CR-E6204';

/** Finding code for the flash lint (task P5.10), registered in P5.10. */
export const TRANSITION_FLASH_CODE = 'CR-W6201';

/**
 * Shortest timed transition, in frames. Shorter blends read as a
 * flash (task P5.10 flash rule); hard cuts are exempt because they
 * carry no blend at all.
 */
export const MIN_TRANSITION_FRAMES = 4;

/** Most timed transitions allowed inside any one-second window. */
export const MAX_FLASH_PER_SECOND = 3;

/**
 * Peak blur at a transition midpoint, in CSS pixels. Named here so
 * the timeline evaluator and the blur block share one value
 * (12 px softens a 1080-wide frame without hiding the join).
 */
export const MAX_BLUR_PX = 12;

/**
 * Scale travel of a zoom transition: the incoming panel grows from
 * `1 - ZOOM_SCALE_DELTA` to 1 while the outgoing panel grows from
 * 1 to `1 + ZOOM_SCALE_DELTA`.
 */
export const ZOOM_SCALE_DELTA = 0.2;

/** The six segment-join transition kinds (feature F-48). */
export type TransitionKind = 'cut' | 'fade' | 'slide' | 'wipe' | 'zoom' | 'blur';

/** Every transition kind, in catalog order. */
export const TRANSITION_KINDS: readonly TransitionKind[] = [
  'cut',
  'fade',
  'slide',
  'wipe',
  'zoom',
  'blur',
];

/**
 * Direction of travel for slide and wipe transitions. The name is
 * the way the incoming panel and the reveal edge travel, matching
 * the ffmpeg `xfade` names: `'left'` enters from the right edge
 * moving left (`slideleft` / `wipeleft`), `'right'` enters from
 * the left edge moving right, `'up'` enters from the bottom edge
 * moving up, and `'down'` enters from the top edge moving down.
 * Fade, zoom, blur and cut ignore direction.
 */
export type TransitionDirection = 'left' | 'right' | 'up' | 'down';

/** Direction used when a spec names none (the common leftward join). */
export const DEFAULT_TRANSITION_DIRECTION: TransitionDirection = 'left';

/**
 * One transition on a segment join. The join frame is the cut
 * point between the outgoing and incoming segments; a timed
 * transition straddles it symmetrically, so its window starts at
 * `joinFrame - floor(durationFrames / 2)`. A cut has duration 0
 * and its window is the join frame alone.
 */
export interface TimelineTransitionSpec {
  /** Transition kind, such as `fade`. */
  kind: TransitionKind;
  /** Frame where the outgoing segment hands over to the incoming one. */
  joinFrame: number;
  /** Blend length in frames; 0 only for `cut`, at least 1 otherwise. */
  durationFrames: number;
  /** Travel direction for slide and wipe; defaults to `left`. */
  direction?: TransitionDirection;
}

/** Frame window one transition occupies, end exclusive. */
export interface TransitionWindow {
  /** First frame of the blend, inclusive. */
  startFrame: number;
  /** First frame after the blend, exclusive (the join frame for a cut). */
  endFrame: number;
}

/**
 * Builds a `CR-E6204` error for one invalid transition argument.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function invalidTransitionArgument(
  message: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(TRANSITION_INVALID_ARGUMENT_CODE, { message, data }));
}

/**
 * Throws `CR-E6204` unless `value` is a whole frame number at or
 * after 0.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 */
export function requireTransitionFrame(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw invalidTransitionArgument(
      `${label} must be a whole frame at or after 0; got ${String(value)}.`,
      { label, value },
    );
  }
}

/**
 * Throws `CR-E6204` unless `rate` is a positive rational frame rate.
 *
 * @param rate - Rate to check.
 */
export function requireTransitionRate(rate: Rate): void {
  if (!Number.isInteger(rate.num) || rate.num < 1 || !Number.isInteger(rate.den) || rate.den < 1) {
    throw invalidTransitionArgument(
      `Transition rate must be a positive rational such as 30/1; got ${String(rate.num)}/${String(rate.den)}.`,
      { rateNum: rate.num, rateDen: rate.den },
    );
  }
}

/**
 * Tells whether a value names a transition kind.
 *
 * @param value - Value to check.
 * @returns True when `value` is one of the six kinds.
 */
export function isTransitionKind(value: string): value is TransitionKind {
  return (TRANSITION_KINDS as readonly string[]).includes(value);
}

/**
 * Validates one transition spec and returns its window. A cut must
 * carry duration 0 (a timed cut would silently blend), and every
 * timed kind needs at least one frame; the 4-frame flash floor is
 * a lint warning, not a validity error, so it is not enforced here.
 *
 * @param spec - Transition to validate.
 * @returns The window the transition occupies.
 * @throws {CutwrightError} `CR-E6204` for an invalid frame, duration
 *   or kind/duration pairing.
 */
export function validateTransitionSpec(spec: TimelineTransitionSpec): TransitionWindow {
  if (!isTransitionKind(spec.kind)) {
    throw invalidTransitionArgument(`Unknown transition kind ${String(spec.kind)}.`, {
      kind: spec.kind,
    });
  }
  requireTransitionFrame(spec.joinFrame, 'Join frame');
  requireTransitionFrame(spec.durationFrames, 'Duration frames');
  if (spec.kind === 'cut') {
    if (spec.durationFrames !== 0) {
      throw invalidTransitionArgument(
        `A cut transition takes no blend frames; got ${String(spec.durationFrames)}.`,
        { kind: spec.kind, durationFrames: spec.durationFrames },
      );
    }
    return { startFrame: spec.joinFrame, endFrame: spec.joinFrame };
  }
  if (spec.durationFrames < 1) {
    throw invalidTransitionArgument(
      `A ${spec.kind} transition needs at least one blend frame; got ${String(spec.durationFrames)}.`,
      { kind: spec.kind, durationFrames: spec.durationFrames },
    );
  }
  const startFrame = spec.joinFrame - Math.floor(spec.durationFrames / 2);
  if (startFrame < 0) {
    throw invalidTransitionArgument(
      `A ${String(spec.durationFrames)} frame transition at join frame ${String(spec.joinFrame)} starts before frame 0.`,
      { kind: spec.kind, joinFrame: spec.joinFrame, durationFrames: spec.durationFrames },
    );
  }
  return { startFrame, endFrame: startFrame + spec.durationFrames };
}

/**
 * Converts a frame count at `rate` to seconds for an ffmpeg
 * duration or offset. Kept rational-exact until the final division,
 * because ffmpeg takes decimal seconds at its filter boundary.
 *
 * @param frames - Whole frame count.
 * @param rate - Timeline frame rate.
 * @returns Seconds as a plain number.
 */
export function transitionFramesToSeconds(frames: number, rate: Rate): number {
  requireTransitionRate(rate);
  return (frames * rate.den) / rate.num;
}
