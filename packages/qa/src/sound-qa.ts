/**
 * Voice chain lock and voice-quality QA (task P6.12, features F-33,
 * F-50 and F-54).
 *
 * The module has two halves that share one report and finding set:
 * {@link auditVoiceChain} records the preset-declared voice chain in the
 * run report and fails a silent swap (`CR-E7008`) or an enhancer that a
 * raw-mic preset forbids (`CR-E7009`); {@link analyzeVoiceQuality} and
 * {@link checkSoundQa} measure three numeric voice-quality signals
 * against the raw microphone: speech-gap tail energy (`CR-E7010`), L/R
 * correlation (`CR-E7011`) and spectrogram delta (`CR-E7012`).
 *
 * This module re-exports the public API from the `sound-qa/` modules:
 * shared types and constants, chain audit, metrics and the QA runner.
 */
export {
  DEFAULT_SOUND_QA_THRESHOLDS,
  SOUND_QA_CHECK_CODES,
  SOUND_QA_MAX_ANALYSIS_SECONDS,
  SOUND_QA_MAX_DECODED_BYTES,
  SOUND_QA_MEMORY_MB,
  SOUND_QA_SAMPLE_RATE,
} from './sound-qa/types.js';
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
} from './sound-qa/types.js';
export { auditVoiceChain } from './sound-qa/chain.js';
export { analyzeVoiceQuality } from './sound-qa/metrics.js';
export { checkSoundQa } from './sound-qa/checks.js';
