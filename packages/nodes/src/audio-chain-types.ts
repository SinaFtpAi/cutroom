import {
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  CutwrightError,
  finding,
} from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';
import type { LoudnormMeasurement } from '@cutwright/media';
import { z } from 'zod';

/**
 * Memory cap for one audio-chain run, in megabytes: decoding one audio
 * stream, splitting it across shot branches and running two loudnorm
 * passes must fit inside it. The picture is stream-copied, never decoded.
 */
export const AUDIO_CHAIN_MEMORY_MB = 1024;

/**
 * Default voice-chain highpass cutoff in hertz for the audio-chain
 * node: every shot runs `highpass=f=80`. This is the chain cutoff, not
 * the preset music-bed highpass, so it lives here as the node default
 * rather than in `sound.bed.highpass_hz`.
 */
export const AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ = 80;

/**
 * Default per-shot fade-in duration in seconds for the audio-chain node
 * (`afade=t=in:d=0.02`).
 */
export const AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS = 0.02;

/**
 * Default per-shot fade-out duration in seconds for the audio-chain
 * node (`afade=t=out:d=0.04`).
 */
export const AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS = 0.04;

/** Backward-compatible alias for {@link AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ}. */
export const STORY_AUDIO_HIGHPASS_HZ = AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ;

/** Backward-compatible alias for {@link AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS}. */
export const STORY_FADE_IN_SECONDS = AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS;

/** Backward-compatible alias for {@link AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS}. */
export const STORY_FADE_OUT_SECONDS = AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
export const AUDIO_CHAIN_NODE_VERSION = '3' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * One shot of the audio chain: the frame span it covers in the input
 * (`endFrame` exclusive). Shots must tile the input without gaps.
 */
export const AudioChainShotParamsSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
});

/**
 * Parsed params of one audio-chain shot.
 */
export type AudioChainShotParams = z.infer<typeof AudioChainShotParamsSchema>;

/**
 * One declared camera shot of the blueprint the compiler emits: the
 * segment it belongs to and its start frame in SOURCE time. The node
 * maps it onto the measured timeline (see
 * {@link deriveAudioShotsFromTimeline}); it is never a timeline span
 * itself, because measured segment edges move every span boundary.
 */
export const AudioChainDeclaredShotSchema = z.strictObject({
  segmentId: z.string().min(1),
  startFrame: z.number().int().nonnegative(),
});

/**
 * Parsed params of one declared audio-chain shot.
 */
export type AudioChainDeclaredShotParams = z.infer<typeof AudioChainDeclaredShotSchema>;

/**
 * Loudness master of the chain: the integrated loudness (LUFS), true
 * peak ceiling (dBTP) and loudness range (LU) two-pass loudnorm lands
 * on. The defaults match the base preset master (-14 LUFS, -1.5 dBTP,
 * LRA 11); the compiler always emits the preset values. The LUFS and
 * true-peak bounds are the
 * exported `@cutwright/core` constants the compiler validates preset
 * masters against, imported here so node schema and compiler share
 * one spelling instead of two literals that can drift (task P3.08
 * review round 2, finding 9).
 */
export const LoudnessParamsSchema = z.strictObject({
  integratedLufs: z.number().min(AUDIO_CHAIN_MIN_LUFS).max(AUDIO_CHAIN_MAX_LUFS).default(-14),
  truePeakDb: z
    .number()
    .min(AUDIO_CHAIN_MIN_TRUE_PEAK_DB)
    .max(AUDIO_CHAIN_MAX_TRUE_PEAK_DB)
    .default(-1.5),
  loudnessRange: z.number().min(1).max(50).default(11),
});

/**
 * Preset limiter of the chain: the linear output ceiling (0.89 in the
 * base preset master) with optional attack and release in milliseconds.
 * Auto-level stays disabled, matching the generic default, so the
 * limiter only ceilings peaks and never pumps the level before loudnorm.
 */
export const LimiterParamsSchema = z.strictObject({
  // Bounds imported from `@cutwright/core` for the same single-source
  // reason as the loudness bounds above (finding 9).
  limit: z.number().min(AUDIO_CHAIN_MIN_LIMITER).max(AUDIO_CHAIN_MAX_LIMITER).default(0.89),
  attack: z.number().min(0.1).max(80).optional(),
  release: z.number().min(1).max(8000).optional(),
});

/**
 * Params of the `audio-chain` node kind. Timing spans are frames
 * (constitution C3); the fade durations stay in seconds because they
 * are ffmpeg `afade` durations (0.02 s is below one frame at 30 fps,
 * so a frame count could not spell them).
 */
export const AudioChainParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  highpassHz: z.number().nonnegative().default(AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ),
  fadeInSeconds: z.number().positive().default(AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS),
  fadeOutSeconds: z.number().positive().default(AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS),
  loudness: LoudnessParamsSchema.default({
    integratedLufs: -14,
    truePeakDb: -1.5,
    loudnessRange: 11,
  }),
  limiter: LimiterParamsSchema.optional(),
  shots: z.array(AudioChainShotParamsSchema).min(1).optional(),
  // The declared camera-shot blueprint (source frames per segment):
  // with the measured timeline wired, spans derive from it and
  // measured edges win over any declared `shots` tiling.
  declaredShots: z.array(AudioChainDeclaredShotSchema).optional(),
});

/**
 * Parsed params of the `audio-chain` node kind.
 */
export type AudioChainParams = z.infer<typeof AudioChainParamsSchema>;

/**
 * Options for {@link buildAudioChainArgs}.
 */
export interface BuildAudioChainArgsOptions {
  /** Source media file to chain (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed audio-chain params. */
  params: AudioChainParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: Frame;
  /** Timeline frame rate; shot frame spans convert through it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
  /** First-pass loudnorm measurement the apply pass bakes in. */
  measurement: LoudnormMeasurement;
}

/**
 * Options for {@link buildAudioChainMeasureArgs}.
 */
export interface BuildAudioChainMeasureArgsOptions {
  /** Source media file to measure (probed before anything is spawned). */
  inputPath: string;
  /** Parsed audio-chain params. */
  params: AudioChainParams;
  /** Exact number of frames the input holds (validates the shot tiling). */
  frameCount: Frame;
  /** Timeline frame rate; shot frame spans convert through it. */
  frameRate: Rate;
}

/**
 * Builds a registered error for one audio-chain failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function audioChainFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}
