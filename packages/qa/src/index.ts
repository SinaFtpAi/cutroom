/**
 * Stable name of the `@cutwright/qa` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/qa' as const;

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

export {
  REEL_BLOCK_MISSING_CODE,
  REEL_CAPTION_MISSING_CODE,
  REEL_INOUT_MISSING_CODE,
  REEL_LAYOUT_MISSING_CODE,
  REEL_LOCAL_RENDERER_CODE,
  REEL_MOTION_MISSING_CODE,
  REEL_SOUND_CUE_MISSING_CODE,
  REEL_VARS_MISSING_CODE,
  REVIEW_SIGNOFF_CODE,
  auditReelLineCompleteness,
  auditReelLocalRenderers,
  auditReviewSignoff,
} from './reel-guards.js';
export type { ReelLineRecord, ReviewSignoffInput } from './reel-guards.js';
export {
  BACKGROUND_TREATMENT_CODE,
  CAPTION_HIGHLIGHTS_CODE,
  CUE_BEFORE_CUT_CODE,
  FIRST_FRAME_SCALE_CODE,
  HEAD_PANEL_GAP_CODE,
  LABEL_LABEL_OVERLAP_CODE,
  LABEL_PANEL_OVERLAP_CODE,
  LABEL_SIZE_CODE,
  LAYER_FOLLOWS_PICTURE_CODE,
  LIP_CAPTION_GAP_CODE,
  MATTE_ALPHA_OVERLAP_CODE,
  MATTE_SCALE_CODE,
  MOTION_JERK_CODE,
  PANEL_SIZE_CODE,
  SAFE_ZONE_FILL_CODE,
  SAME_ZOOM_SPLICE_CODE,
  STATIC_HOLD_CODE,
  UNSPOKEN_NUMBER_CODE,
  auditCaptionHighlights,
  auditCuesBeforeCuts,
  auditFirstFrameFullScale,
  auditHeadTrackGaps,
  auditLabelOverlaps,
  auditLabelSizes,
  auditLayersFollowPicture,
  auditMatteAlphaOverlap,
  auditMotionJerk,
  auditSafeZoneFill,
  auditSameZoomSplice,
  auditSingleBackgroundTreatment,
  auditSingleMatteScalePerLayout,
  auditStaticHolds,
  auditUnspokenNumbers,
} from './framing-qa.js';
export type {
  CaptionHighlightLine,
  CueStart,
  FrameScaleSample,
  HeadTrackRow,
  LabelBox,
  LabelOverlapsInput,
  LabelSizeInput,
  LayerPictureLine,
  MatteAlphaOverlapInput,
  MatteScaleSample,
  MotionSample,
  PictureLayerSpan,
  SafeZoneFillInput,
  ScopedTranscriptWord,
  StaticHoldSpan,
  UnspokenNumberLine,
  ZoomSpliceLine,
} from './framing-qa.js';
export {
  STILL_BROWSER_CRASH_CODE,
  STILL_PARITY_DIFF_CODE,
  assertStillsCaptured,
  browserCrashToFinding,
  checkStillParity,
} from './still-parity.js';
export type { StillParityOptions, StillsCapturedInput } from './still-parity.js';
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
