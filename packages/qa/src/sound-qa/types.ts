/**
 * Shared sound QA constants, thresholds, report types and command runner
 * types.
 */
import type { Finding } from '@cutwright/core';

import type { MediaCommandRunner, MediaRunnerProfile } from '../media-runner.js';

/** Prefix on every QA tool failure so nested wraps stay idempotent. */
export const SOUND_QA_FAILURE_PREFIX = 'Sound QA could not run: ';

/** Memory cap for one sound QA decode, in megabytes (constitution C9). */
export const SOUND_QA_MEMORY_MB = 512;

/** Shared media-runner wording and cap for sound QA. */
export const SOUND_QA_RUNNER_PROFILE: MediaRunnerProfile = {
  failurePrefix: SOUND_QA_FAILURE_PREFIX,
  failureHint: 'Check that the audio file exists and FFmpeg is installed, then run again.',
  defaultMemoryMb: SOUND_QA_MEMORY_MB,
};

/** Sample rate the QA decodes both sides at, balancing accuracy and memory. */
export const SOUND_QA_SAMPLE_RATE = 16_000;

/** Longest span of each input the QA analyzes, in seconds (C9 cap). */
export const SOUND_QA_MAX_ANALYSIS_SECONDS = 120;

/** Largest decoded PCM buffer accepted from either side, in bytes. */
export const SOUND_QA_MAX_DECODED_BYTES = 64 * 1024 * 1024;

/** Power floor in dBFS used when every sample in a window is silent. */
export const SILENCE_FLOOR_DB = -120;

/** Power floor for log-spectrum bins so an empty bin stays finite. */
export const SPECTRUM_POWER_FLOOR = 1e-12;

/** Bins below this many dB under a frame's peak are ignored as noise. */
export const SPECTRAL_COMPARE_FLOOR_DB = 60;

/**
 * Relative tolerance above the gap bed floor that absorbs frame-phase
 * ripple from a steady bed when its period does not divide the frame
 * length; real reverb tails sit many dB above this floor.
 */
export const BED_FLOOR_TOLERANCE = 0.05;

/**
 * Finding code per sound QA check. Codes are registered in
 * `packages/core/src/findings/registry.ts` inside the P6 range.
 */
export const SOUND_QA_CHECK_CODES = {
  voice_chain_swap: 'CR-E7008',
  voice_enhancer_forbidden: 'CR-E7009',
  voice_gap_tail: 'CR-E7010',
  voice_stereo_correlation: 'CR-E7011',
  voice_spectral_delta: 'CR-E7012',
} as const;

/** Stable name of one sound QA check. */
export type SoundQaCheckName = keyof typeof SOUND_QA_CHECK_CODES;

/**
 * Threshold table for the numeric voice-quality checks. Defaults come
 * from the base preset cut thresholds (`silence_db: -40`,
 * `silence_min_s: 0.12`) and from the P6.12 synthetic fixtures: a clean
 * raw mic measures at the floor, while a reverb tail at about -25 dBFS
 * fails both tail limits.
 */
export interface SoundQaThresholds {
  /** Energy floor in dBFS below which a frame counts as non-speech. */
  silenceDb: number;
  /** Shortest inner speech gap measured for the tail-energy check, in seconds. */
  minGapSeconds: number;
  /** Highest accepted speech-gap tail energy in dBFS. */
  maxGapTailEnergyDb: number;
  /** Highest accepted gap energy excess over the raw reference, in dB. */
  maxGapTailExcessDb: number;
  /** Lowest accepted left/right Pearson correlation. */
  minStereoCorrelation: number;
  /** Highest accepted mean log-spectrum delta against raw, in dB. */
  maxSpectralDeltaDb: number;
  /** Analysis frame duration in seconds. */
  frameSeconds: number;
  /** STFT window size in samples; must be a power of two. */
  stftWindowSamples: number;
  /** STFT hop size in samples. */
  stftHopSamples: number;
}

/** Default thresholds of the numeric voice-quality checks. */
export const DEFAULT_SOUND_QA_THRESHOLDS: Readonly<SoundQaThresholds> = Object.freeze({
  silenceDb: -40,
  minGapSeconds: 0.12,
  maxGapTailEnergyDb: -35,
  maxGapTailExcessDb: 12,
  minStereoCorrelation: 0.2,
  maxSpectralDeltaDb: 6,
  frameSeconds: 0.02,
  stftWindowSamples: 512,
  stftHopSamples: 256,
});

/** Decoded audio samples at one sample rate, interleaved and channel-tagged. */
export interface VoiceAudioSamples {
  /** Sample rate of the decoded samples in Hz. */
  sampleRate: number;
  /** Channel count: 1 for mono, 2 for stereo. */
  channels: 1 | 2;
  /**
   * Interleaved samples. Stereo holds left, right pairs; mono holds
   * one sample per frame.
   */
  samples: Float32Array;
}

/** Numeric measurements of the processed voice against the raw reference. */
export interface VoiceQualityMetrics {
  /** Processed speech-gap tail energy in dBFS, or null without inner gaps. */
  gapTailEnergyDb: number | null;
  /** Raw speech-gap tail energy in dBFS, or null without a raw reference or gap. */
  rawGapTailEnergyDb: number | null;
  /** Gap energy excess of processed over raw in dB, or null when unmeasured. */
  gapTailExcessDb: number | null;
  /** Left/right Pearson correlation in [-1, 1], or null without stereo. */
  leftRightCorrelation: number | null;
  /** Mean log-spectrum absolute delta against raw in dB, or null when unmeasured. */
  spectralDeltaDb: number | null;
  /** Total measured inner speech-gap time in seconds. */
  speechGapSeconds: number;
  /** Number of speech frames compared in the spectrogram delta. */
  comparedSpectralFrames: number;
}

/** Input of {@link auditVoiceChain}. */
export interface VoiceChainAuditInput {
  /** Preset-declared voice chain stages, such as `['voice-clean:deepfilternet']`. */
  declared: readonly string[];
  /** Stages the run actually applied, in order. */
  applied: readonly string[];
  /** True when the preset mandates the raw mic and forbids enhancers. */
  rawMic: boolean;
}

/** Recorded voice chain copied into the run report. */
export interface VoiceChainReport {
  /** Preset-declared voice chain stages, in order. */
  declared: string[];
  /** Stages the run actually applied, in order. */
  applied: string[];
  /** Effective raw-mic rule: the flag or a raw-only declared chain. */
  rawMic: boolean;
  /** True when both chain checks passed. */
  ok: boolean;
}

/** Result of one voice chain audit. */
export interface VoiceChainAudit {
  /** Voice chain record for the run report. */
  report: VoiceChainReport;
  /** Chain checks in report order. */
  checks: SoundQaCheck[];
  /** Findings for failed chain checks. */
  findings: Finding[];
}

/** One named sound QA check result in the report. */
export interface SoundQaCheck {
  /** Stable check name, mapped to a registered finding code. */
  name: SoundQaCheckName;
  /** Whether the check passed. */
  ok: boolean;
  /** Measured values and the expectation in one readable line. */
  detail: string;
  /** Whether a failure invalidates the sound QA gate. */
  hard: boolean;
}

/** Complete sound QA report stored in the export QA run report. */
export interface SoundQaReport {
  /** Whether every sound QA check passed. */
  ok: boolean;
  /** Preset-declared voice chain recording. */
  voiceChain: VoiceChainReport;
  /** Numeric voice-quality measurements. */
  metrics: VoiceQualityMetrics;
  /** Every check in report order. */
  checks: SoundQaCheck[];
  /** Names of failed checks. */
  errors: string[];
}

/** Sound QA report plus its registered findings. */
export interface SoundQaResult {
  /** Complete measured report. */
  report: SoundQaReport;
  /** One registered finding per failed check, in check order. */
  findings: Finding[];
}

/** Options for {@link analyzeVoiceQuality}. */
export interface AnalyzeVoiceQualityOptions {
  /** Decoded reference voice samples; when no raw reference exists, pass processed. */
  raw: VoiceAudioSamples;
  /** Decoded processed or final voice samples. */
  processed: VoiceAudioSamples;
  /** Threshold overrides. */
  thresholds?: Partial<SoundQaThresholds>;
  /** False when `raw` is only a stand-in for a missing raw reference. */
  hasRawReference?: boolean;
}

/** Command runner seam for sound QA decoding and tests. */
export type SoundQaCommandRunner = MediaCommandRunner;

/** Options for {@link checkSoundQa}. */
export interface SoundQaOptions {
  /** Final rendered media file whose audio is measured as the processed voice. */
  processedPath: string;
  /** Raw microphone reference media file, when available. */
  rawPath?: string;
  /** Preset-declared voice chain stages. */
  declaredVoiceChain: readonly string[];
  /** Stages the run actually applied, in order. */
  appliedVoiceChain: readonly string[];
  /** True when the preset mandates the raw mic and forbids enhancers. */
  rawMic?: boolean;
  /** Scratch folder for decoded PCM; a fresh temporary folder by default. */
  scratchDir?: string;
  /** Cancellation signal forwarded to each child process. */
  signal?: AbortSignal;
  /** Memory cap in megabytes for each child; defaults to {@link SOUND_QA_MEMORY_MB}. */
  memoryMb?: number;
  /** Threshold overrides for presets and tests. */
  thresholds?: Partial<SoundQaThresholds>;
  /** Injected command runner for tests. */
  runner?: SoundQaCommandRunner;
}
