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
// The deprecated alias stays re-exported for callers of the old name; `@deprecated` sits on its definition in bridge-helpers.ts, so this intentional re-export is the one allowed reference.
/* eslint-disable-next-line @typescript-eslint/no-deprecated -- intentional deprecated-alias re-export */
export { audioOperationFailure, bridgeOperationFailure } from './internal/bridge-helpers.js';
export type { BridgeRunner } from './internal/bridge-helpers.js';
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
  GRADE_MEMORY_MB,
  GradeParamsSchema,
  SkinRegionSchema,
  createGradeNode,
  gradeNode,
} from './grade.js';
export type { GradeBridgeRunner, GradeParams, SkinRegion } from './grade.js';
