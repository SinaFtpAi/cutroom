/**
 * Stable name of the `@cutroom/nodes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/nodes' as const;

export { ALIGN_MEMORY_MB, AlignParamsSchema, alignNode, createAlignNode } from './align.js';
export type { AlignBridgeRunner, AlignParams } from './align.js';
export {
  TRANSCRIBE_MEMORY_MB,
  TranscribeParamsSchema,
  createTranscribeNode,
  transcribeNode,
} from './transcribe.js';
export type { TranscribeBridgeRunner, TranscribeParams } from './transcribe.js';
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
