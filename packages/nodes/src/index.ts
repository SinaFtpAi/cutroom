/**
 * Stable name of the `@cutroom/nodes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/nodes' as const;

export { ALIGN_MEMORY_MB, AlignParamsSchema, alignNode, createAlignNode } from './align.js';
export {
  AUDIO_CHAIN_MEMORY_MB,
  AudioChainDeclaredShotSchema,
  AudioChainParamsSchema,
  AudioChainShotParamsSchema,
  STORY_AUDIO_HIGHPASS_HZ,
  STORY_FADE_IN_SECONDS,
  STORY_FADE_OUT_SECONDS,
  assertAudioChainOutput,
  audioChainNode,
  buildAudioChainArgs,
  buildAudioChainMeasureArgs,
  createAudioChainNode,
  deriveAudioShotsFromTimeline,
  parseLoudnormMeasurement,
  readMeasuredTimeline,
  timelineVideoSpans,
} from './audio-chain.js';
export type {
  AssertAudioChainOutputOptions,
  AudioChainDeclaredShotParams,
  AudioChainParams,
  AudioChainShotParams,
  BuildAudioChainArgsOptions,
  BuildAudioChainMeasureArgsOptions,
  TimelineSpan,
} from './audio-chain.js';
export {
  CAPTIONS_MEMORY_MB,
  CaptionsParamsSchema,
  CaptionsSegmentParamsSchema,
  captionsNode,
  createCaptionsNode,
} from './captions.js';
export type { CaptionsParams, CaptionsSegmentParams } from './captions.js';
export {
  ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema,
  assFontFamilies,
  assertEncodeFinalOutput,
  buildCaptionBurnArgs,
  createEncodeFinalNode,
  encodeFinalNode,
  encodeFinalParamFilePaths,
  fontFileFamilies,
} from './encode-final.js';
export type {
  AssertEncodeFinalOutputOptions,
  BuildCaptionBurnArgsOptions,
  EncodeFinalParams,
} from './encode-final.js';
export {
  DEFAULT_EXPORT_PRESETS_FILE,
  EXPORT_MEMORY_MB,
  ExportCodecSchema,
  ExportLoudnessSchema,
  ExportParamsSchema,
  ExportPresetSchema,
  ExportPresetsFileSchema,
  ExportRectSchema,
  ExportReframePresetWindowsSchema,
  ExportReframeWindowFrameSchema,
  ExportReframeWindowsDocumentSchema,
  ExportSafeZonesSchema,
  assertExportOutput,
  buildExportArgs,
  createExportNode,
  exportCropCommands,
  exportFileName,
  exportNode,
  exportParamFilePaths,
  loadExportPresets,
  resolveExportPreset,
} from './export.js';
export type {
  AssertExportOutputOptions,
  BuildExportArgsOptions,
  ExportCodec,
  ExportCropPlan,
  ExportLoudness,
  ExportParams,
  ExportPreset,
  ExportPresetsFile,
  ExportRect,
  ExportReframePresetWindows,
  ExportReframeWindowFrame,
  ExportReframeWindowsDocument,
  ExportSafeZones,
} from './export.js';
export {
  EXPORT_QA_MEMORY_MB,
  ExportQaParamsSchema,
  createExportQaNode,
  exportQaNode,
} from './export-qa.js';
export type { ExportQaBridgeRunner, ExportQaParams } from './export-qa.js';
export {
  CUT_REEL_MEMORY_MB,
  CutReelParamsSchema,
  buildCutReelClipArgs,
  buildCutReelConcatArgs,
  createCutReelNode,
  cutReelNode,
  planSegmentsFromChoices,
  renderSegmentsYaml,
} from './cut-reel.js';
export type {
  BuildCutReelAudioArgsOptions,
  BuildCutReelClipArgsOptions,
  BuildCutReelConcatArgsOptions,
  BuildCutReelFinalMuxArgsOptions,
  CutReelChoiceInput,
  CutReelClip,
  CutReelParams,
  CutReelSegmentRow,
  PlanSegmentsFromChoicesResult,
} from './cut-reel.js';
export {
  CUT_PLAN_MEMORY_MB,
  CutPlanParamsSchema,
  CutPlanSegmentParamsSchema,
  CutPlanSettingsSchema,
  EDGE_PROOF_WINDOW_SECONDS,
  EXPECTED_EDGE_CODE,
  buildCutTimeline,
  createCutPlanNode,
  cutPlanFinding,
  cutPlanParamFilePaths,
  cutPlanNode,
  planCutEdges,
  planSegmentEdges,
  resolveSourceDurationSeconds,
} from './cut-plan.js';
export type {
  CutPlanParams,
  CutPlanSegmentInput,
  CutPlanSegmentParams,
  CutPlanSettings,
  CutReport,
  CutReportSegment,
  CutSourceMeasurement,
  PlanHandles,
  PlannedSegment,
} from './cut-plan.js';
export { CUES_MEMORY_MB, CuesParamsSchema, createCuesNode, cuesNode } from './cues.js';
export type { CuesParams } from './cues.js';
export type { AlignBridgeRunner, AlignParams } from './align.js';
export {
  INGEST_MEMORY_MB,
  IngestColorSchema,
  IngestParamsSchema,
  IngestPartRecordSchema,
  IngestSourceRecordSchema,
  SourcesFileSchema,
  buildIngestConcatArgs,
  buildIngestCopyArgs,
  createIngestNode,
  ingestNode,
} from './ingest.js';
export type {
  BuildIngestConcatArgsOptions,
  BuildIngestCopyArgsOptions,
  IngestColor,
  IngestParams,
  IngestPartRecord,
  IngestSourceRecord,
  SourcesFile,
} from './ingest.js';
export { MUSIC_MEMORY_MB, MusicParamsSchema, createMusicNode, musicNode } from './music.js';
export type { MusicBridgeRunner, MusicParams } from './music.js';
export {
  OVERLAY_MEMORY_MB,
  OverlayParamsSchema,
  assertOverlayOutput,
  buildCardPrepareArgs,
  buildOverlayArgs,
  createOverlayNode,
  overlayNode,
  scaledCardSize,
} from './overlay.js';
export type {
  AssertOverlayOutputOptions,
  BuildCardPrepareArgsOptions,
  BuildOverlayArgsOptions,
  OverlayParams,
} from './overlay.js';
export {
  PROXY_CRF,
  PROXY_MEMORY_MB,
  PROXY_WIDTH,
  ProxyParamsSchema,
  buildProxyArgs,
  createProxyNode,
  proxyGopForRate,
  proxyNode,
} from './proxy.js';
export type { BuildProxyArgsOptions, ProxyParams } from './proxy.js';
export {
  PUNCH_DEFAULT_UNSHARP,
  PUNCH_MEMORY_MB,
  PunchAnchorSchema,
  PunchDeclaredShotSchema,
  PunchHeadTrackFrameSchema,
  PunchHeadTrackSchema,
  PunchParamsSchema,
  PunchShotParamsSchema,
  PunchUnsharpSchema,
  anchorShareForShot,
  assertPunchOutput,
  buildPunchArgs,
  derivePunchShotsFromTimeline,
  createPunchNode,
  punchCropRectangle,
  punchNode,
} from './punch.js';
export type {
  AssertPunchOutputOptions,
  BuildPunchArgsOptions,
  PunchAnchor,
  PunchCropRectangle,
  PunchCropRectangleOptions,
  PunchDeclaredShotParams,
  PunchHeadTrack,
  PunchHeadTrackFrame,
  PunchParams,
  PunchShotParams,
  PunchUnsharpParams,
} from './punch.js';
export {
  TRANSCRIBE_MEMORY_MB,
  TranscribeParamsSchema,
  createTranscribeNode,
  transcribeNode,
} from './transcribe.js';
export type { TranscribeBridgeRunner, TranscribeParams } from './transcribe.js';
// The deprecated alias stays re-exported for callers of the old name; `@deprecated` sits on its definition in bridge-helpers.ts, so this intentional re-export is the one allowed reference.
/* eslint-disable-next-line @typescript-eslint/no-deprecated -- intentional deprecated-alias re-export */
export { audioOperationFailure, bridgeOperationFailure } from './internal/bridge-helpers.js';
export type { BridgeRunner } from './internal/bridge-helpers.js';
export {
  MATCH_TAKES_MEMORY_MB,
  MatchTakesParamsSchema,
  buildSilenceDetectArgs,
  createMatchTakesNode,
  matchTakesNode,
  parseSilenceLines,
  speechBurstsFromSilences,
} from './match-takes.js';
export type {
  MatchTakesBridgeRunner,
  MatchTakesNodeDeps,
  MatchTakesParams,
  MeasureSpeechBursts,
  MeasureSpeechBurstsOptions,
  SilenceSpan,
} from './match-takes.js';
export {
  PICKS_MEMORY_MB,
  PICKS_NODE_VERSION,
  PicksParamsSchema,
  createPicksNode,
  picksNode,
} from './picks.js';
export type { PicksDurationProbe, PicksNodeDeps, PicksParams } from './picks.js';
export {
  VoiceCleanParamsSchema,
  createVoiceCleanNode,
  runAudioBridgeOperation,
  voiceCleanNode,
} from './voice-clean.js';
export type {
  AudioBridgeRunOptions,
  AudioBridgeRunner,
  VoiceCleanBridgeRunner,
  VoiceCleanParams,
} from './voice-clean.js';
export {
  VoiceEnhanceParamsSchema,
  createVoiceEnhanceNode,
  voiceEnhanceNode,
} from './voice-enhance.js';
export type { VoiceEnhanceBridgeRunner, VoiceEnhanceParams } from './voice-enhance.js';
export {
  COVER_MEMORY_MB,
  CoverParamsSchema,
  DEFAULT_COVER_BLOCKS_DIR,
  coverNode,
  createCoverNode,
  injectCoverVars,
  resolveCoverBlock,
  resolveCoverVars,
} from './cover.js';
export type {
  CoverParams,
  CoverSnapshotRequest,
  CoverSnapshotRunner,
  ResolvedCoverBlock,
} from './cover.js';
export { hashFileSha256, secondsText } from './internal/media-helpers.js';
export {
  TIGHTEN_MEMORY_MB,
  TightenParamsSchema,
  buildTightenPieceArgs,
  buildTightenSilenceArgs,
  createTightenNode,
  findUnclaimedBursts,
  planTightenedReel,
  tightenNode,
  UNCLAIMED_BURST_CODE,
} from './tighten.js';
export type {
  FindUnclaimedBurstsOptions,
  TightenCutBoundary,
  TightenGapRange,
  TightenParams,
  TightenPlan,
  TightenPlanInput,
  TightenSegmentBlueprint,
  TightenSegmentInput,
  TightenSpeechSpan,
  TightenWordInput,
  TightenedAction,
  TightenedBurst,
  TightenedGap,
  TightenedPiece,
  TightenedSegmentRow,
  TightenedShotRow,
  TightenedWord,
  BuildTightenPieceArgsOptions,
  BuildTightenSilenceArgsOptions,
} from './tighten.js';
export {
  GRADE_MEMORY_MB,
  GradeParamsSchema,
  SkinRegionSchema,
  createGradeNode,
  gradeNode,
} from './grade.js';
export type { GradeBridgeRunner, GradeParams, SkinRegion } from './grade.js';
export {
  MATTE_MEMORY_MB,
  MatteParamsSchema,
  assertMatteFrameCount,
  buildMatteFinishArgs,
  buildMatteRetimeArgs,
  createMatteNode,
  matteNode,
} from './matte.js';
export type {
  AssertMatteFrameCountOptions,
  BuildMatteFinishArgsOptions,
  BuildMatteRetimeArgsOptions,
  MatteParams,
} from './matte.js';
export {
  HEAD_TRACK_MAX_JUMP_PX,
  HeadTrackDocumentSchema,
  HeadTrackParamsSchema,
  MatteHeadDocumentSchema,
  MatteHeadRowSchema,
  assertHeadFrameCount,
  createHeadTrackNode,
  headTrackDocumentFromMatteHead,
  headTrackNode,
  limitHeadJumps,
} from './head-track.js';
export type {
  HeadTrackDocument,
  HeadTrackDocumentOptions,
  HeadTrackParams,
  LimitHeadJumpsOptions,
  MatteHeadDocument,
  MatteHeadRow,
} from './head-track.js';
export {
  CAMERA_DEFAULT_EYE_F,
  CAMERA_DEFAULT_EYE_S,
  CAMERA_MEMORY_MB,
  CameraDocumentSchema,
  CameraEyeTableSchema,
  CameraParamsSchema,
  CameraRowSchema,
  cameraNode,
  createCameraNode,
  planCameraRows,
  takeIdForSegment,
} from './camera.js';
export type {
  CameraDocument,
  CameraEyeTable,
  CameraHeadOffset,
  CameraLayout,
  CameraParams,
  CameraPlanInput,
  CameraRow,
  CameraSegmentInput,
  CameraShotInput,
} from './camera.js';
export {
  BASE_ALPHA_DECODER_MEMORY_MB,
  BASE_DECODER_MEMORY_MB,
  BASE_ENCODER_MEMORY_MB,
  BASE_MEMORY_MB,
  BaseParamsSchema,
  applySplitGrade,
  baseChildFailure,
  baseNode,
  blurAlphaMask,
  buildBaseAlphaDecodeArgs,
  buildBaseDecodeArgs,
  buildBaseEncodeArgs,
  createBaseNode,
  validateBaseCameraRows,
  warpAlphaFrame,
  warpRgbFrame,
} from './base.js';
export type {
  ApplySplitGradeOptions,
  BaseChildFailureOptions,
  BaseChildOutcome,
  BaseParams,
  BuildBaseAlphaDecodeArgsOptions,
  BuildBaseDecodeArgsOptions,
  BuildBaseEncodeArgsOptions,
  CreateBaseNodeOptions,
  WarpAlphaFrameOptions,
  WarpRgbFrameOptions,
} from './base.js';
