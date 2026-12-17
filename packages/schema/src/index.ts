/**
 * Stable name of the `@cutwright/schema` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/schema' as const;

export {
  IdSchema,
  LayerSchema,
  PathSchema,
  PositiveIntSchema,
  SecondsPairSchema,
  SecondsSchema,
  VersionSchema,
} from './common.js';
export type { FilePath, Id, Layer, PositiveInt, Seconds, SecondsPair, Version } from './common.js';
export { WorkspacePathsSchema, WorkspaceSchema } from './workspace.js';
export type { Workspace, WorkspacePaths } from './workspace.js';
export {
  BedPresetSchema,
  CameraPresetSchema,
  CaptionHighlightsSchema,
  CaptionsPresetSchema,
  CreatorIdentitySchema,
  CutPresetSchema,
  DraftRenderPresetSchema,
  EngineDeviceChoiceSchema,
  FinishBlurRegionPresetSchema,
  FinalRenderPresetSchema,
  FinishPresetSchema,
  GradePresetSchema,
  GradeSkinRegionPresetSchema,
  GraphicsPresetSchema,
  LookPresetSchema,
  MasterPresetSchema,
  MattePresetSchema,
  NodeEnginePresetSchema,
  NodesPresetSchema,
  PresetFormatSchema,
  PresetLanguageSchema,
  PresetSchema,
  RenderPresetSchema,
  ReviewPresetSchema,
  SoundPresetSchema,
  TextPresetSchema,
  TranscribePresetSchema,
  VoicePresetSchema,
  X264PresetNameSchema,
  YoutubePresetSchema,
} from './preset.js';
export type {
  BedPreset,
  CameraPreset,
  CaptionHighlights,
  CaptionsPreset,
  CreatorIdentity,
  CutPreset,
  DraftRenderPreset,
  EngineDeviceChoice,
  FinalRenderPreset,
  FinishBlurRegionPreset,
  FinishPreset,
  GradePreset,
  GradeSkinRegionPreset,
  GraphicsPreset,
  LookPreset,
  MasterPreset,
  MattePreset,
  NodeEnginePreset,
  NodesPreset,
  Preset,
  PresetFormat,
  PresetLanguage,
  RenderPreset,
  ReviewPreset,
  SoundPreset,
  TextPreset,
  TranscribePreset,
  VoicePreset,
  X264PresetName,
  YoutubePreset,
} from './preset.js';
export { CueAtSchema, CueEffectSchema, CueSchema, CuesSchema } from './cues.js';
export type { Cue, CueAt, CueEffect, Cues } from './cues.js';
export {
  AssetSourceSchema,
  CaptionOverrideGroupSchema,
  ChapterSchema,
  CaptionsOverridesSchema,
  EditBedSchema,
  EditCaptionsSchema,
  EditExportItemSchema,
  EditSchema,
  EditSoundSchema,
  MarkerSchema,
  SegmentExpectSchema,
  SegmentSchema,
  SegmentsFileSchema,
  SfxCueSchema,
  ShotSchema,
  SourceSchema,
  TakesSchema,
} from './edit.js';
export type {
  AssetSource,
  CaptionOverrideGroup,
  Chapter,
  CaptionsOverrides,
  Edit,
  EditBed,
  EditCaptions,
  EditExportItem,
  EditSound,
  EditSource,
  Marker,
  Segment,
  SegmentExpect,
  SfxCue,
  Shot,
  Takes,
} from './edit.js';
export {
  ISSUE_EVENT_SOURCES,
  ISSUE_REPORT_KINDS,
  IssueEventSchema,
  IssueEventSourceSchema,
  IssueReportKindSchema,
} from './issue.js';
export type { IssueEvent, IssueEventSource, IssueReportKind } from './issue.js';
export {
  FEEDBACK_EVENT_KINDS,
  FEEDBACK_EVENT_OUTCOMES,
  FeedbackEventKindSchema,
  FeedbackEventOutcomeSchema,
  FeedbackEventRangeSchema,
  FeedbackEventSchema,
} from './feedback.js';
export type {
  FeedbackEvent,
  FeedbackEventKind,
  FeedbackEventOutcome,
  FeedbackEventRange,
} from './feedback.js';
export {
  BlockDurationSchema,
  BlockManifestSchema,
  BlockSoundSchema,
  BlockVariableSchema,
} from './block.js';
export type { BlockDuration, BlockManifest, BlockSound, BlockVariable } from './block.js';
export {
  JSON_SCHEMA_FILES,
  JSON_SCHEMA_KINDS,
  jsonSchemaFor,
  renderJsonSchema,
} from './jsonschema.js';
export type { JsonSchemaKind } from './jsonschema.js';
export {
  BenchFixtureSchema,
  BenchFixturesFileSchema,
  BenchReportEntrySchema,
  BenchReportSchema,
  BenchRunSchema,
  BenchRunStatusSchema,
} from './bench.js';
export type {
  BenchFixture,
  BenchFixturesFile,
  BenchReportEntry,
  BenchReportFile,
  BenchRun,
  BenchRunStatus,
} from './bench.js';
export { loadYaml, loadYamlWithSchema, stringifyYamlValue } from './load.js';
export type {
  LoadFinding,
  LoadFindingLocation,
  LoadFindingSeverity,
  LoadYamlOptions,
  LoadYamlParseResult,
  LoadYamlResult,
  YamlSourceLocation,
} from './load.js';
export { damerauLevenshtein, suggest } from './suggest.js';
export {
  ScriptEntrySchema,
  ScriptFileSchema,
  ScriptLineIdSchema,
  ScriptLineSchema,
  ScriptPartSchema,
  expandScriptLines,
  normalizeScriptEntries,
  pickerLineId,
} from './script.js';
export type { ScriptEntry, ScriptFile, ScriptLine, ScriptLineId, ScriptPart } from './script.js';
export { ActorSchema, isActor } from './actor.js';
export type { Actor } from './actor.js';
export {
  NOTE_SCOPES,
  NOTE_TOPICS,
  STATION_KINDS,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
  NoteInputSchema,
  NoteSchema,
  NoteScopeSchema,
  NoteTopicSchema,
  StationEventKindSchema,
  StationListSchema,
  StationNameSchema,
  StationStateSchema,
  defaultStationNames,
  resolveStationNames,
} from './station.js';
export type {
  Note,
  NoteInput,
  NoteScope,
  NoteTopic,
  StationEventKind,
  StationKind,
  StationList,
  StationName,
  StationState,
} from './station.js';
export {
  PROJECT_PRIORITIES,
  PROJECT_ROLES,
  ProjectPrioritySchema,
  ProjectRoleSchema,
} from './project.js';
export type { ProjectPriority, ProjectRole } from './project.js';
