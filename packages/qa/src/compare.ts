/**
 * Frame comparison (task P6.07): the TypeScript port of Studio's
 * `system/studio/tools/compare_frames.py` plus the PSNR still check the
 * golden suites use. Videos are compared at zero offset on their first
 * video stream: format metadata must match exactly, every frame is
 * hashed from its native decoded pixels (no pixel-format conversion),
 * and presentation timestamps are compared as exact rational seconds.
 * PSNR compares two same-size images with FFmpeg's `psnr` filter for
 * browser-path goldens (PSNR floor 45 dB per `plan/testing.md` section
 * 3).
 *
 * FFprobe and FFmpeg run as separate capped programs through
 * `@cutroom/media`'s `run` (C6, C9), with only local protocols open.
 * Every comparison failure becomes a registered `CR-E3002` finding
 * (or `CR-E3001` for a missing file), never a raw process error.
 *
 * This module re-exports the public API from the `compare/` modules:
 * shared types and arithmetic, video comparison and image comparison.
 */
export { COMPARE_MEMORY_MB } from './compare/shared.js';
export type {
  CompareCommandOptions,
  CompareCommandOutput,
  CompareCommandRunner,
  CompareCrop,
  ComparedFramePair,
  ComparedFrameRecord,
  CompareImagesOptions,
  CompareRunOptions,
  CompareVideoFramesOptions,
  ExactFraction,
  ImageCompareResult,
  VideoCompareResult,
  VideoComparisonProbe,
  VideoFormat,
} from './compare/shared.js';
export { compareVideoFrames, probeVideoComparison } from './compare/video.js';
export { compareImages } from './compare/images.js';
