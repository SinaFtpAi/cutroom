import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  afade,
  alimiter,
  asetpts,
  asplit,
  atrim,
  concat as concatFilter,
  highpass,
  loudnormApply,
  loudnormMeasure,
  probeMedia,
  run,
} from '@cutroom/media';
import type { LoudnormMeasurement, MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `audio-chain` node kind (task P3.08): the story audio finish that
 * runs after the overlay. Every shot of the timeline is trimmed from the
 * input audio, highpassed at 80 Hz, faded in over 0.02 s and out over
 * 0.04 s (the Siavash story build.py shot chain), and the faded branches
 * are concatenated back into one stream in shot order. An optional
 * limiter (the preset master ceiling) guards the concat, and the whole
 * stream is then mastered with two-pass `loudnorm`: a measurement pass
 * (`print_format=json`) reads the integrated loudness, true peak, LRA
 * and threshold from ffmpeg's stderr report, and the apply pass bakes
 * those measured values into the second loudnorm filter, so the output
 * lands on the preset master instead of guessing one gain.
 *
 * Inputs and outputs: the node takes the overlaid video and returns a
 * video carrying the chained audio. The picture stream is copied
 * untouched (`-c:v copy`); only the audio is decoded, so no second 4K
 * picture decode happens here (constitution C9). The audio is written
 * as float PCM in a MOV intermediate that the final encode re-encodes
 * to AAC. Shots tile the input exactly (the punch rule): a gap would
 * drop audio and an overlap would repeat it, and neither may pass
 * silently. When no shots are declared, the whole input is one shot, so
 * the chain fades only the head and tail.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, measure, apply, verify and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 */

/**
 * Memory cap for one audio-chain run, in megabytes: decoding one audio
 * stream, splitting it across shot branches and running two loudnorm
 * passes must fit inside it. The picture is stream-copied, never decoded.
 */
export const AUDIO_CHAIN_MEMORY_MB = 1024;

/**
 * Story voice highpass cutoff in hertz (task P3.08): the Siavash story
 * audio chain runs `highpass=f=80` on every shot. This is the voice
 * chain cutoff, not the preset music-bed highpass, so it lives here as
 * the node default rather than in `sound.bed.highpass_hz`.
 */
export const STORY_AUDIO_HIGHPASS_HZ = 80;

/**
 * Per-shot fade-in duration in seconds (task P3.08; the build.py
 * `afade=t=in:d=0.02` of every story shot).
 */
export const STORY_FADE_IN_SECONDS = 0.02;

/**
 * Per-shot fade-out duration in seconds (task P3.08; the build.py
 * `afade=t=out:d=0.04` ending every story shot).
 */
export const STORY_FADE_OUT_SECONDS = 0.04;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const AUDIO_CHAIN_NODE_VERSION = '1' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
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
 * Loudness master of the chain: the integrated loudness (LUFS), true
 * peak ceiling (dBTP) and loudness range (LU) two-pass loudnorm lands
 * on. The defaults spell the Studio master (-14 LUFS, -1.5 dBTP, LRA
 * 11) that the preset `sound.master` also carries; the compiler always
 * emits the preset values.
 */
const LoudnessParamsSchema = z.strictObject({
  integratedLufs: z.number().min(-70).max(-5).default(-14),
  truePeakDb: z.number().min(-9).max(0).default(-1.5),
  loudnessRange: z.number().min(1).max(50).default(11),
});

/**
 * Preset limiter of the chain: the linear output ceiling (0.89 in the
 * base preset master) with optional attack and release in milliseconds.
 * Auto-level stays disabled, the Studio `mix.py` form, so the limiter
 * only ceilings peaks and never pumps the level before loudnorm.
 */
const LimiterParamsSchema = z.strictObject({
  limit: z.number().min(0.0625).max(1).default(0.89),
  attack: z.number().min(0.1).max(80).optional(),
  release: z.number().min(1).max(8000).optional(),
});

/**
 * Params of the `audio-chain` node kind. Timing spans are frames
 * (constitution C3); the fade durations stay in seconds because they
 * are ffmpeg `afade` durations from the story build (0.02 s is below
 * one frame at 30 fps, so a frame count could not spell them).
 */
export const AudioChainParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  highpassHz: z.number().nonnegative().default(STORY_AUDIO_HIGHPASS_HZ),
  fadeInSeconds: z.number().positive().default(STORY_FADE_IN_SECONDS),
  fadeOutSeconds: z.number().positive().default(STORY_FADE_OUT_SECONDS),
  loudness: LoudnessParamsSchema.default({
    integratedLufs: -14,
    truePeakDb: -1.5,
    loudnessRange: 11,
  }),
  limiter: LimiterParamsSchema.optional(),
  shots: z.array(AudioChainShotParamsSchema).min(1).optional(),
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
function audioChainFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Resolves the effective shot tiling: the declared shots, or the whole
 * input as one shot when none are declared. Declared shots must tile
 * the input exactly and leave room for both fades, for the same reason
 * the punch shots must: a gap drops audio, an overlap repeats it, and
 * fades longer than a shot would fade the same audio twice.
 *
 * @param params - Parsed audio-chain params.
 * @param frameCount - Exact input frame count.
 * @param frameRate - Timeline frame rate for the fade-fit check.
 * @returns The shots in tiling order.
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
 *   a gap, an overlap, a reversed span or over-long fades.
 */
function resolveShots(
  params: AudioChainParams,
  frameCount: Frame,
  frameRate: Rate,
): AudioChainShotParams[] {
  if (frameCount < 1) {
    throw audioChainFailure(
      'CR-E3101',
      `Audio chain needs at least one frame, got ${String(frameCount)}.`,
      'Probe the input again so the audio-chain frame count is the input frame count.',
      { expectedFrameCount: Number(frameCount) },
    );
  }
  const shots = params.shots ?? [{ startFrame: 0, endFrame: Number(frameCount) }];
  const totalFrames = Number(frameCount);
  let expectedStartFrame = 0;
  for (const shot of shots) {
    if (
      !Number.isInteger(shot.startFrame) ||
      shot.startFrame < 0 ||
      !Number.isInteger(shot.endFrame) ||
      shot.endFrame <= shot.startFrame
    ) {
      throw audioChainFailure(
        'CR-E3003',
        `Audio-chain shot frames ${String(shot.startFrame)} to ${String(shot.endFrame)} are invalid.`,
        'Pass a shot start frame at or above 0 and an end frame after it.',
        { startFrame: shot.startFrame, endFrame: shot.endFrame },
      );
    }
    if (shot.startFrame !== expectedStartFrame) {
      throw audioChainFailure(
        'CR-E3003',
        `Audio-chain shot at frame ${String(shot.startFrame)} does not continue the previous shot ending at frame ${String(expectedStartFrame)}; the shots must tile the input without gaps or overlaps.`,
        'Make each shot start where the previous shot ended, from frame 0 to the last frame.',
        {
          startFrame: shot.startFrame,
          expectedStartFrame,
          endFrame: shot.endFrame,
          frameCount: totalFrames,
        },
      );
    }
    const shotSeconds = frameToSeconds(toFrame(shot.endFrame - shot.startFrame), frameRate);
    if (params.fadeInSeconds + params.fadeOutSeconds > shotSeconds) {
      throw audioChainFailure(
        'CR-E3003',
        `Audio-chain fades of ${String(params.fadeInSeconds)} s and ${String(params.fadeOutSeconds)} s do not fit inside the ${String(shotSeconds)} s shot at frames ${String(shot.startFrame)} to ${String(shot.endFrame)}.`,
        'Shorten the fades or lengthen the shot.',
        {
          startFrame: shot.startFrame,
          endFrame: shot.endFrame,
          fadeInSeconds: params.fadeInSeconds,
          fadeOutSeconds: params.fadeOutSeconds,
          shotSeconds,
        },
      );
    }
    expectedStartFrame = shot.endFrame;
  }
  if (expectedStartFrame !== totalFrames) {
    throw audioChainFailure(
      'CR-E3003',
      `Audio-chain shots end at frame ${String(expectedStartFrame)}, not at the input's last frame ${String(totalFrames)}; the shots must tile the whole input.`,
      'End the last shot at the input frame count.',
      { endFrame: expectedStartFrame, frameCount: totalFrames },
    );
  }
  return shots;
}

/**
 * The filter chain of one shot branch: trim to the shot span, reset
 * timestamps, highpass, then fade in at the branch head and out at its
 * tail. The fade-out starts one fade duration before the branch end so
 * the branch still ends exactly at its shot boundary after the concat.
 *
 * @param shot - Shot span in input frames.
 * @param params - Parsed params carrying cutoff and fade durations.
 * @param frameRate - Timeline frame rate for the span conversion.
 * @returns The comma-joined filter chain of this shot.
 */
function shotBranchChain(
  shot: AudioChainShotParams,
  params: AudioChainParams,
  frameRate: Rate,
): string {
  const startSeconds = frameToSeconds(toFrame(shot.startFrame), frameRate);
  const endSeconds = frameToSeconds(toFrame(shot.endFrame), frameRate);
  const shotSeconds = endSeconds - startSeconds;
  return [
    atrim({ startSeconds, endSeconds }),
    asetpts('PTS-STARTPTS'),
    highpass({ frequencyHz: params.highpassHz }),
    afade({ type: 'in', startTimeSeconds: 0, durationSeconds: params.fadeInSeconds }),
    afade({
      type: 'out',
      startTimeSeconds: shotSeconds - params.fadeOutSeconds,
      durationSeconds: params.fadeOutSeconds,
    }),
  ].join(',');
}

/**
 * Builds the audio filtergraph of the chain up to one loudnorm filter
 * text: one trimmed, faded branch per shot (split from a single decode,
 * so the source is decoded once), concatenated in shot order, then the
 * optional limiter and the loudnorm stage. Both passes share this
 * graph; only the loudnorm stage differs between measure and apply.
 *
 * @param params - Parsed audio-chain params.
 * @param shots - Resolved tiling shots.
 * @param frameRate - Timeline frame rate for the span conversions.
 * @param loudnormFilter - Measure or apply loudnorm filter text.
 * @returns The filtergraph ending at the `[aout]` label.
 */
function audioGraph(
  params: AudioChainParams,
  shots: readonly AudioChainShotParams[],
  frameRate: Rate,
  loudnormFilter: string,
): string {
  const parts: string[] = [];
  if (shots.length === 1) {
    const onlyShot = shots[0] ?? { startFrame: 0, endFrame: 0 };
    parts.push(`[0:a]${shotBranchChain(onlyShot, params, frameRate)}[acat]`);
  } else {
    const splitLabels = shots.map((unused, shotIndex) => `[s${String(shotIndex)}]`).join('');
    parts.push(`[0:a]${asplit(shots.length)}${splitLabels}`);
    shots.forEach((shot, shotIndex) => {
      parts.push(
        `[s${String(shotIndex)}]${shotBranchChain(shot, params, frameRate)}[a${String(shotIndex)}]`,
      );
    });
    const concatLabels = shots.map((unused, shotIndex) => `[a${String(shotIndex)}]`).join('');
    parts.push(
      `${concatLabels}${concatFilter({ segments: shots.length, videoStreams: 0, audioStreams: 1 })}[acat]`,
    );
  }
  const stages: string[] = [];
  if (params.limiter !== undefined) {
    stages.push(
      alimiter({
        limit: params.limiter.limit,
        ...(params.limiter.attack === undefined ? {} : { attack: params.limiter.attack }),
        ...(params.limiter.release === undefined ? {} : { release: params.limiter.release }),
        autoLevel: false,
      }),
    );
  }
  stages.push(loudnormFilter);
  parts.push(`[acat]${stages.join(',')}[aout]`);
  return parts.join(';');
}

/**
 * The loudnorm target of the params, in the media builder's shape.
 *
 * @param params - Parsed audio-chain params.
 * @returns The loudnorm target for measure and apply.
 */
function loudnormTarget(params: AudioChainParams): {
  integratedLufs: number;
  truePeakDb: number;
  loudnessRange: number;
} {
  return {
    integratedLufs: params.loudness.integratedLufs,
    truePeakDb: params.loudness.truePeakDb,
    loudnessRange: params.loudness.loudnessRange,
  };
}

/**
 * Builds ffmpeg arguments for the loudnorm measurement pass, without
 * the `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The chain runs up to a `print_format=json` loudnorm whose
 * report lands on stderr for {@link parseLoudnormMeasurement}; audio
 * only is measured into the null muxer, so no file is written.
 *
 * @param options - Input, params and probed frame count.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
 *   shots that do not tile the input, over-long fades, or a loudness
 *   target outside ffmpeg's ranges (from the loudnorm builder).
 */
export function buildAudioChainMeasureArgs(options: BuildAudioChainMeasureArgsOptions): string[] {
  const rate = options.params.rate ?? options.frameRate;
  const shots = resolveShots(options.params, options.frameCount, rate);
  // The measure filter validates the loudness target before anything runs.
  const graph = audioGraph(
    options.params,
    shots,
    rate,
    loudnormMeasure(loudnormTarget(options.params)),
  );
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-y',
    '-i',
    options.inputPath,
    '-filter_complex',
    graph,
    '-map',
    '[aout]',
    '-f',
    'null',
    '-',
  ];
}

/**
 * Builds ffmpeg arguments for the apply pass, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * The picture (when the input has one) is stream-copied with an exact
 * `-frames:v N` and matching `-t`; the chained audio is written as
 * float PCM. All source metadata is stripped.
 *
 * @param options - Input, output, params, probed streams and measurement.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
 *   shots that do not tile the input, over-long fades, or a measurement
 *   outside ffmpeg's ranges (from the loudnorm builder).
 */
export function buildAudioChainArgs(options: BuildAudioChainArgsOptions): string[] {
  const rate = options.params.rate ?? options.frameRate;
  const shots = resolveShots(options.params, options.frameCount, rate);
  const graph = audioGraph(
    options.params,
    shots,
    rate,
    loudnormApply(loudnormTarget(options.params), options.measurement),
  );
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-filter_complex',
    graph,
  ];
  if (options.hasVideo) {
    args.push('-map', '0:v:0', '-c:v', 'copy');
  }
  args.push(
    '-map',
    '[aout]',
    '-c:a',
    'pcm_f32le',
    '-map_metadata',
    '-1',
    '-map_metadata:s:a',
    '-1',
  );
  if (options.hasVideo) {
    args.push(
      '-map_metadata:s:v',
      '-1',
      '-map_chapters',
      '-1',
      '-frames:v',
      String(options.frameCount),
      '-t',
      frameToSeconds(options.frameCount, rate).toFixed(DURATION_DECIMALS),
    );
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Parses one loudnorm measurement report from ffmpeg stderr lines.
 * ffmpeg prefixes every report line with its filter label (such as
 * `[Parsed_loudnorm_0 @ 0x...]`); the prefix is stripped per line the
 * way the silence lines are stripped in `@cutroom/media`, and the JSON
 * object between the first `{` and the last `}` is read. The report
 * carries strings that may be `-inf` for silent input, which `Number`
 * turns into `NaN` and which this parser refuses: mastering silence to
 * a loudness target is meaningless and must fail loudly instead.
 *
 * @param lines - Stderr lines collected during the measurement pass.
 * @returns The measurement in the media builder's shape.
 * @throws {CutroomError} CR-E3003 when no report is present or a value
 *   is missing or not finite.
 */
export function parseLoudnormMeasurement(lines: readonly string[]): LoudnormMeasurement {
  const stripped = lines.map((line) => line.replace(/^\[[^\]]*\]\s*/, ''));
  const joined = stripped.join('\n');
  const openBrace = joined.indexOf('{');
  const closeBrace = joined.lastIndexOf('}');
  if (openBrace < 0 || closeBrace <= openBrace) {
    throw audioChainFailure(
      'CR-E3003',
      'The loudnorm measurement pass printed no JSON report.',
      'Run the measurement again so ffmpeg prints its loudnorm report, or check that the input audio is audible.',
      { reason: 'loudnorm-report-missing' },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(joined.slice(openBrace, closeBrace + 1)) as unknown;
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3003', {
        message: 'The loudnorm measurement report is not valid JSON.',
        hint: 'Run the measurement again so ffmpeg prints a clean loudnorm report.',
        data: { reason: 'loudnorm-report-invalid' },
      }),
      { cause: error },
    );
  }
  const report = parsedJson as Record<string, unknown>;
  const readValue = (field: string): number => {
    const raw = report[field];
    const value =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value)) {
      throw audioChainFailure(
        'CR-E3003',
        `Loudnorm measurement field "${field}" is missing or not finite (got ${String(raw)}).`,
        'Give the audio chain audible audio to master; silent input measures -inf and cannot be loudness-matched.',
        {
          reason: 'loudnorm-value-invalid',
          field,
          value: typeof raw === 'string' || typeof raw === 'number' ? raw : null,
        },
      );
    }
    return value;
  };
  return {
    measuredIntegratedLufs: readValue('input_i'),
    measuredTruePeakDb: readValue('input_tp'),
    measuredLoudnessRange: readValue('input_lra'),
    measuredThresholdLufs: readValue('input_thresh'),
    targetOffsetDb: readValue('target_offset'),
  };
}

/**
 * Options for {@link assertAudioChainOutput}.
 */
export interface AssertAudioChainOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was chained, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Probe result of the finished audio-chain file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished chain holds the input frame count (when it has
 * video) and a PCM audio stream, throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutroomError} CR-E3101 when frames or audio disagree.
 */
export function assertAudioChainOutput(options: AssertAudioChainOutputOptions): void {
  if (options.outputProbe.video !== null) {
    const actualFrames = Number(options.outputProbe.durationFrames);
    if (actualFrames !== options.expectedFrameCount) {
      throw audioChainFailure(
        'CR-E3101',
        `Audio-chain frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
        'Re-run the audio chain so it is encoded again with the exact input frame count.',
        {
          outputPath: options.outputPath,
          sourcePath: options.sourcePath,
          expectedFrameCount: options.expectedFrameCount,
          actualFrameCount: actualFrames,
        },
      );
    }
  }
  const audioCodec = options.outputProbe.audio?.codecName ?? null;
  if (!audioCodec?.startsWith('pcm_')) {
    throw audioChainFailure(
      'CR-E3101',
      `Audio-chain output for ${options.outputPath} has no PCM audio stream (got ${audioCodec ?? 'none'}).`,
      'Re-run the audio chain so the mastered audio is written as PCM again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: audioCodec,
      },
    );
  }
}

/**
 * Creates the `audio-chain` node kind.
 *
 * @returns The `audio-chain` node kind.
 */
export function createAudioChainNode(): NodeKind<AudioChainParams, { video: 'video' }> {
  return {
    kind: 'audio-chain',
    version: AUDIO_CHAIN_NODE_VERSION,
    params: AudioChainParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    resources: { memoryMb: AUDIO_CHAIN_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<AudioChainParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw audioChainFailure(
          'CR-E2001',
          'The audio-chain node has no video input.',
          'Connect a video asset to the video input of the audio-chain node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.audio === null) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no audio stream to chain: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no measurable timeline to chain audio on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but the shot spans are read
      // in timeline frames: a video probed at another rate would put
      // every fade at the wrong audio time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den
      ) {
        throw audioChainFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }

      const outputPath = join(ctx.tmpDir, 'audio-chain.mov');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Pass one measures to the null muxer; the report is collected
        // from the stderr callback because the runner returns only a
        // tail of the log.
        const measurementLines: string[] = [];
        await run(
          'ffmpeg',
          buildAudioChainMeasureArgs({
            inputPath: video.path,
            params: ctx.params,
            frameCount: probe.durationFrames,
            frameRate: rate,
          }),
          {
            memoryMb: AUDIO_CHAIN_MEMORY_MB,
            signal: ctx.signal,
            onStderrLine: (line) => {
              measurementLines.push(line);
            },
          },
        );
        const measurement = parseLoudnormMeasurement(measurementLines);
        await run(
          'ffmpeg',
          buildAudioChainArgs({
            inputPath: video.path,
            outputPath: tempPath,
            params: ctx.params,
            frameCount: probe.durationFrames,
            frameRate: rate,
            hasVideo: probe.video !== null,
            measurement,
          }),
          { memoryMb: AUDIO_CHAIN_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertAudioChainOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the audio-chain output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished audio-chain output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Chained audio of ${video.path} to ${String(ctx.params.loudness.integratedLufs)} LUFS.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'audio-chain',
            kind: 'audio-chain',
            kindVersion: AUDIO_CHAIN_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `audio-chain` node kind: the shared instance planners and
 * executors register.
 */
export const audioChainNode: NodeKind<AudioChainParams, { video: 'video' }> =
  createAudioChainNode();
