/**
 * Stable name of the `@cutroom/nodes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/nodes' as const;

export { ALIGN_MEMORY_MB, AlignParamsSchema, alignNode, createAlignNode } from './align.js';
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
  TRANSCRIBE_MEMORY_MB,
  TranscribeParamsSchema,
  createTranscribeNode,
  transcribeNode,
} from './transcribe.js';
export type { TranscribeBridgeRunner, TranscribeParams } from './transcribe.js';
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
  audioOperationFailure,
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
