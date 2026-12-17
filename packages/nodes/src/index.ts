/**
 * Stable name of the `@cutwright/nodes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/nodes' as const;

export { ALIGN_MEMORY_MB, AlignParamsSchema, alignNode, createAlignNode } from './align.js';
export {
  AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
  AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
  AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ,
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
  videoFrameHashes,
} from './encode-final.js';
export type {
  AssertEncodeFinalOutputOptions,
  BuildCaptionBurnArgsOptions,
  EncodeFinalParams,
  VideoFrameHashesOptions,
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
  VoiceChainParamsSchema,
  createExportQaNode,
  exportQaNode,
  exportQaParamFilePaths,
} from './export-qa.js';
export type {
  ExportQaChecker,
  ExportQaParams,
  ExportQaTargetOverrides,
  SoundQaChecker,
  VoiceChainParams,
} from './export-qa.js';
export {
  HEAD_TRACK_MAX_JUMP_PX,
  HEAD_TRACK_MEMORY_MB,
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
  HeadTrackBridgeRunner,
  HeadTrackDocument,
  HeadTrackDocumentOptions,
  HeadTrackParams,
  HeadTrackProbe,
  HeadTrackRunOptions,
  LimitHeadJumpsOptions,
  MatteHeadDocument,
  MatteHeadRow,
} from './head-track.js';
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
export {
  COMPOSE_LAYERS_MEMORY_MB,
  ComposeLayersParamsSchema,
  blockMatchesPatterns,
  createComposeLayersNode,
  composeLayersNode,
  discoverBlockSources,
} from './compose-layers.js';
export type { ComposeLayersParams, DiscoverBlockSourcesOptions } from './compose-layers.js';
export {
  RENDER_LAYER_MEMORY_MB,
  RenderLayerParamsSchema,
  createRenderLayerNode,
  renderLayerNode,
} from './render-layer.js';
export type { RenderLayerNodeDeps, RenderLayerParams } from './render-layer.js';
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
export {
  LOUDNESS_MEMORY_MB,
  LoudnessParamsSchema,
  REQUIRED_LOUDNESS_TOLERANCES,
  applyTruePeakTrim,
  assertLoudnessOutput,
  buildLoudnessArgs,
  buildLoudnessMeasureArgs,
  createLoudnessNode,
  loudnessNode,
} from './loudness.js';
export type {
  AssertLoudnessOutputOptions,
  BuildLoudnessArgsOptions,
  BuildLoudnessMeasureArgsOptions,
  LoudnessParams,
  LoudnessReport,
} from './loudness.js';
export {
  MIX_MEMORY_MB,
  MixDipParamsSchema,
  MixEqBandParamsSchema,
  MixParamsSchema,
  assertMixOutput,
  buildMixArgs,
  createMixNode,
  mixNode,
} from './mix.js';
export type {
  AssertMixOutputOptions,
  BuildMixArgsOptions,
  MixDipParams,
  MixEqBandParams,
  MixParams,
} from './mix.js';
export { MUSIC_MEMORY_MB, MusicParamsSchema, createMusicNode, musicNode } from './music.js';
export type { MusicBridgeRunner, MusicParams } from './music.js';
export {
  SFX_MEMORY_MB,
  SfxAnchorParamsSchema,
  SfxMarkerParamsSchema,
  SfxParamsSchema,
  SfxSegmentParamsSchema,
  SfxWordParamsSchema,
  assertSfxOutput,
  buildSfxArgs,
  createSfxNode,
  findPeakSample,
  isSoundCredited,
  measureSfxPeak,
  resolveSfxAnchorFrame,
  resolveSfxSoundFile,
  sfxNode,
  sfxPlacementForPeak,
} from './sfx.js';
export type {
  AssertSfxOutputOptions,
  BuildSfxArgsOptions,
  FindPeakSampleResult,
  MeasureSfxPeakOptions,
  MeasureSfxPeakResult,
  ResolveSfxSoundFileResult,
  SfxAnchorParams,
  SfxCueParams,
  SfxMarkerParams,
  SfxParams,
  SfxPlacement,
  SfxSegmentParams,
  SfxWordParams,
} from './sfx.js';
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

// Phase anchors (contract freeze, R-21). Parallel lanes add their exports inside their own phase
// block below, between its begin and end lines, so two lanes never edit the same lines. Keep the
// blank line between blocks.

// >>> P4 begin: takes, cut, grade, camera, base, matte, reframe.
//   Node kinds: match-takes and picks follow-ups, tighten, camera, base, matte, head-track, reframe
//   (grade is above).
export {
  MATTE_MEMORY_MB,
  MatteParamsSchema,
  assertMatteFrameCount,
  buildMatteFinishArgs,
  createMatteNode,
  matteNode,
} from './matte.js';
export type {
  AssertMatteFrameCountOptions,
  BuildMatteFinishArgsOptions,
  MatteBridgeRunner,
  MatteParams,
} from './matte.js';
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
  BaseNodeKind,
  BaseNodeResult,
  BaseParams,
  BuildBaseAlphaDecodeArgsOptions,
  BuildBaseDecodeArgsOptions,
  BuildBaseEncodeArgsOptions,
  CreateBaseNodeOptions,
  WarpAlphaFrameOptions,
  WarpRgbFrameOptions,
} from './base.js';
// <<< P4 end.

// >>> P5 begin: graphics.
//   Node kinds: compose-layers, render-layer, and the cues and captions follow-ups.
// <<< P5 end.

// >>> P6 begin: finishing.
//   Node kinds: composite, music follow-ups, sfx, mix, loudness, encode, stills, contact-sheet,
//   cover, review-pack.
export {
  REVIEW_PACK_MEMORY_MB,
  ReviewPackParamsSchema,
  createReviewPackNode,
  reviewPackNode,
} from './review-pack.js';
export type { ReviewPackManifest, ReviewPackParams, ReviewPackStillEntry } from './review-pack.js';
export {
  COMPOSITE_MEMORY_MB,
  CompositeParamsSchema,
  alphaModeAtFrame,
  buildCompositeArgs,
  compositeNode,
  compositeSegments,
  createCompositeNode,
} from './composite.js';
export type { CompositeParams, CompositeSegment } from './composite.js';
export {
  ASSET_KINDS,
  AssetSourceParamsSchema,
  CREDITS_MEMORY_MB,
  CreditsParamsSchema,
  DEFAULT_ALLOWED_LICENCES,
  UsedAssetParamsSchema,
  buildCreditsText,
  checkAssetSources,
  createCreditsNode,
  creditsNode,
  isLicenceAllowed,
  normalizeLicence,
  runOpenverseBridge,
} from './credits.js';
export type {
  AssetKind,
  AssetSourceParams,
  CreditsParams,
  OpenverseBridgeRunner,
  UsedAssetParams,
} from './credits.js';
export {
  FINISH_BLUR_FEATHER_MAX_PX,
  FINISH_BLUR_SIGMA_MAX_PX,
  FINISH_DEFAULT_GRAIN_SEED,
  FINISH_HALATION_RADIUS_MAX_PX,
  FINISH_MEMORY_MB,
  FinishParamsSchema,
  FinishRegionSchema,
  assertFinishOutput,
  buildFinishArgs,
  createFinishNode,
  finishNode,
} from './finish.js';
export type {
  AssertFinishOutputOptions,
  BuildFinishArgsOptions,
  FinishParams,
  FinishRegion,
} from './finish.js';
// <<< P6 end.

// >>> P7 begin: agent surfaces.
//   No new node kinds are planned; the executor's issue-event hook lives in core.
//   The generic bridge runner below serves the reference and broll CLI
//   tools (P7.12), which call Python tools that are not node kinds.
export { runToolBridge } from './credits.js';
// <<< P7 end.

// >>> P8 begin: CPU engines.
//   Engine selection per node (nodes.<kind>.engine and .device) and the chunked render helpers.
export {
  ENCODE_MEMORY_MB,
  EncodeParamsSchema,
  PROFILE_DRAFT_HEIGHT_PX,
  X264_PRESET_NAMES,
  assertProfileEncodeOutput,
  buildProfileEncodeArgs,
  createEncodeNode,
  encodeNode,
  executeProfileEncode,
  resolveProfileTargetSize,
} from './encode.js';
export type {
  AssertProfileEncodeOutputOptions,
  BuildProfileEncodeArgsOptions,
  EncodeParams,
  ProfileEncodeRequest,
  RenderProfileName,
  ResolveProfileTargetSizeOptions,
  X264PresetName,
} from './encode.js';
export {
  RENDER_LAYER_NAMES,
  assertRenderLayerOutput,
  buildRenderLayerArgs,
} from './render-layer.js';
export type {
  AssertRenderLayerOutputOptions,
  BuildRenderLayerArgsOptions,
} from './render-layer.js';
// <<< P8 end.

// >>> P9 begin: server.
//   Node kinds stay engine-side; server code lives in @cutwright/server, which nodes must not import.
// <<< P9 end.

// >>> P10 begin: app.
//   No node kinds; the app imports only @cutwright/schema.
// <<< P10 end.

// >>> P12 begin: agents.
//   No node kinds; agents edit specs only (constitution C1).
// <<< P12 end.

// >>> P13 begin: learning.
//   No node kinds; the judge runs as an agent job.
// <<< P13 end.

// >>> P14 begin: YouTube and clips.
//   Node kinds: clips and the YouTube chapter and thumbnail additions.
export {
  CHAPTERS_MEMORY_MB,
  ChapterParamsSchema,
  ChaptersParamsSchema,
  assertChaptersOutput,
  buildChaptersArgs,
  buildChaptersMetadata,
  chaptersNode,
  createChaptersNode,
  formatChapterTimestamp,
} from './chapters.js';
export type {
  AssertChaptersOutputOptions,
  BuildChaptersArgsOptions,
  ChapterParams,
  ChaptersParams,
} from './chapters.js';
export {
  THUMBNAIL_DEFAULT_HEIGHT,
  THUMBNAIL_DEFAULT_WIDTH,
  THUMBNAIL_MEMORY_MB,
  ThumbnailParamsSchema,
  assertThumbnailOutput,
  buildThumbnailArgs,
  createThumbnailNode,
  thumbnailNode,
} from './thumbnail.js';
export type {
  AssertThumbnailOutputOptions,
  BuildThumbnailArgsOptions,
  ThumbnailParams,
} from './thumbnail.js';
export {
  CLIPS_ENTRY_STATION,
  CLIPS_ENTRY_STATION_NAME,
  CLIPS_MEMORY_MB,
  ClipsParamsSchema,
  buildClipReelEdits,
  clipsNode,
  createClipsNode,
} from './clips.js';
export type {
  BuildClipReelEditsOptions,
  ClipCandidate,
  ClipReelEdit,
  ClipSafeZone,
  ClipSentence,
  ClipsBridgeRunner,
  ClipsParams,
} from './clips.js';
// <<< P14 end.
export {
  REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
  REFRAME_DEFAULT_SMOOTHING_RADIUS_FRAMES,
  REFRAME_IMPOSSIBLE_CODE,
  REFRAME_INVALID_CODE,
  REFRAME_MAX_BUTTON_COLUMN_SHARE,
  REFRAME_MEMORY_MB,
  REFRAME_SAFE_BOTTOM_SHARE,
  REFRAME_SAFE_LEFT_SHARE,
  REFRAME_SAFE_TOP_SHARE,
  ReframeParamsSchema,
  ReframePresetSchema,
  ReframePresetWindowsSchema,
  ReframeWindowFrameSchema,
  ReframeWindowsDocumentSchema,
  createReframeNode,
  denseSmoothedFacePoints,
  planReframeWindows,
  reframeNode,
} from './reframe.js';
export type {
  PlanReframeWindowsOptions,
  ReframeFacePoint,
  ReframeImpossibleReason,
  ReframeParams,
  ReframePlan,
  ReframePreset,
  ReframePresetWindows,
  ReframeWindowFrame,
  ReframeWindowsDocument,
} from './reframe.js';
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
