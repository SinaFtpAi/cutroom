/**
 * Segment-join transitions (task P5.10, feature F-48): the
 * timeline model, pure per-frame state, the `CR-W6201` flash
 * lint, and the ffmpeg `xfade` mapping. HyperFrames shader
 * transitions live as blocks under `blocks/transitions/`.
 */
export {
  DEFAULT_TRANSITION_DIRECTION,
  MAX_BLUR_PX,
  MAX_FLASH_PER_SECOND,
  MIN_TRANSITION_FRAMES,
  TRANSITION_FLASH_CODE,
  TRANSITION_INVALID_ARGUMENT_CODE,
  TRANSITION_KINDS,
  ZOOM_SCALE_DELTA,
  isTransitionKind,
  transitionFramesToSeconds,
} from './model.js';
export type {
  TimelineTransitionSpec,
  TransitionDirection,
  TransitionKind,
  TransitionWindow,
} from './model.js';
export {
  transitionProgressAtFrame,
  transitionStateAt,
  transitionStateAtFrame,
  transitionWindowFrames,
} from './evaluate.js';
export type { TransitionFrameState } from './evaluate.js';
export { lintTransitionFlashes } from './flash.js';
export type { FlashLintTransition } from './flash.js';
export { buildXfadeFilter, ffmpegXfadeTransition } from './ffmpeg.js';
