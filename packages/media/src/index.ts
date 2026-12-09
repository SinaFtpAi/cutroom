/**
 * Stable name of the `@cutroom/media` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/media' as const;

export { parseProbeOutput, probeMedia } from './probe.js';
export type {
  AppleLogDetection,
  AudioStreamProbe,
  ColorInfo,
  HdrKind,
  MediaProbe,
  ProbeOptions,
  VideoStreamProbe,
} from './probe.js';
