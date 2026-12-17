/**
 * The Cutwright timeline model (task P1.07): an OpenTimelineIO-shaped tree
 * of timelines, stacks, tracks, clips, gaps and transitions in integer
 * frames, with structural operations, validation, and the `.otio` JSON
 * writer. Barrel file: implementation lives in `model.ts`, `ops.ts`,
 * `validate.ts` and `otio.ts`.
 */
export {
  TIMELINE_INVALID_CODE,
  TIMELINE_OPERATION_CODE,
  TIMELINE_TRANSITION_FIT_CODE,
  createClip,
  createGap,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  timelineError,
  timelineFinding,
} from './model.js';
export type {
  Clip,
  ClipKind,
  CreateClipOptions,
  CreateGapOptions,
  CreateTrackOptions,
  Gap,
  Stack,
  StackChild,
  Timeline,
  TimelineFindingCode,
  TimelineNode,
  Track,
  TrackChild,
  TrackKind,
  Transition,
} from './model.js';
export { append, duration, flatten, insert, rangeOf, split, trim } from './ops.js';
export { assertValidTimeline, validateStack, validateTimeline, validateTrack } from './validate.js';
export { toOtioJson, writeOtio } from './otio.js';
export type { OtioObject } from './otio.js';
export {
  INTERCHANGE_WRITE_CODE,
  collectDroppedFeatures,
  enabledTimelineTracks,
  interchangeWriteError,
  writeEdl,
} from './edl.js';
export type { DroppedFeature, DroppedFeatureKind } from './edl.js';
export { writeFcpxml } from './fcpxml.js';
export type { FcpxmlOptions } from './fcpxml.js';
