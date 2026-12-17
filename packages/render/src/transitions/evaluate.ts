import {
  DEFAULT_TRANSITION_DIRECTION,
  MAX_BLUR_PX,
  ZOOM_SCALE_DELTA,
  invalidTransitionArgument,
  requireTransitionFrame,
  validateTransitionSpec,
} from './model.js';
import type {
  TimelineTransitionSpec,
  TransitionDirection,
  TransitionKind,
  TransitionWindow,
} from './model.js';

/**
 * Pure per-frame transition state (task P5.10): given a kind and a
 * linear progress in `[0, 1]`, the numeric state both panels need
 * (opacity, translation, scale, blur, clip reveal). The timeline
 * compositor samples this per frame, and the
 * `blocks/transitions/` compositions implement the same numbers in
 * their seek scripts, so a golden still at the midpoint proves the
 * two paths agree. Progress is linear because ffmpeg `xfade`
 * blends linearly; easing belongs to authored blocks, not joins.
 */

/**
 * Panel state at one progress value. Percentages are relative to
 * the panel's own size (100 is one full width or height across),
 * scales are unitless, and blur is in CSS pixels.
 */
export interface TransitionFrameState {
  /** Clamped linear progress in `[0, 1]`; 0 shows only the outgoing panel. */
  progress: number;
  /** Outgoing panel opacity in `[0, 1]`. */
  outgoingOpacity: number;
  /** Incoming panel opacity in `[0, 1]`. */
  incomingOpacity: number;
  /** Outgoing horizontal travel, percent of panel width. */
  outgoingTranslateXPercent: number;
  /** Incoming horizontal travel, percent of panel width. */
  incomingTranslateXPercent: number;
  /** Outgoing vertical travel, percent of panel height. */
  outgoingTranslateYPercent: number;
  /** Incoming vertical travel, percent of panel height. */
  incomingTranslateYPercent: number;
  /** Outgoing panel scale; 1 is natural size. */
  outgoingScale: number;
  /** Incoming panel scale; 1 is natural size. */
  incomingScale: number;
  /** Outgoing panel blur radius in pixels. */
  outgoingBlurPx: number;
  /** Incoming panel blur radius in pixels. */
  incomingBlurPx: number;
  /**
   * Fraction of the incoming panel revealed by a wipe clip,
   * regardless of direction. 1 for every other kind.
   */
  incomingClipFraction: number;
  /**
   * Incoming panel clip inset from the top edge, percent of panel
   * height. Together the four insets are the CSS `clip-path:
   * inset(...)` arguments, so a compositor can clip the panel
   * without re-deriving which edge the direction reveals. Zero
   * for every kind and direction except a wipe moving `down`,
   * whose edge enters from the top.
   */
  incomingClipTopPercent: number;
  /**
   * Incoming panel clip inset from the right edge, percent of
   * panel width. Non-zero only for a wipe moving `right`, whose
   * edge enters from the left.
   */
  incomingClipRightPercent: number;
  /**
   * Incoming panel clip inset from the bottom edge, percent of
   * panel height. Non-zero only for a wipe moving `up`, whose
   * edge enters from the bottom.
   */
  incomingClipBottomPercent: number;
  /**
   * Incoming panel clip inset from the left edge, percent of
   * panel width. Non-zero only for a wipe moving `left`, whose
   * edge enters from the right.
   */
  incomingClipLeftPercent: number;
}

/**
 * Builds the still state at progress 0 or 1 shared by every kind:
 * one panel fully shown, the other fully hidden, no travel, blur
 * or clipping. Each kind then bends only the fields it animates.
 *
 * @param progress - Clamped progress, either 0 or 1.
 * @returns The endpoint state.
 */
function endpointState(progress: number): TransitionFrameState {
  return {
    progress,
    outgoingOpacity: 1 - progress,
    incomingOpacity: progress,
    outgoingTranslateXPercent: 0,
    incomingTranslateXPercent: 0,
    outgoingTranslateYPercent: 0,
    incomingTranslateYPercent: 0,
    outgoingScale: 1,
    incomingScale: 1,
    outgoingBlurPx: 0,
    incomingBlurPx: 0,
    incomingClipFraction: 1,
    incomingClipTopPercent: 0,
    incomingClipRightPercent: 0,
    incomingClipBottomPercent: 0,
    incomingClipLeftPercent: 0,
  };
}

/**
 * Computes panel state for one transition kind at one progress.
 *
 * @param kind - Transition kind to evaluate.
 * @param progress - Linear progress; clamped into `[0, 1]`.
 * @param direction - Travel direction for slide and wipe.
 * @returns Panel state at that progress.
 * @throws {CutwrightError} `CR-E6204` when progress is not finite.
 */
export function transitionStateAt(
  kind: TransitionKind,
  progress: number,
  direction: TransitionDirection = DEFAULT_TRANSITION_DIRECTION,
): TransitionFrameState {
  if (!Number.isFinite(progress)) {
    throw invalidTransitionArgument(
      `Transition progress must be finite; got ${String(progress)}.`,
      {
        kind,
        progress,
      },
    );
  }
  const clamped = Math.max(0, Math.min(1, progress));
  const state = endpointState(clamped);
  switch (kind) {
    case 'cut': {
      // A cut has no blend: progress below the midpoint still shows
      // the outgoing panel, at or past it the incoming panel. The
      // frame-based entry point never asks for a cut midpoint.
      state.outgoingOpacity = clamped < 0.5 ? 1 : 0;
      state.incomingOpacity = clamped < 0.5 ? 0 : 1;
      return state;
    }
    case 'fade': {
      return state;
    }
    case 'slide': {
      // Both panels travel together, so the frame stays covered:
      // the incoming panel starts one full size off the entry edge
      // and the outgoing panel leaves by the opposite edge.
      const travelX = direction === 'left' ? -1 : direction === 'right' ? 1 : 0;
      const travelY = direction === 'up' ? -1 : direction === 'down' ? 1 : 0;
      state.outgoingOpacity = 1;
      state.incomingOpacity = 1;
      state.incomingTranslateXPercent = -travelX * (1 - clamped) * 100;
      state.outgoingTranslateXPercent = travelX * clamped * 100;
      state.incomingTranslateYPercent = -travelY * (1 - clamped) * 100;
      state.outgoingTranslateYPercent = travelY * clamped * 100;
      return state;
    }
    case 'wipe': {
      // Direction names the travel of the reveal edge, so the
      // incoming panel appears at the opposite edge first: a
      // `left` wipe reveals from the right, leaving the hidden
      // remainder as a left inset. The hidden percent goes on the
      // side opposite the entry edge, which is exactly the inset
      // a CSS clip needs for that direction.
      state.outgoingOpacity = 1;
      state.incomingOpacity = 1;
      state.incomingClipFraction = clamped;
      const hiddenPercent = (1 - clamped) * 100;
      switch (direction) {
        case 'left': {
          state.incomingClipLeftPercent = hiddenPercent;
          break;
        }
        case 'right': {
          state.incomingClipRightPercent = hiddenPercent;
          break;
        }
        case 'up': {
          state.incomingClipTopPercent = hiddenPercent;
          break;
        }
        case 'down': {
          state.incomingClipBottomPercent = hiddenPercent;
          break;
        }
      }
      return state;
    }
    case 'zoom': {
      state.outgoingOpacity = 1;
      state.incomingOpacity = 1;
      state.incomingScale = 1 - ZOOM_SCALE_DELTA * (1 - clamped);
      state.outgoingScale = 1 + ZOOM_SCALE_DELTA * clamped;
      return state;
    }
    case 'blur': {
      // Peak blur sits at the midpoint where both panels are half
      // visible; each panel sharpens toward its own endpoint.
      state.outgoingBlurPx = MAX_BLUR_PX * clamped;
      state.incomingBlurPx = MAX_BLUR_PX * (1 - clamped);
      return state;
    }
  }
}

/**
 * Returns the frame window one transition occupies, validating the
 * spec on the way (see {@link validateTransitionSpec}).
 *
 * @param spec - Transition on a segment join.
 * @returns The window frames, end exclusive.
 * @throws {CutwrightError} `CR-E6204` for an invalid spec.
 */
export function transitionWindowFrames(spec: TimelineTransitionSpec): TransitionWindow {
  return validateTransitionSpec(spec);
}

/**
 * Computes linear progress at one frame: 0 at or before the window
 * start, 1 at or after the window end, linear between. A cut is
 * 0 before its join frame and 1 from the join frame on.
 *
 * @param spec - Transition on a segment join.
 * @param frame - Timeline frame to evaluate.
 * @returns Progress in `[0, 1]`.
 * @throws {CutwrightError} `CR-E6204` for an invalid spec or frame.
 */
export function transitionProgressAtFrame(spec: TimelineTransitionSpec, frame: number): number {
  requireTransitionFrame(frame, 'Frame');
  const window = validateTransitionSpec(spec);
  if (spec.kind === 'cut') {
    return frame < spec.joinFrame ? 0 : 1;
  }
  if (frame <= window.startFrame) {
    return 0;
  }
  if (frame >= window.endFrame) {
    return 1;
  }
  return (frame - window.startFrame) / spec.durationFrames;
}

/**
 * Computes the full panel state for one frame of one join: the
 * progress from {@link transitionProgressAtFrame} evaluated with
 * {@link transitionStateAt} at the spec's direction.
 *
 * @param spec - Transition on a segment join.
 * @param frame - Timeline frame to evaluate.
 * @returns Panel state at that frame.
 * @throws {CutwrightError} `CR-E6204` for an invalid spec or frame.
 */
export function transitionStateAtFrame(
  spec: TimelineTransitionSpec,
  frame: number,
): TransitionFrameState {
  const progress = transitionProgressAtFrame(spec, frame);
  return transitionStateAt(spec.kind, progress, spec.direction);
}
