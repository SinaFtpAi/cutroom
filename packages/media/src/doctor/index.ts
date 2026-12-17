/**
 * Barrel for the doctor modules of `@cutwright/media` (task P2.11):
 * finding codes and types, pure output parsers, real probes, the
 * seventeen checks, fix application and the `runDoctorChecks`
 * orchestration. HyperFrames is probed by subprocess only (R-03);
 * this package never imports `@cutwright/render`.
 */

export {
  CACHE_SIZE_CODE,
  CACHE_SIZE_LIMIT_BYTES,
  DEFAULT_INSTALL_HINTS,
  DEFAULT_TOOL_MINIMUMS,
  DISK_FREE_CODE,
  FFMPEG_ENCODER_CODE,
  FFMPEG_VERSION_CODE,
  FONTS_CODE,
  GPU_CODE,
  HYPERFRAMES_BROWSER_CODE,
  HYPERFRAMES_CODE,
  HYPERFRAMES_TELEMETRY_CODE,
  LOCK_DIR_CODE,
  MEMORY_CAP_CODE,
  MINIMUM_DISK_FREE_BYTES,
  NODE_CHECK_CODE,
  OPENROUTER_KEY_CODE,
  PNPM_CHECK_CODE,
  PYTHON_SYNC_CODE,
  REQUIRED_FFMPEG_ENCODERS,
  SYSTEMD_SCOPE_CODE,
  TORCH_CUDA_CODE,
  UV_CHECK_CODE,
} from './types.js';
export type {
  DoctorCheckResult,
  DoctorFixAction,
  DoctorFixKind,
  DoctorOptions,
  DoctorProbes,
  DoctorReport,
  FfmpegProbe,
  FontsProbe,
  HyperframesProbe,
  HyperframesTelemetryObservation,
  HyperframesTelemetryProbe,
  TorchCudaProbe,
  TorchCudaStatus,
} from './types.js';

export {
  compareDottedVersions,
  parseDottedVersion,
  parseEncoderList,
  parseHyperframesVersion,
  parseTorchCudaOutput,
  versionAtLeast,
} from './parsers.js';

export {
  computeDirectorySize,
  createRealDoctorProbes,
  probeFontsStatus,
  probeLockDirWritable,
  probeOpenRouterKeyPresent,
} from './probes.js';

export {
  HYPERFRAMES_TELEMETRY_ENV,
  HYPERFRAMES_TELEMETRY_HINT,
  checkHyperframesTelemetry,
  hyperframesTelemetryEnv,
} from './checks.js';

export { applyDoctorFixes, renderFixCommand } from './fix.js';
export type { AppliedDoctorFix, DoctorFixRunner } from './fix.js';

export { runDoctorChecks } from './run.js';
