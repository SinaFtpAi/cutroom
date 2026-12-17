/**
 * Stable name of the `@cutwright/render` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/render' as const;

export * from './chunks/index.js';
export {
  BoundedSpool,
  SPOOL_MAX_BYTES,
  cleanupDirectories,
  measureDirectoryBytes,
  renderCacheDirs,
} from './cleanup.js';
export type { CleanupDirectoryResult, CleanupReport, SpoolEntry } from './cleanup.js';
export {
  COMPOSITE_MASTER_PRESET,
  COMPOSITE_MASK_FORMAT,
  COMPOSITE_VIDEO_CRF,
  COMPOSITE_WORKING_FORMAT,
  alphaModeAtFrame,
  buildCompositeArgs,
  compositeRatesMatch,
  compositeSegments,
  isStillImagePath,
  personGateExpression,
} from './composite.js';
export type {
  BuildCompositeArgsOptions,
  CompositeAlphaMode,
  CompositeMatteRange,
  CompositeSegment,
} from './composite.js';
export { holdRunsForKeyframes, keyframeForFrame, planFrontKeyframes } from './keyframes.js';
export {
  DEFAULT_TRANSITION_DIRECTION,
  MAX_BLUR_PX,
  MAX_FLASH_PER_SECOND,
  MIN_TRANSITION_FRAMES,
  TRANSITION_FLASH_CODE,
  TRANSITION_INVALID_ARGUMENT_CODE,
  TRANSITION_KINDS,
  ZOOM_SCALE_DELTA,
  buildXfadeFilter,
  ffmpegXfadeTransition,
  isTransitionKind,
  lintTransitionFlashes,
  transitionFramesToSeconds,
  transitionProgressAtFrame,
  transitionStateAt,
  transitionStateAtFrame,
  transitionWindowFrames,
} from './transitions/index.js';
export type {
  FlashLintTransition,
  TimelineTransitionSpec,
  TransitionDirection,
  TransitionFrameState,
  TransitionKind,
  TransitionWindow,
} from './transitions/index.js';
export type { CaptionChangeRange, FrontHoldRun, FrontKeyframePlanOptions } from './keyframes.js';
export {
  HfDiagnosticLineSchema,
  HfResultLineSchema,
  buildFrontEncodeArgs,
  buildFrontSnapshotArgs,
  buildLayerCheckArgs,
  buildLayerRenderArgs,
  createSystemHyperframesRunner,
  hyperframesBinPath,
  hyperframesChildEnv,
  parseHfLines,
  planFrameRanges,
  renderLayer,
  resolveLayerWorkers,
  snapshotProjectStills,
} from './layer.js';
export type {
  BuildFrontEncodeArgsOptions,
  BuildFrontSnapshotArgsOptions,
  BuildLayerRenderArgsOptions,
  FrameRangePlan,
  HfDiagnosticLine,
  HfLines,
  HfResultLine,
  HyperframesRunOutcome,
  HyperframesRunner,
  LayerRenderFormat,
  LayerRenderRequest,
  LayerRenderResult,
  SnapshotProjectRequest,
} from './layer.js';
export {
  DRAFT_DEFAULT_ENCODE_PRESET,
  DRAFT_DEFAULT_HEIGHT_PX,
  FINAL_DEFAULT_ENCODE_PRESET,
  RENDER_PROFILE_NAMES,
  X264_PRESET_NAMES,
  draftSizeForFormat,
  isRenderProfileName,
  mapTimelineMarksAtProfile,
  resolveRenderProfile,
} from './profile.js';
export type {
  DraftRenderProfilePreset,
  FinalRenderProfilePreset,
  RenderFormatSize,
  RenderProfileName,
  RenderProfilePreset,
  ResolvedRenderProfile,
  TimelineMark,
  X264PresetName,
} from './profile.js';
