/**
 * `cutwright check` audits (task P7.01): pure page snapshot audits,
 * browser-side snapshot collection, safe-zone table and render media
 * audits. The CLI command wires the edit loading, layer page
 * generation and ffmpeg measurements around these exports.
 */
export { auditPageSnapshot, expectedDirectionRuns } from './audit.js';
export {
  compositeOver,
  contrastRatio,
  minimumContrastRatio,
  parseCssColor,
  relativeLuminance,
} from './color.js';
export type { Rgba } from './color.js';
export {
  DEFAULT_FROZEN_DIFFERENCE_THRESHOLD,
  DEFAULT_BLACK_LUMA_THRESHOLD,
  LOUDNESS_PRECHECK_TOLERANCE_LU,
  LOUDNESS_PRECHECK_TRUE_PEAK_TOLERANCE_DB,
  auditLoudness,
  auditMediaEdges,
  meanAbsoluteDifference,
  meanLuma,
} from './media.js';
export type { LoudnessTarget } from './media.js';
export { openCheckBrowser, resolveChromeExecutable } from './browser.js';
export type { CheckBrowserOptions, CheckBrowserSession, CheckPageHandle } from './browser.js';
export { auditHtmlPage, runPageAudits } from './run-check.js';
export type {
  AuditHtmlPageOptions,
  CheckStill,
  PageAuditRequest,
  RunPageAuditsOptions,
  RunPageAuditsResult,
} from './run-check.js';
export {
  EXPORT_SAFE_ZONES,
  rectInsideSafeZone,
  resolveExportSafeZones,
  safeZoneForPreset,
  safeZoneInSnapshotSpace,
} from './safe-zones.js';
export type { ExportEntryLike } from './safe-zones.js';
export { parsePageSnapshot } from './snapshot-parse.js';
export {
  CHECK_BLACK_EDGE_CODE,
  CHECK_BROWSER_FAILED_CODE,
  CHECK_CAPTION_OVERLAP_CODE,
  CHECK_CONTRAST_CODE,
  CHECK_FROZEN_EDGE_CODE,
  CHECK_LOUDNESS_CODE,
  CHECK_MEDIA_FAILED_CODE,
  CHECK_MISSING_FONT_CODE,
  CHECK_PERSIAN_ORDER_CODE,
  CHECK_SAFE_ZONE_CODE,
  CHECK_TEXT_OVERFLOW_CODE,
} from './types.js';
export type {
  CheckRect,
  ExportSafeZone,
  LoudnessReading,
  MediaAuditOptions,
  MediaEdgeSample,
  PageAuditOptions,
  PageElement,
  PageElementStyle,
  PageFont,
  PageFrameScaleSample,
  PageFramingFacts,
  PageFramingRole,
  PageHeadTrack,
  PageMatteScaleSample,
  PageMotionSample,
  PageRun,
  PageSnapshot,
  PageStaticHold,
} from './types.js';
