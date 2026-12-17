/**
 * Stable name of the `@cutroom/qa` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/qa' as const;

export {
  CUE_OVERLAP_CODE,
  CUE_SAFE_AREA_CODE,
  CUE_WORD_TIMING_CODE,
  REEL_SAFE_AREA,
  runCueQa,
} from './cue-qa.js';
export type { CueQaAnchor, CueQaCue, CueQaOptions, CueQaRect, CueQaWord } from './cue-qa.js';
export {
  DEFAULT_EXPORT_QA_TARGET,
  EXPORT_QA_CHECK_CODES,
  EXPORT_QA_MEMORY_MB,
  checkExportQa,
  exportQaFindings,
  resolveExportQaTarget,
} from './export-qa.js';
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
} from './export-qa.js';

export {
  COMPARE_MEMORY_MB,
  compareImages,
  compareVideoFrames,
  probeVideoComparison,
} from './compare.js';
export type {
  CompareCommandOptions,
  CompareCommandOutput,
  CompareCommandRunner,
  CompareCrop,
  CompareImagesOptions,
  CompareRunOptions,
  CompareVideoFramesOptions,
  ComparedFramePair,
  ComparedFrameRecord,
  ExactFraction,
  VideoCompareResult,
  VideoComparisonProbe,
  VideoFormat,
  ImageCompareResult,
} from './compare.js';

export { STILLS_MEMORY_MB, buildStillExtractionArgs, captureStills, planStills } from './stills.js';
export type {
  BuildStillExtractionArgsOptions,
  CaptureStillsOptions,
  CapturedStill,
  CustomStillTime,
  NamedStillFrame,
  PlanStillsOptions,
  PlannedStill,
  StillCommandOptions,
  StillCommandRunner,
} from './stills.js';

export {
  DEFAULT_SOUND_QA_THRESHOLDS,
  SOUND_QA_CHECK_CODES,
  SOUND_QA_MAX_ANALYSIS_SECONDS,
  SOUND_QA_MAX_DECODED_BYTES,
  SOUND_QA_MEMORY_MB,
  SOUND_QA_SAMPLE_RATE,
  analyzeVoiceQuality,
  auditVoiceChain,
  checkSoundQa,
} from './sound-qa.js';
export type {
  AnalyzeVoiceQualityOptions,
  SoundQaCheck,
  SoundQaCheckName,
  SoundQaCommandRunner,
  SoundQaOptions,
  SoundQaReport,
  SoundQaResult,
  SoundQaThresholds,
  VoiceAudioSamples,
  VoiceChainAudit,
  VoiceChainAuditInput,
  VoiceChainReport,
  VoiceQualityMetrics,
} from './sound-qa.js';

export {
  CONTACT_SHEET_MEMORY_MB,
  DEFAULT_SHEET_BACKGROUND,
  DEFAULT_SHEET_COLUMNS,
  DEFAULT_SHEET_FONT_FILE,
  DEFAULT_SHEET_FONT_SIZE,
  DEFAULT_SHEET_LABEL_COLOR,
  DEFAULT_SHEET_LABEL_HEIGHT,
  DEFAULT_SHEET_PADDING,
  DEFAULT_SHEET_TILE_WIDTH,
  buildContactSheetArgs,
  renderContactSheet,
} from './sheet.js';
export type {
  BuildContactSheetArgsOptions,
  ContactSheetOptions,
  ContactSheetResult,
  SheetCommandOptions,
  SheetCommandRunner,
} from './sheet.js';

export {
  REVIEW_CORRUPT_CODE,
  REVIEW_FRAME_MAPS_DIRNAME,
  REVIEW_INPUT_CODE,
  REVIEW_IO_CODE,
  REVIEW_NOTES_FILENAME,
  REVIEW_PACK_IO_CODE,
  ReviewNotesStore,
  createReviewFrameMap,
  denormalizeRegion,
  emptyReviewNotesDocument,
  evaluateApprovalInvalidation,
  lookupFrameBySeconds,
  normalizeRegion,
  parseTimestampToSeconds,
  readReviewNotesDocument,
  resolveLineAndShot,
} from './review-notes.js';
export type {
  AddReviewNoteInput,
  ApprovalOptions,
  CreateReviewFrameMapInput,
  FrameLookup,
  ImportTimestampsOptions,
  NoteTransitionOptions,
  ParsedTimestamp,
  RegisterReviewDraftInput,
  ReviewApproval,
  ReviewApprovalCurrentState,
  ReviewApprovalNoteFrame,
  ReviewApprovalStatus,
  ReviewCrop,
  ReviewDraftRecord,
  ReviewFindingCode,
  ReviewFrame,
  ReviewFrameMap,
  ReviewNote,
  ReviewNoteFilter,
  ReviewNoteHistoryEntry,
  ReviewNotesDocument,
  ReviewNotesStoreOptions,
  ReviewNoteStatus,
  ReviewRegion,
  ReviewSegment,
  ReviewStaleReason,
  TimelineLocation,
  TimestampNoteInput,
} from './review-notes.js';
export * from './check/index.js';
