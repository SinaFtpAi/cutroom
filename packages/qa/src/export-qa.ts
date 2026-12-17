/**
 * Export QA (task P6.06): the TypeScript port of Studio's
 * `system/studio/tools/export_qa.py`. It checks one rendered file
 * against the delivery profile: container and streams, video codec,
 * displayed size with rotation, frame rate, pixel format, square pixel
 * aspect, BT.709 colour tags, head and tail black or frozen frames,
 * AAC 48 kHz stereo audio, and integrated loudness and true peak.
 *
 * Every failed hard check becomes one registered `CR-E7xxx` finding
 * through the same check-to-code mapping the interim Python tool uses
 * (`CR-E7001` container/streams, `CR-E7002` video, `CR-E7003`
 * head/tail, `CR-E7004` audio stream, `CR-E7005` loudness), while the
 * report still carries every measured check. FFprobe and FFmpeg run as
 * separate capped programs through `@cutroom/media`'s `run` (C6, C9),
 * with only local protocols allowed.
 *
 * This module re-exports the public API from the `export-qa/` modules:
 * shared types and constants, runtime runner, probe and metadata checks,
 * media scans and report assembly.
 */
export {
  DEFAULT_EXPORT_QA_TARGET,
  EXPORT_QA_CHECK_CODES,
  EXPORT_QA_MEMORY_MB,
} from './export-qa/types.js';
export type {
  ExportQaCheck,
  ExportQaCheckName,
  ExportQaCommandOptions,
  ExportQaCommandResult,
  ExportQaCommandRunner,
  ExportQaOptions,
  ExportQaReport,
  ExportQaResult,
  ExportQaTarget,
} from './export-qa/types.js';
export { resolveExportQaTarget } from './export-qa/runtime.js';
export { checkExportQa, exportQaFindings } from './export-qa/report.js';
