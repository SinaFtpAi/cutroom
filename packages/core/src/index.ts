/**
 * Stable name of the `@cutroom/core` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/core' as const;

export {
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  frameRange,
  frameToSeconds,
  intersectRanges,
  rangeContains,
  rangeLength,
  rangesOverlap,
  secondsToFrame,
  shiftRange,
  toFrame,
} from './time.js';
export type { Frame, FrameRange, Rate } from './time.js';
export {
  FINDING_CODE_RANGES,
  FINDINGS,
  NOT_IMPLEMENTED_CODE,
  CutroomError,
  FindingSchema,
  LocationSchema,
  finding,
  notImplemented,
} from './findings.js';
export type {
  Finding,
  FindingCodeRange,
  FindingRegistryEntry,
  FindingSink,
  Location,
  Severity,
} from './findings.js';
export { ENVELOPE_VERSION, EnvelopeSchema, envelope, makeEnvelopeSchema } from './envelope.js';
export type { Envelope } from './envelope.js';
export { cacheKey } from './graph.js';
export type {
  Asset,
  CacheKeyInput,
  Logger,
  NodeContext,
  NodeKind,
  NodeSpec,
  Plan,
  PortType,
} from './graph.js';
export type { LockHandle, Locks } from './locks.js';
export { resolvePreset } from './preset.js';
export type { Resolved } from './preset.js';
