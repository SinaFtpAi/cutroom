import { finding } from '@cutwright/core';
import type { Finding, Frame, Rate } from '@cutwright/core';

import {
  MAX_FLASH_PER_SECOND,
  MIN_TRANSITION_FRAMES,
  TRANSITION_FLASH_CODE,
  requireTransitionFrame,
  requireTransitionRate,
  transitionFramesToSeconds,
} from './model.js';
import type { TransitionKind } from './model.js';

/**
 * Flash lint `CR-W6201` (task P5.10): timed transitions must last
 * at least {@link MIN_TRANSITION_FRAMES} frames and no more than
 * {@link MAX_FLASH_PER_SECOND} may start inside any rolling
 * one-second window. Hard cuts are exempt from both rules: a cut
 * carries no blend, and ordinary speech editing cuts far more
 * often than three times a second. The lint returns warnings
 * instead of throwing, so `cutwright lint` can report every flash
 * at once beside the other findings.
 */

/** One timed transition start for the flash lint. */
export interface FlashLintTransition {
  /** Transition kind; `cut` is exempt from both flash rules. */
  kind: TransitionKind;
  /** First frame of the transition window. */
  startFrame: number;
  /** Blend length in frames; 0 for a cut. */
  durationFrames: number;
}

/**
 * Lints transition starts for flash risk at one timeline rate.
 *
 * @param transitions - Transition windows, in any order.
 * @param rate - Timeline frame rate the frames are measured at.
 * @returns One `CR-W6201` warning per short transition and per
 *   one-second window that opens with too many starts, sorted by
 *   frame.
 * @throws {CutwrightError} `CR-E6204` for a malformed frame, duration
 *   or rate (validity errors throw; flash risk only warns).
 */
export function lintTransitionFlashes(
  transitions: readonly FlashLintTransition[],
  rate: Rate,
): Finding[] {
  requireTransitionRate(rate);
  for (const transition of transitions) {
    requireTransitionFrame(transition.startFrame, 'Transition start frame');
    requireTransitionFrame(transition.durationFrames, 'Transition duration frames');
  }
  const timed = transitions
    .filter((transition) => transition.kind !== 'cut')
    .sort((left, right) => left.startFrame - right.startFrame);

  const findings: Finding[] = [];
  // Rule 1: a timed blend shorter than the floor reads as a flash.
  for (const transition of timed) {
    if (transition.durationFrames < MIN_TRANSITION_FRAMES) {
      findings.push(
        finding(TRANSITION_FLASH_CODE, {
          message: `The ${transition.kind} transition at frame ${String(transition.startFrame)} lasts only ${String(transition.durationFrames)} frames, below the ${String(MIN_TRANSITION_FRAMES)} frame flash minimum.`,
          hint: `Lengthen the ${transition.kind} transition to at least ${String(MIN_TRANSITION_FRAMES)} frames, or use a hard cut.`,
          location: { frame: transition.startFrame as Frame },
          data: {
            kind: transition.kind,
            startFrame: transition.startFrame,
            durationFrames: transition.durationFrames,
            minimumFrames: MIN_TRANSITION_FRAMES,
          },
        }),
      );
    }
  }

  // Rule 2: at most three timed starts in any rolling second. The
  // window is half-open in seconds, so a start exactly one second
  // after the window opens belongs to the next window.
  for (const [index, transition] of timed.entries()) {
    const windowStartSeconds = transitionFramesToSeconds(transition.startFrame, rate);
    let count = 0;
    for (const candidate of timed) {
      const candidateSeconds = transitionFramesToSeconds(candidate.startFrame, rate);
      if (candidateSeconds >= windowStartSeconds && candidateSeconds < windowStartSeconds + 1) {
        count += 1;
      }
    }
    if (count > MAX_FLASH_PER_SECOND) {
      findings.push(
        finding(TRANSITION_FLASH_CODE, {
          message: `${String(count)} timed transitions start within one second from frame ${String(transition.startFrame)}, above the ${String(MAX_FLASH_PER_SECOND)} per second flash limit.`,
          hint: `Spread the transitions out, or replace some with hard cuts, so at most ${String(MAX_FLASH_PER_SECOND)} timed transitions start in any second.`,
          location: { frame: transition.startFrame as Frame },
          data: {
            startFrame: transition.startFrame,
            count,
            maximumPerSecond: MAX_FLASH_PER_SECOND,
            windowIndex: index,
          },
        }),
      );
    }
  }

  return findings.sort((left, right) => (left.location?.frame ?? 0) - (right.location?.frame ?? 0));
}
