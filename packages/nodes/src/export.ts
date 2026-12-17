/**
 * The export presets and final encode (task P6.05, feature F-53): the
 * `encode` node kind that closes a reel plan. It loads the six built-in
 * delivery profiles from `presets/base/exports.yaml`, encodes every
 * requested export with the playbook section 4 delivery profile
 * (two-pass H.264 High at 14 Mbps, yuv420p, BT.709 TV tags stamped on
 * the frames with `setparams`, AAC 48 kHz 320 kbps stereo with the fast
 * coder, `+faststart`, no metadata), crops non-9:16 profiles from the
 * `reframe` node's per-frame windows with a deterministic `sendcmd`
 * crop program, and writes each final file as
 * `<slug>-<export>.mp4` (in `renders/` when the caller supplies that
 * folder, and always under the node's temporary output folder for the
 * executor to publish).
 *
 * The audio is copied into the delivery as AAC without another loudness
 * pass: the mix and `loudness` nodes upstream already master to the
 * preset's -14 LUFS / -1.5 dBTP values, and the export profile's
 * loudness block records the export QA gate those outputs must meet.
 * Every export is verified frame-exact (frame count, rate, codec, size,
 * pixel format, colour tags, square pixels and AAC audio) before it is
 * renamed into place, so a failed encode never leaves a half-written
 * file under its final name (constitution C4).
 */
export {
  EXPORT_MEMORY_MB,
  DEFAULT_EXPORT_PRESETS_FILE,
  ExportRectSchema,
  ExportSafeZonesSchema,
  ExportCodecSchema,
  ExportLoudnessSchema,
  ExportPresetSchema,
  ExportPresetsFileSchema,
  ExportReframeWindowFrameSchema,
  ExportReframePresetWindowsSchema,
  ExportReframeWindowsDocumentSchema,
  ExportParamsSchema,
} from './export-types.js';
export type {
  ExportRect,
  ExportSafeZones,
  ExportCodec,
  ExportLoudness,
  ExportPreset,
  ExportPresetsFile,
  ExportReframeWindowFrame,
  ExportReframePresetWindows,
  ExportReframeWindowsDocument,
  ExportParams,
  ExportCropPlan,
  BuildExportArgsOptions,
  AssertExportOutputOptions,
} from './export-types.js';
export {
  loadExportPresets,
  resolveExportPreset,
  exportFileName,
  exportParamFilePaths,
  exportCropCommands,
} from './export-presets.js';
export { buildExportArgs, assertExportOutput } from './export-args.js';
export { createExportNode, exportNode } from './export-node.js';
