import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

import {
  LOCAL_MEDIA_PROTOCOLS,
  createCappedMediaRunner,
  mediaToolFailure,
  runCheckedMediaCommand,
} from './media-runner.js';
import type {
  MediaCommandOptions,
  MediaCommandRunner,
  MediaRunnerProfile,
} from './media-runner.js';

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
 * File-size reason (quality section 1): the chain, decode, FFT and
 * threshold logic are one self-contained QA check whose pieces share
 * one report shape and threshold table; splitting them would spread the
 * same numeric contract over several files for no reuse elsewhere.
 */

/** Prefix on every QA tool failure so nested wraps stay idempotent. */
const SOUND_QA_FAILURE_PREFIX = 'Sound QA could not run: ';

/** Memory cap for one sound QA decode, in megabytes (constitution C9). */
export const SOUND_QA_MEMORY_MB = 512;

/** Shared media-runner wording and cap for sound QA. */
const SOUND_QA_RUNNER_PROFILE: MediaRunnerProfile = {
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
const SILENCE_FLOOR_DB = -120;

/** Power floor for log-spectrum bins so an empty bin stays finite. */
const SPECTRUM_POWER_FLOOR = 1e-12;

/** Bins below this many dB under a frame's peak are ignored as noise. */
const SPECTRAL_COMPARE_FLOOR_DB = 60;

/**
 * Relative tolerance above the gap bed floor that absorbs frame-phase
 * ripple from a steady bed when its period does not divide the frame
 * length; real reverb tails sit many dB above this floor.
 */
const BED_FLOOR_TOLERANCE = 0.05;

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

/**
 * Builds one registered `CR-E2001` tool failure for sound QA.
 *
 * @param message - What stopped the QA run.
 * @param data - Machine-readable detail.
 * @param cause - Underlying error, when there is one.
 * @returns The `CR-E2001` error.
 */
function soundQaFailure(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutroomError {
  return mediaToolFailure(SOUND_QA_RUNNER_PROFILE, message, data, cause);
}

/** Default capped runner for sound QA media commands. */
const runMediaCommand = createCappedMediaRunner(SOUND_QA_RUNNER_PROFILE);

/**
 * Runs one command through the runner and wraps failures as `CR-E2001`.
 *
 * @param runner - Command runner.
 * @param command - Executable and arguments.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
function runCommand(
  runner: SoundQaCommandRunner,
  command: readonly string[],
  options: MediaCommandOptions,
): Promise<{ stdout: string; stderr: string }> {
  return runCheckedMediaCommand(runner, SOUND_QA_RUNNER_PROFILE, command, options);
}

/** Parsed voice chain stage: `raw` (or `none`) or a `<kind>:<engine>` token. */
interface ParsedChainStage {
  /** Stage kind, or `raw` for the raw microphone token. */
  kind: string;
  /** Engine name after the colon, empty for a bare token. */
  engine: string;
}

/** Engine spellings that switch an optional stage off. */
const DISABLED_STAGE_ENGINES = new Set(['off', 'disabled', 'none', 'false', 'no', '0']);

/** Stage kinds that are voice enhancers when their engine is active. */
const ENHANCER_STAGE_KINDS = new Set(['voice-enhance', 'voice-enhancer', 'enhance']);

/** Engine name prefixes that identify voice enhancer engines. */
const ENHANCER_ENGINE_PREFIXES = ['mossformer', 'clearvoice'];

/**
 * Parses one chain stage under the exact stage grammar: `raw` (or
 * `none` as its old alias) or a `<kind>:<engine>` token. Whitespace
 * around the colon and letter case are normalized so separator
 * variants compare equal; substring matches never make a stage an
 * enhancer.
 *
 * @param stage - Raw stage label from a preset or run report.
 * @returns The parsed kind and engine tokens.
 */
function parseStage(stage: string): ParsedChainStage {
  const normalized = stage.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized === 'raw' || normalized === 'none') {
    return { kind: 'raw', engine: '' };
  }
  const colonIndex = normalized.indexOf(':');
  if (colonIndex < 0) {
    return { kind: normalized, engine: '' };
  }
  return {
    kind: normalized.slice(0, colonIndex).trim(),
    engine: normalized.slice(colonIndex + 1).trim(),
  };
}

/**
 * Builds the normalized joined key of one chain from parsed tokens.
 *
 * @param stages - Chain stages in order.
 * @returns Stable comparison key.
 */
function chainKey(stages: readonly string[]): string {
  return stages
    .map((stage) => {
      const parsed = parseStage(stage);
      return parsed.engine === '' ? parsed.kind : `${parsed.kind}:${parsed.engine}`;
    })
    .join('|');
}

/**
 * Tests whether one stage is an active voice enhancer. Disabled
 * spellings such as `voice-enhance:off` and bare tokens such as
 * `unenhanced` are not enhancers.
 *
 * @param stage - Chain stage label.
 * @returns True for active voice-enhance, MossFormer or ClearVoice stages.
 */
function isEnhancerStage(stage: string): boolean {
  const parsed = parseStage(stage);
  if (parsed.kind === 'raw') {
    return false;
  }
  if (DISABLED_STAGE_ENGINES.has(parsed.kind) || DISABLED_STAGE_ENGINES.has(parsed.engine)) {
    return false;
  }
  return (
    ENHANCER_STAGE_KINDS.has(parsed.kind) ||
    ENHANCER_ENGINE_PREFIXES.some((prefix) => parsed.engine.startsWith(prefix))
  );
}

/**
 * Tests whether a declared chain explicitly names the raw microphone:
 * a non-empty chain whose every parsed stage is `raw` or `none`.
 *
 * @param stages - Declared chain stages.
 * @returns True when the preset mandates the raw mic chain.
 */
function isRawChain(stages: readonly string[]): boolean {
  if (stages.length === 0) {
    return false;
  }
  return stages.every((stage) => parseStage(stage).kind === 'raw');
}

/**
 * Audits the preset-declared voice chain against what a run applied.
 *
 * A raw-mic preset that gets an enhancer fails `CR-E7009`; any other
 * chain difference fails `CR-E7008`. The enhancer finding takes
 * precedence so a forbidden enhancer reports one root cause and fix.
 *
 * @param input - Declared chain, applied chain and raw-mic rule flag.
 * @returns The report record, checks and findings.
 */
export function auditVoiceChain(input: VoiceChainAuditInput): VoiceChainAudit {
  const declared = [...input.declared];
  const applied = [...input.applied];
  const rawMic = input.rawMic;
  const forbiddenStages = applied.filter((stage) => isEnhancerStage(stage));
  const rawMicRule = rawMic || isRawChain(declared);
  const enhancerForbidden = rawMicRule && forbiddenStages.length > 0;
  const chainsDiffer = chainKey(declared) !== chainKey(applied);
  const swapped = !enhancerForbidden && chainsDiffer;
  const swapSubsumed = enhancerForbidden && chainsDiffer;
  const findings: Finding[] = [];
  if (enhancerForbidden) {
    findings.push(
      finding(SOUND_QA_CHECK_CODES.voice_enhancer_forbidden, {
        message:
          `The run enabled voice enhancer stage(s) [${forbiddenStages.join(', ')}] ` +
          `while the preset mandates the raw mic chain [${declared.join(', ')}].`,
        hint: 'Remove the voice-enhance engine from nodes.voice-enhance and run the raw mic chain, or change the preset if enhancement is intended.',
        data: {
          declared,
          applied,
          enhancerStages: forbiddenStages,
          rawMic: rawMicRule,
        },
      }),
    );
  }
  if (swapped) {
    findings.push(
      finding(SOUND_QA_CHECK_CODES.voice_chain_swap, {
        message:
          `The run applied voice chain [${applied.join(', ')}] ` +
          `but the preset declares [${declared.join(', ')}].`,
        hint: 'Run the preset-declared voice chain unchanged, or update sound.voice.clean and nodes.voice-enhance in the preset to the chain that should run.',
        data: { declared, applied },
      }),
    );
  }
  const swapCheck: SoundQaCheck = {
    name: 'voice_chain_swap',
    ok: !swapped,
    detail: swapped
      ? `applied [${applied.join(', ')}] differs from declared [${declared.join(', ')}]`
      : swapSubsumed
        ? `applied [${applied.join(', ')}] differs from declared [${declared.join(', ')}]; swap is subsumed by CR-E7009`
        : `applied [${applied.join(', ')}] matches declared [${declared.join(', ')}]`,
    hard: true,
  };
  const enhancerCheck: SoundQaCheck = {
    name: 'voice_enhancer_forbidden',
    ok: !enhancerForbidden,
    detail: enhancerForbidden
      ? `enhancer stage(s) [${forbiddenStages.join(', ')}] are forbidden by the raw-mic preset`
      : rawMicRule
        ? 'no voice enhancer is active under the raw-mic rule'
        : 'raw-mic rule is not set by the preset',
    hard: true,
  };
  const checks = [swapCheck, enhancerCheck];
  return {
    report: {
      declared,
      applied,
      rawMic: rawMicRule,
      ok: checks.every((check) => check.ok),
    },
    checks,
    findings,
  };
}

/**
 * Downmixes one decoded audio buffer to mono float samples.
 *
 * @param audio - Decoded audio.
 * @param frameCount - Frame count to read.
 * @returns Mono samples.
 */
function monoDownmix(audio: VoiceAudioSamples, frameCount: number): Float64Array {
  const mono = new Float64Array(frameCount);
  if (audio.channels === 1) {
    for (let index = 0; index < frameCount; index += 1) {
      mono[index] = audio.samples[index] ?? 0;
    }
    return mono;
  }
  for (let index = 0; index < frameCount; index += 1) {
    const left = audio.samples[index * 2] ?? 0;
    const right = audio.samples[index * 2 + 1] ?? 0;
    mono[index] = (left + right) * 0.5;
  }
  return mono;
}

/**
 * Converts linear power to dBFS with a floor at silence.
 *
 * @param power - Mean square amplitude.
 * @returns Power in dBFS, floored at {@link SILENCE_FLOOR_DB}.
 */
function powerDb(power: number): number {
  return Math.max(SILENCE_FLOOR_DB, 10 * Math.log10(power + SPECTRUM_POWER_FLOOR));
}

/**
 * Computes the mean square amplitude of one sample span.
 *
 * @param samples - Mono samples.
 * @param start - First sample index.
 * @param end - End sample index (exclusive).
 * @returns Mean square, or 0 for an empty span.
 */
function meanSquare(samples: Float64Array, start: number, end: number): number {
  if (end <= start) {
    return 0;
  }
  let sum = 0;
  for (let index = start; index < end; index += 1) {
    const sample = samples[index] ?? 0;
    sum += sample * sample;
  }
  return sum / (end - start);
}

/**
 * Computes the Pearson correlation between the left and right channels.
 *
 * @param audio - Decoded processed audio.
 * @returns Correlation in [-1, 1], or null for mono or empty audio.
 */
function leftRightCorrelation(audio: VoiceAudioSamples): number | null {
  if (audio.channels !== 2) {
    return null;
  }
  const frameCount = Math.floor(audio.samples.length / 2);
  if (frameCount === 0) {
    return null;
  }
  let sumLeft = 0;
  let sumRight = 0;
  let sumLeftSquared = 0;
  let sumRightSquared = 0;
  let sumProduct = 0;
  for (let index = 0; index < frameCount; index += 1) {
    const left = audio.samples[index * 2] ?? 0;
    const right = audio.samples[index * 2 + 1] ?? 0;
    sumLeft += left;
    sumRight += right;
    sumLeftSquared += left * left;
    sumRightSquared += right * right;
    sumProduct += left * right;
  }
  const meanLeft = sumLeft / frameCount;
  const meanRight = sumRight / frameCount;
  const varianceLeft = sumLeftSquared / frameCount - meanLeft * meanLeft;
  const varianceRight = sumRightSquared / frameCount - meanRight * meanRight;
  const covariance = sumProduct / frameCount - meanLeft * meanRight;
  if (varianceLeft <= SPECTRUM_POWER_FLOOR && varianceRight <= SPECTRUM_POWER_FLOOR) {
    // Digital silence on both channels is effectively mono silence.
    return 1;
  }
  if (varianceLeft <= SPECTRUM_POWER_FLOOR || varianceRight <= SPECTRUM_POWER_FLOOR) {
    // One silent channel against an active one carries no shared image.
    return 0;
  }
  const correlation = covariance / Math.sqrt(varianceLeft * varianceRight);
  return Math.max(-1, Math.min(1, correlation));
}

/**
 * Multiplies one frame by the periodic Hann window and returns its log
 * magnitude spectrum via an in-place radix-2 FFT.
 *
 * @param mono - Mono samples.
 * @param offset - First sample index of the frame.
 * @param hann - Precomputed Hann window.
 * @returns Log magnitude spectrum for bins 0 to N/2 inclusive.
 */
function logSpectrum(mono: Float64Array, offset: number, hann: Float64Array): Float64Array {
  const size = hann.length;
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  for (let index = 0; index < size; index += 1) {
    real[index] = (mono[offset + index] ?? 0) * (hann[index] ?? 0);
  }
  // Bit-reversal permutation, then iterative Cooley-Tukey butterflies.
  for (let index = 1, reversed = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; (reversed & bit) !== 0; bit >>= 1) {
      reversed ^= bit;
    }
    reversed ^= bit;
    if (index < reversed) {
      const tempReal = real[index] ?? 0;
      real[index] = real[reversed] ?? 0;
      real[reversed] = tempReal;
      const tempImaginary = imaginary[index] ?? 0;
      imaginary[index] = imaginary[reversed] ?? 0;
      imaginary[reversed] = tempImaginary;
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const rootReal = Math.cos(angle);
    const rootImaginary = Math.sin(angle);
    for (let start = 0; start < size; start += length) {
      let currentReal = 1;
      let currentImaginary = 0;
      const half = length >> 1;
      for (let offsetInLength = 0; offsetInLength < half; offsetInLength += 1) {
        const firstIndex = start + offsetInLength;
        const secondIndex = firstIndex + half;
        const firstReal = real[firstIndex] ?? 0;
        const firstImaginary = imaginary[firstIndex] ?? 0;
        const secondReal = real[secondIndex] ?? 0;
        const secondImaginary = imaginary[secondIndex] ?? 0;
        const productReal = secondReal * currentReal - secondImaginary * currentImaginary;
        const productImaginary = secondReal * currentImaginary + secondImaginary * currentReal;
        real[firstIndex] = firstReal + productReal;
        imaginary[firstIndex] = firstImaginary + productImaginary;
        real[secondIndex] = firstReal - productReal;
        imaginary[secondIndex] = firstImaginary - productImaginary;
        const nextReal = currentReal * rootReal - currentImaginary * rootImaginary;
        currentImaginary = currentReal * rootImaginary + currentImaginary * rootReal;
        currentReal = nextReal;
      }
    }
  }
  const halfSize = (size >> 1) + 1;
  const magnitudes = new Float64Array(halfSize);
  for (let bin = 0; bin < halfSize; bin += 1) {
    const magnitude = Math.sqrt(
      (real[bin] ?? 0) * (real[bin] ?? 0) + (imaginary[bin] ?? 0) * (imaginary[bin] ?? 0),
    );
    magnitudes[bin] = 20 * Math.log10(magnitude + SPECTRUM_POWER_FLOOR);
  }
  return magnitudes;
}

/**
 * Resolves threshold overrides over the defaults and rejects invalid
 * values so a misconfigured check never skips a required measurement.
 *
 * @param overrides - Partial threshold table from options.
 * @returns The complete validated threshold table.
 * @throws {CutroomError} CR-E2001 when a threshold cannot be measured.
 */
function resolveSoundQaThresholds(overrides?: Partial<SoundQaThresholds>): SoundQaThresholds {
  const thresholds: SoundQaThresholds = {
    ...DEFAULT_SOUND_QA_THRESHOLDS,
    ...overrides,
  };
  const invalid: string[] = [];
  const windowSamples = thresholds.stftWindowSamples;
  if (
    !Number.isFinite(windowSamples) ||
    windowSamples < 2 ||
    !Number.isInteger(windowSamples) ||
    !Number.isInteger(Math.log2(windowSamples))
  ) {
    invalid.push(
      `stftWindowSamples must be a power of two at least 2 (got ${String(windowSamples)})`,
    );
  }
  if (!Number.isFinite(thresholds.frameSeconds) || thresholds.frameSeconds <= 0) {
    invalid.push(`frameSeconds must be positive (got ${String(thresholds.frameSeconds)})`);
  }
  if (
    !Number.isFinite(thresholds.stftHopSamples) ||
    !Number.isInteger(thresholds.stftHopSamples) ||
    thresholds.stftHopSamples <= 0
  ) {
    invalid.push(
      `stftHopSamples must be a positive integer (got ${String(thresholds.stftHopSamples)})`,
    );
  }
  if (invalid.length > 0) {
    throw soundQaFailure(`invalid sound QA thresholds: ${invalid.join('; ')}`, {
      reason: 'invalid-threshold',
      invalid,
    });
  }
  return thresholds;
}

/**
 * Measures the numeric voice-quality metrics of one processed voice
 * against the raw reference.
 *
 * @param options - Raw and processed samples plus thresholds.
 * @returns The measured metrics.
 * @throws {CutroomError} CR-E2001 when thresholds are invalid or the
 *   two sample rates disagree.
 */
export function analyzeVoiceQuality(options: AnalyzeVoiceQualityOptions): VoiceQualityMetrics {
  const thresholds = resolveSoundQaThresholds(options.thresholds);
  if (options.raw.sampleRate !== options.processed.sampleRate) {
    throw soundQaFailure(
      `raw sample rate ${String(options.raw.sampleRate)} Hz does not match processed sample rate ${String(options.processed.sampleRate)} Hz`,
      { reason: 'sample-rate-mismatch' },
    );
  }
  const hasRawReference = options.hasRawReference ?? true;
  const sampleRate = options.processed.sampleRate;
  const processedFrames = Math.floor(options.processed.samples.length / options.processed.channels);
  const rawFrames = Math.floor(options.raw.samples.length / options.raw.channels);
  const processedMono = monoDownmix(options.processed, processedFrames);
  const rawMono = hasRawReference ? monoDownmix(options.raw, rawFrames) : processedMono;
  const frameSize = Math.max(1, Math.round(sampleRate * thresholds.frameSeconds));
  // Bound the frame grid to the shorter buffer so a short processed
  // buffer never counts missing frames as silent gap and dilutes tails.
  const frameCount = Math.floor(Math.min(rawMono.length, processedMono.length) / frameSize);
  const speech: boolean[] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * frameSize;
    speech.push(powerDb(meanSquare(rawMono, start, start + frameSize)) > thresholds.silenceDb);
  }
  let rawSpeechPower = 0;
  let processedSpeechPower = 0;
  let speechFrameCount = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if (speech[frame] !== true) {
      continue;
    }
    const start = frame * frameSize;
    rawSpeechPower += meanSquare(rawMono, start, start + frameSize);
    processedSpeechPower += meanSquare(processedMono, start, start + frameSize);
    speechFrameCount += 1;
  }
  // A loudness master shifts the whole voice by one gain; align the
  // spectrogram to that gain so only timbre changes count as a delta.
  const speechGainDb =
    hasRawReference &&
    speechFrameCount > 0 &&
    rawSpeechPower > SPECTRUM_POWER_FLOOR &&
    processedSpeechPower > SPECTRUM_POWER_FLOOR
      ? 10 * Math.log10(processedSpeechPower / rawSpeechPower)
      : 0;
  // Speech gaps are inner non-speech runs between the first and last
  // speech frame; leading and trailing room tone are not tails.
  const firstSpeech = speech.indexOf(true);
  const lastSpeech = speech.lastIndexOf(true);
  let gapFrameCount = 0;
  let processedTailPower = 0;
  let rawGapPower = 0;
  if (firstSpeech >= 0 && lastSpeech > firstSpeech) {
    const start = firstSpeech;
    const end = lastSpeech;
    let frame = start;
    while (frame <= end) {
      if (speech[frame] === true) {
        frame += 1;
        continue;
      }
      const gapStart = frame;
      while (frame <= end && speech[frame] !== true) {
        frame += 1;
      }
      const gapFrames = frame - gapStart;
      if (gapFrames * thresholds.frameSeconds + 1e-9 < thresholds.minGapSeconds) {
        continue;
      }
      const processedPowers: number[] = [];
      const rawPowers: number[] = [];
      for (let gapFrame = gapStart; gapFrame < frame; gapFrame += 1) {
        const sampleStart = gapFrame * frameSize;
        processedPowers.push(meanSquare(processedMono, sampleStart, sampleStart + frameSize));
        rawPowers.push(meanSquare(rawMono, sampleStart, sampleStart + frameSize));
      }
      // A music bed plays through the whole gap, so its power is the
      // floor of the gap's frame powers. Subtracting that floor removes
      // the bed while a decaying reverb tail stays above it.
      let bedFloorPower = Number.POSITIVE_INFINITY;
      for (const power of processedPowers) {
        bedFloorPower = Math.min(bedFloorPower, power);
      }
      const bedRemovedPower = bedFloorPower * (1 + BED_FLOOR_TOLERANCE);
      for (let index = 0; index < processedPowers.length; index += 1) {
        processedTailPower += Math.max(0, (processedPowers[index] ?? 0) - bedRemovedPower);
        rawGapPower += rawPowers[index] ?? 0;
        gapFrameCount += 1;
      }
    }
  }
  const hasGap = gapFrameCount > 0;
  const gapTailEnergyDb = hasGap ? powerDb(processedTailPower / gapFrameCount) : null;
  const rawGapTailEnergyDb =
    hasGap && hasRawReference ? powerDb(rawGapPower / gapFrameCount) : null;
  const gapTailExcessDb =
    gapTailEnergyDb !== null && rawGapTailEnergyDb !== null
      ? gapTailEnergyDb - rawGapTailEnergyDb
      : null;

  // Spectrogram delta compares speech frames only, so a reverb tail in
  // a gap is owned by the tail check and not double-counted here.
  let spectralTotal = 0;
  let spectralBins = 0;
  let comparedSpectralFrames = 0;
  const windowSize = thresholds.stftWindowSamples;
  const hopSize = thresholds.stftHopSamples;
  const minLength = Math.min(rawMono.length, processedMono.length);
  if (hasRawReference) {
    const hann = new Float64Array(windowSize);
    for (let index = 0; index < windowSize; index += 1) {
      hann[index] = 0.5 * (1 - Math.cos((2 * Math.PI * index) / (windowSize - 1)));
    }
    for (let start = 0; start + windowSize <= minLength; start += hopSize) {
      if (powerDb(meanSquare(rawMono, start, start + windowSize)) <= thresholds.silenceDb) {
        continue;
      }
      const rawSpectrum = logSpectrum(rawMono, start, hann);
      const processedSpectrum = logSpectrum(processedMono, start, hann);
      let rawPeakDb = SILENCE_FLOOR_DB;
      for (const magnitudeDb of rawSpectrum) {
        rawPeakDb = Math.max(rawPeakDb, magnitudeDb);
      }
      // Ignore empty bins near the codec or 16-bit noise floor: a
      // constant gain would otherwise look like a large delta in bins
      // that hold only quantization noise.
      const compareFloorDb = rawPeakDb - SPECTRAL_COMPARE_FLOOR_DB;
      for (let bin = 0; bin < rawSpectrum.length; bin += 1) {
        const rawDb = rawSpectrum[bin] ?? 0;
        if (rawDb < compareFloorDb) {
          continue;
        }
        const alignedProcessedDb = (processedSpectrum[bin] ?? 0) - speechGainDb;
        spectralTotal += Math.abs(alignedProcessedDb - rawDb);
        spectralBins += 1;
      }
      comparedSpectralFrames += 1;
    }
  }
  const spectralDeltaDb = hasRawReference && spectralBins > 0 ? spectralTotal / spectralBins : null;
  return {
    gapTailEnergyDb,
    rawGapTailEnergyDb,
    gapTailExcessDb,
    leftRightCorrelation: leftRightCorrelation(options.processed),
    spectralDeltaDb,
    speechGapSeconds: gapFrameCount * thresholds.frameSeconds,
    comparedSpectralFrames,
  };
}

/**
 * Decodes one media file to interleaved 16 kHz stereo float PCM through
 * FFmpeg under the memory cap, refusing oversized decodes (C9).
 *
 * @param filePath - Media file to decode.
 * @param rawPath - Scratch path for the raw PCM file.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Decoded stereo samples.
 * @throws {CutroomError} CR-E2001 when FFmpeg fails or the file has no samples.
 */
async function decodeAudioFile(
  filePath: string,
  rawPath: string,
  runner: SoundQaCommandRunner,
  options: MediaCommandOptions,
): Promise<VoiceAudioSamples> {
  await runCommand(
    runner,
    [
      'ffmpeg',
      '-nostdin',
      '-hide_banner',
      '-v',
      'error',
      '-y',
      '-protocol_whitelist',
      LOCAL_MEDIA_PROTOCOLS,
      '-threads',
      '2',
      '-i',
      filePath,
      '-vn',
      '-ac',
      '2',
      '-ar',
      String(SOUND_QA_SAMPLE_RATE),
      '-t',
      String(SOUND_QA_MAX_ANALYSIS_SECONDS),
      '-f',
      'f32le',
      rawPath,
    ],
    options,
  );
  try {
    const info = await stat(rawPath);
    if (info.size > SOUND_QA_MAX_DECODED_BYTES) {
      throw soundQaFailure(
        `decoded audio for ${filePath} is ${String(info.size)} bytes, over the ${String(SOUND_QA_MAX_DECODED_BYTES)} byte cap`,
        { path: filePath, reason: 'decode-too-large', bytes: info.size },
      );
    }
    let buffer: Buffer;
    try {
      buffer = await readFile(rawPath);
    } catch (error) {
      throw soundQaFailure(
        `could not read the decoded PCM for ${filePath}`,
        { path: filePath, reason: 'decode-unreadable' },
        error,
      );
    }
    const sampleCount = Math.floor(buffer.length / 4);
    if (sampleCount < 2) {
      throw soundQaFailure(`audio file ${filePath} decoded to no stereo samples`, {
        path: filePath,
        reason: 'empty-audio',
      });
    }
    const samples = new Float32Array(sampleCount);
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getFloat32(index * 4, true);
    }
    return { sampleRate: SOUND_QA_SAMPLE_RATE, channels: 2, samples };
  } finally {
    await rm(rawPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Formats one metric for a report detail or finding message.
 *
 * @param value - Measured number or null.
 * @returns Two-decimal text, or `n/a` when unmeasured.
 */
function formatMetric(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(2);
}

/**
 * Builds the three quality check results from measured metrics.
 *
 * @param metrics - Measured voice-quality metrics.
 * @param thresholds - Threshold table in effect.
 * @param hasRawReference - Whether a raw reference was decoded.
 * @returns Gap-tail, correlation and spectral checks in report order.
 */
function qualityChecks(
  metrics: VoiceQualityMetrics,
  thresholds: SoundQaThresholds,
  hasRawReference: boolean,
): SoundQaCheck[] {
  const gapMeasured = metrics.gapTailEnergyDb !== null;
  const gapExcessOk =
    metrics.gapTailExcessDb === null || metrics.gapTailExcessDb <= thresholds.maxGapTailExcessDb;
  const gapOk =
    !gapMeasured ||
    ((metrics.gapTailEnergyDb ?? 0) <= thresholds.maxGapTailEnergyDb && gapExcessOk);
  const correlationOk =
    metrics.leftRightCorrelation === null ||
    metrics.leftRightCorrelation >= thresholds.minStereoCorrelation;
  const spectralMeasured = metrics.spectralDeltaDb !== null;
  const spectralOk =
    !spectralMeasured || (metrics.spectralDeltaDb ?? 0) <= thresholds.maxSpectralDeltaDb;
  return [
    {
      name: 'voice_gap_tail',
      ok: gapOk,
      detail: gapMeasured
        ? `speech-gap tail ${formatMetric(metrics.gapTailEnergyDb)} dBFS (max ${String(thresholds.maxGapTailEnergyDb)}), excess over raw ${formatMetric(metrics.gapTailExcessDb)} dB (max ${String(thresholds.maxGapTailExcessDb)})`
        : 'no inner speech gaps to measure',
      hard: true,
    },
    {
      name: 'voice_stereo_correlation',
      ok: correlationOk,
      detail:
        metrics.leftRightCorrelation === null
          ? 'mono audio has no left/right pair'
          : `L/R correlation ${formatMetric(metrics.leftRightCorrelation)} (min ${String(thresholds.minStereoCorrelation)})`,
      hard: true,
    },
    {
      name: 'voice_spectral_delta',
      ok: spectralOk,
      detail: spectralMeasured
        ? `spectrogram delta against raw ${formatMetric(metrics.spectralDeltaDb)} dB (max ${String(thresholds.maxSpectralDeltaDb)})`
        : hasRawReference
          ? 'no speech frames to compare against raw'
          : 'raw reference not provided; spectral delta not measured',
      hard: true,
    },
  ];
}

/**
 * Builds the registered finding for one failed quality check.
 *
 * @param check - Failed quality check.
 * @param metrics - Measured metrics attached to finding data.
 * @param thresholds - Threshold table in effect.
 * @returns The registered finding.
 */
function qualityFinding(
  check: SoundQaCheck,
  metrics: VoiceQualityMetrics,
  thresholds: SoundQaThresholds,
): Finding {
  if (check.name === 'voice_gap_tail') {
    return finding(SOUND_QA_CHECK_CODES.voice_gap_tail, {
      message: `Sound QA check 'voice_gap_tail' failed: speech-gap tail ${formatMetric(metrics.gapTailEnergyDb)} dBFS (max ${String(thresholds.maxGapTailEnergyDb)}), excess over raw ${formatMetric(metrics.gapTailExcessDb)} dB (max ${String(thresholds.maxGapTailExcessDb)}).`,
      data: { check: check.name, ...metrics },
    });
  }
  if (check.name === 'voice_stereo_correlation') {
    return finding(SOUND_QA_CHECK_CODES.voice_stereo_correlation, {
      message: `Sound QA check 'voice_stereo_correlation' failed: L/R correlation ${formatMetric(metrics.leftRightCorrelation)} (min ${String(thresholds.minStereoCorrelation)}).`,
      data: { check: check.name, ...metrics },
    });
  }
  return finding(SOUND_QA_CHECK_CODES.voice_spectral_delta, {
    message: `Sound QA check 'voice_spectral_delta' failed: spectrogram delta against raw ${formatMetric(metrics.spectralDeltaDb)} dB (max ${String(thresholds.maxSpectralDeltaDb)}).`,
    data: { check: check.name, ...metrics },
  });
}

/**
 * Runs the voice chain audit and numeric voice-quality checks over one
 * final media file and its optional raw microphone reference.
 *
 * @param options - Paths, chain declaration, thresholds and runner seam.
 * @returns The complete report and every registered finding.
 * @throws {CutroomError} CR-E2001 when an input or FFmpeg decode fails.
 */
export async function checkSoundQa(options: SoundQaOptions): Promise<SoundQaResult> {
  const thresholds = resolveSoundQaThresholds(options.thresholds);
  const declared = [...options.declaredVoiceChain];
  const appliedVoiceChain: readonly string[] | undefined = (options as Partial<SoundQaOptions>)
    .appliedVoiceChain;
  if (appliedVoiceChain === undefined) {
    throw soundQaFailure('the applied voice chain is required', {
      reason: 'missing-applied-chain',
    });
  }
  const applied = [...appliedVoiceChain];
  const rawMic = options.rawMic ?? false;
  const chainAudit = auditVoiceChain({ declared, applied, rawMic });
  const runner = options.runner ?? runMediaCommand;
  const commandOptions: MediaCommandOptions = {
    memoryMb: options.memoryMb ?? SOUND_QA_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const ownsScratch = options.scratchDir === undefined;
  const scratchDir = options.scratchDir ?? (await mkdtemp(join(tmpdir(), 'cutroom-sound-qa-')));
  const findings: Finding[] = [...chainAudit.findings];
  try {
    await mkdir(scratchDir, { recursive: true });
    const processed = await decodeAudioFile(
      options.processedPath,
      join(scratchDir, 'processed.f32'),
      runner,
      commandOptions,
    );
    const raw =
      options.rawPath === undefined
        ? undefined
        : await decodeAudioFile(
            options.rawPath,
            join(scratchDir, 'raw.f32'),
            runner,
            commandOptions,
          );
    const hasRawReference = raw !== undefined;
    const metrics = analyzeVoiceQuality({
      raw: raw ?? processed,
      processed,
      thresholds,
      hasRawReference,
    });
    const checks = [...chainAudit.checks, ...qualityChecks(metrics, thresholds, hasRawReference)];
    for (const check of checks) {
      if (
        !check.ok &&
        check.name !== 'voice_chain_swap' &&
        check.name !== 'voice_enhancer_forbidden'
      ) {
        findings.push(qualityFinding(check, metrics, thresholds));
      }
    }
    return {
      report: {
        ok: checks.every((check) => check.ok),
        voiceChain: chainAudit.report,
        metrics,
        checks,
        errors: checks.filter((check) => !check.ok).map((check) => check.name),
      },
      findings,
    };
  } finally {
    if (ownsScratch) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
