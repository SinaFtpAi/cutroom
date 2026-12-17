import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CutwrightError,
  MIX_MAX_HIGHPASS_HZ,
  MIX_MAX_UNDER_VOICE_LU,
  MIX_MIN_UNDER_VOICE_LU,
  finding,
  frameToSeconds,
  toFrame,
} from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import {
  afade,
  aformat,
  amix,
  aresample,
  asetpts,
  atrim,
  equalizer,
  escapeFilterValue,
  highpass,
  loudnormMeasure,
  parseLoudnormMeasurement,
  probeMedia,
  run,
} from '@cutwright/media';
import type { LoudnormMeasurement, MediaProbe } from '@cutwright/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `mix` node kind (task P6.04): the reel sound mix. The voice
 * soundtrack of the input video (which already carries the placed
 * sound effects from the `sfx` node, task P6.03) is summed with the
 * music bed (32-bit float throughout), the bed levelled so its
 * integrated loudness sits `underVoiceLu` below the voice's (the
 * measured bed-placement rule), after the preset highpass and EQ bands
 * and before the frame dips that pull the bed down under lines which
 * must land in near silence (0.25 s ramps).
 * Optional fades shape the head and tail of the mixed bus. The
 * picture is stream-copied and the mix is written as float PCM in a
 * MOV intermediate; the `loudness` node masters it next.
 *
 * The bed gain is measured, never guessed: one loudnorm pass reads
 * the voice integrated loudness, a second reads the EQ'd,
 * timeline-trimmed bed, and the gain is their difference less
 * `underVoiceLu`. Silent voice or bed therefore refuses in the
 * measurement parse (a silent bed has no level to place under).
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, measure, mix, verify and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 */

/**
 * Memory cap for one mix run, in megabytes: two loudness measure
 * passes plus the mix encode over copied picture fit inside it (the
 * planned `mix` declaration in `compile.ts`). The picture is
 * stream-copied, never decoded.
 */
export const MIX_MEMORY_MB = 1024;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const MIX_NODE_VERSION = '1' as const;

/**
 * Loudnorm target of the measure passes, in the media builder's
 * shape. The measured integrated loudness does not depend on the
 * target, so the base preset master values serve as the dummy target;
 * only `measured_I` is read back.
 */
const MEASURE_TARGET: { integratedLufs: number; loudnessRange: number; truePeakDb: number } = {
  integratedLufs: -14,
  truePeakDb: -1.5,
  loudnessRange: 11,
};

/**
 * One EQ band of the bed chain, in the media builder's terms: a
 * peaking band at `frequencyHz` with `gainDb` and an optional width.
 * A reel's `sfx.yaml` bed block can carry two
 * (`equalizer=f=300:t=q:w=1:g=-3` and the 3 kHz twin at -2).
 */
export const MixEqBandParamsSchema = z.strictObject({
  frequencyHz: z
    .number()
    .positive()
    .max(20000, { error: 'Bed EQ frequencyHz must be at most 20000 hertz.' }),
  gainDb: z
    .number()
    .min(-24, { error: 'Bed EQ gainDb must be between -24 and 24 decibels.' })
    .max(24, { error: 'Bed EQ gainDb must be between -24 and 24 decibels.' })
    .refine((gain) => Number.isFinite(gain), {
      error: 'Bed EQ gainDb must be a finite number of decibels.',
    }),
  widthType: z.enum(['h', 'q', 'o', 's', 'k']).optional(),
  width: z.number().positive().optional(),
});

/**
 * Parsed params of one bed EQ band.
 */
export type MixEqBandParams = z.infer<typeof MixEqBandParamsSchema>;

/**
 * One bed dip: a frame window of the timeline over which the bed is
 * pulled down by `gainDb` (zero or negative), with ramped edges.
 * Dips are decisions of the edit (a line landing in near silence);
 * the kit stores them as `[firstFrame, lastFrame, dB]` triples.
 */
export const MixDipParamsSchema = z
  .strictObject({
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    gainDb: z
      .number()
      .min(-60, { error: 'Bed dip gainDb must be between -60 and 0 decibels.' })
      .max(0, { error: 'Bed dip gainDb must dip: 0 or below.' })
      .refine((gain) => Number.isFinite(gain), {
        error: 'Bed dip gainDb must be a finite number of decibels.',
      }),
  })
  .refine((dip) => dip.endFrame > dip.startFrame, {
    error: 'Bed dip endFrame must be after its startFrame.',
    path: ['endFrame'],
  });

/**
 * Parsed params of one bed dip.
 */
export type MixDipParams = z.infer<typeof MixDipParamsSchema>;

/**
 * Params of the `mix` node kind: the bed placement under the voice.
 * `underVoiceLu` and `highpassHz` mirror the preset `sound.bed`
 * block (base reel preset: 13 LU under the voice, 40 Hz highpass);
 * `eqBands`, `dips` and `dipRampSeconds` carry optional bed EQ bands
 * and dip ramps (0.25 s dip ramps). Fades are seconds because they are
 * ffmpeg `afade` durations on the
 * mixed bus (the story chain precedent). The placement and highpass
 * bounds come from `@cutwright/core`, so the compiler refuses the same
 * preset values this schema does (audit #1, major 2).
 */
export const MixParamsSchema = z.strictObject({
  underVoiceLu: z
    .number()
    .min(MIX_MIN_UNDER_VOICE_LU, {
      error: `underVoiceLu must be at least ${String(MIX_MIN_UNDER_VOICE_LU)} loudness units.`,
    })
    .max(MIX_MAX_UNDER_VOICE_LU, {
      error: `underVoiceLu must be at most ${String(MIX_MAX_UNDER_VOICE_LU)} loudness units.`,
    })
    .refine((placement) => Number.isFinite(placement), {
      error: 'underVoiceLu must be a finite number of loudness units.',
    })
    .default(13),
  highpassHz: z
    .number()
    .nonnegative()
    .max(MIX_MAX_HIGHPASS_HZ, {
      error: `highpassHz must be at most ${String(MIX_MAX_HIGHPASS_HZ)} hertz.`,
    })
    .default(40),
  eqBands: z.array(MixEqBandParamsSchema).default([]),
  dips: z.array(MixDipParamsSchema).default([]),
  dipRampSeconds: z.number().positive().default(0.25),
  fadeInSeconds: z.number().positive().max(60).optional(),
  fadeOutSeconds: z.number().positive().max(60).optional(),
});

/**
 * Parsed params of the `mix` node kind.
 */
export type MixParams = z.infer<typeof MixParamsSchema>;

/**
 * Options for {@link buildMixArgs}.
 */
export interface BuildMixArgsOptions {
  /** Video file carrying the voice soundtrack (with the effects). */
  videoPath: string;
  /** Music bed audio file (already looped to length by `music`). */
  bedPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed mix params carrying placement, EQ, dips and fades. */
  params: MixParams;
  /** Measured bed gain in decibels placing the bed under the voice. */
  bedGainDb: number;
  /** Sample rate every branch is resampled to, from the voice probe. */
  sampleRate: number;
  /** Channel count of the voice: 1 (mono) or 2 (stereo). */
  channels: number;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: number;
  /** Timeline frame rate; dip frames and `-t` derive from it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
}

/**
 * Options for {@link assertMixOutput}.
 */
export interface AssertMixOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the bed was mixed onto, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Probe result of the finished mix file. */
  outputProbe: MediaProbe;
}

/**
 * Builds a registered error for one mix failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function mixFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Formats one number for ffmpeg filter text: fixed-precision decimal
 * with trailing zeroes dropped, so graph text stays readable and
 * stable (the `sfx` node formats its gains the same way).
 *
 * @param value - Number to format.
 * @returns Filter text such as `-12.5`.
 */
function formatFilterNumber(value: number): string {
  return String(Number(value.toFixed(DURATION_DECIMALS)));
}

/**
 * Formats the measured bed gain for the ffmpeg `volume` filter,
 * refusing values outside the sane -96 to +96 dB band. This package
 * writes the text locally because `@cutwright/media` has no volume
 * builder yet (the same note as the `sfx` node's gain text).
 *
 * @param gainDb - Bed gain in decibels.
 * @returns Filter text such as `-12.5`.
 * @throws {CutwrightError} CR-E3003 when the gain is not finite or out
 *   of band.
 */
function formatBedGainDb(gainDb: number): string {
  if (!Number.isFinite(gainDb) || gainDb < -96 || gainDb > 96) {
    throw mixFailure(
      'CR-E3003',
      `Bed gain must be a finite number between -96 and 96 dB; got ${String(gainDb)}.`,
      'Measure the voice and bed again so the bed gain lands in range.',
      { gainDb, reason: 'bed-gain-out-of-range' },
    );
  }
  return formatFilterNumber(gainDb);
}

/**
 * Builds the frame-evaluated volume filter of one bed dip: unity
 * outside the window, the dip gain inside it, and linear ramps of
 * `dipRampSeconds` (clamped to half the window) at both edges, the
 * kit envelope form. The expression is built from validated numbers
 * only and quoted through the media escaper, so gain and frame text
 * can never break out of the filtergraph.
 *
 * @param dip - Dip window in timeline frames and gain in dB.
 * @param frameRate - Timeline frame rate; the window converts through it.
 * @param dipRampSeconds - Edge ramp length in seconds.
 * @returns Filter text such as `volume='if(between(t,...),...)':eval=frame`.
 */
function dipVolumeFilter(dip: MixDipParams, frameRate: Rate, dipRampSeconds: number): string {
  const startSeconds = frameToSeconds(toFrame(dip.startFrame), frameRate);
  const endSeconds = frameToSeconds(toFrame(dip.endFrame), frameRate);
  const windowSeconds = endSeconds - startSeconds;
  const rampSeconds = Math.min(dipRampSeconds, windowSeconds / 2);
  const dipGain = 10 ** (dip.gainDb / 20);
  const gainText = formatFilterNumber(dipGain);
  const rampSecondsText = formatFilterNumber(rampSeconds);
  const startText = formatFilterNumber(startSeconds);
  const rampStartText = formatFilterNumber(startSeconds + rampSeconds);
  const rampEndText = formatFilterNumber(endSeconds - rampSeconds);
  const endText = formatFilterNumber(endSeconds);
  const expression =
    `if(between(t,${startText},${endText}),` +
    `if(lt(t,${rampStartText}),1+(${gainText}-1)*(t-${startText})/${rampSecondsText},` +
    `if(gt(t,${rampEndText}),${gainText}+(1-${gainText})*(t-${rampEndText})/${rampSecondsText},${gainText})),1)`;
  return `volume=${escapeFilterValue(expression, 'bed dip expression')}:eval=frame`;
}

/**
 * The bed branch chain up to the timeline trim: reset timestamps,
 * preset highpass, EQ bands in order, resample to the voice shape,
 * then (for the mix render only) the measured bed gain and the dip
 * envelopes, and finally pad-or-trim to the timeline duration so a
 * short bed tails into silence and a long one ends with the picture.
 * `apad` is written raw because `@cutwright/media` has no apad builder
 * yet; the duration it pads to is a validated number.
 *
 * @param params - Parsed mix params carrying EQ, dips and ramp.
 * @param sampleRate - Voice sample rate every branch resamples to.
 * @param channels - Voice channel count (1 or 2).
 * @param durationSeconds - Timeline duration the bed is trimmed to.
 * @param frameRate - Timeline frame rate for the dip windows.
 * @param bedGainDb - Measured gain for the render, or null for the
 *   measurement pass (which reads the un-gained, un-dipped bed, the
 *   kit order).
 * @returns The comma-joined filter chain of the bed branch.
 */
function bedBranchChain(
  params: MixParams,
  sampleRate: number,
  channels: number,
  durationSeconds: number,
  frameRate: Rate,
  bedGainDb: number | null,
): string {
  const layout = channels === 1 ? 'mono' : 'stereo';
  const chain: string[] = [asetpts('PTS-STARTPTS'), highpass({ frequencyHz: params.highpassHz })];
  for (const band of params.eqBands) {
    chain.push(
      equalizer({
        frequencyHz: band.frequencyHz,
        gainDb: band.gainDb,
        ...(band.widthType === undefined ? {} : { widthType: band.widthType }),
        ...(band.width === undefined ? {} : { width: band.width }),
      }),
    );
  }
  chain.push(aresample(sampleRate), aformat({ channelLayouts: [layout] }));
  if (bedGainDb !== null) {
    chain.push(`volume=${formatBedGainDb(bedGainDb)}dB`);
    for (const dip of params.dips) {
      chain.push(dipVolumeFilter(dip, frameRate, params.dipRampSeconds));
    }
  }
  chain.push('apad', atrim({ endSeconds: durationSeconds }), asetpts('PTS-STARTPTS'));
  return chain.join(',');
}

/**
 * Runs one loudnorm measurement pass over a single input branch and
 * returns the measurement. The stderr callback collects the report
 * lines because the runner returns only a tail of the log (the
 * `audio-chain` pattern); silent branches refuse in the parse.
 *
 * @param inputPath - File whose audio branch is measured.
 * @param branchChain - Graph chain from `[0:a]` to the loudnorm stage.
 * @param signal - Cancellation signal forwarded to the runner.
 * @returns The parsed loudnorm measurement.
 */
async function measureBranchLoudness(
  inputPath: string,
  branchChain: string,
  signal: AbortSignal,
): Promise<LoudnormMeasurement> {
  const lines: string[] = [];
  await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-y',
      '-i',
      inputPath,
      '-filter_complex',
      `[0:a]${branchChain},${loudnormMeasure(MEASURE_TARGET)}[aout]`,
      '-map',
      '[aout]',
      '-f',
      'null',
      '-',
    ],
    {
      memoryMb: MIX_MEMORY_MB,
      signal,
      onStderrLine: (line) => {
        lines.push(line);
      },
    },
  );
  return parseLoudnormMeasurement(lines);
}

/**
 * Builds ffmpeg arguments for one mix render, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * The voice branch is reset to the timeline head and normalised to
 * the probed rate and layout; the bed branch carries the preset
 * highpass, EQ bands, the measured under-voice gain, the dip
 * envelopes and the timeline trim. The mix keeps the first input's
 * duration with normalisation off, so the measured bed placement
 * stays exact; optional fades shape the mixed head and tail. The
 * picture is copied with an exact frame count and matching `-t`,
 * and all source metadata is stripped.
 *
 * @param options - Inputs, output, params, gain and probed shape.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3101 for a zero frame count; CR-E3003
 *   for an invalid gain, sample rate, channel count, fades that do
 *   not fit the timeline, or a dip ending past the frame count.
 */
export function buildMixArgs(options: BuildMixArgsOptions): string[] {
  if (options.frameCount < 1) {
    throw mixFailure(
      'CR-E3101',
      `Mix needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the mix frame count is the input frame count.',
      { expectedFrameCount: options.frameCount },
    );
  }
  if (!Number.isInteger(options.sampleRate) || options.sampleRate < 1) {
    throw mixFailure(
      'CR-E3003',
      `Mix sample rate must be a positive whole number; got ${String(options.sampleRate)}.`,
      'Probe the soundtrack again for its sample rate.',
      { sampleRate: options.sampleRate, reason: 'sample-rate-invalid' },
    );
  }
  if (options.channels !== 1 && options.channels !== 2) {
    throw mixFailure(
      'CR-E3003',
      `Mix supports mono or stereo soundtracks; got ${String(options.channels)} channels.`,
      'Re-export the soundtrack as mono or stereo before mixing the bed.',
      { channels: options.channels, reason: 'channels-unsupported' },
    );
  }
  formatBedGainDb(options.bedGainDb);

  const durationSeconds = frameToSeconds(toFrame(options.frameCount), options.frameRate);
  const fadeInSeconds = options.params.fadeInSeconds ?? 0;
  const fadeOutSeconds = options.params.fadeOutSeconds ?? 0;
  if (fadeInSeconds + fadeOutSeconds >= durationSeconds) {
    throw mixFailure(
      'CR-E3003',
      `Mix fades of ${String(fadeInSeconds)} s in and ${String(fadeOutSeconds)} s out do not fit inside the ${String(durationSeconds)} s timeline.`,
      'Shorten the mix fades or lengthen the timeline.',
      { fadeInSeconds, fadeOutSeconds, durationSeconds, reason: 'fades-do-not-fit' },
    );
  }
  // A dip ending past the timeline never completes its ramp-out, and
  // a dip wholly past the end would silently do nothing, so both
  // refuse here like the fades above (the `sfx` anchor bound): the
  // window is end-exclusive, so ending exactly at frameCount is in.
  for (const dip of options.params.dips) {
    if (dip.endFrame > options.frameCount) {
      throw mixFailure(
        'CR-E3003',
        `Mix bed dip frames ${String(dip.startFrame)}-${String(dip.endFrame)} end past the ${String(options.frameCount)} frames timeline.`,
        `Move the dip so it ends at or before frame ${String(options.frameCount)}.`,
        {
          startFrame: dip.startFrame,
          endFrame: dip.endFrame,
          gainDb: dip.gainDb,
          frameCount: options.frameCount,
          reason: 'dip-out-of-range',
        },
      );
    }
  }

  const layout = options.channels === 1 ? 'mono' : 'stereo';
  const shapeChain = `${aresample(options.sampleRate)},${aformat({ channelLayouts: [layout] })}`;
  const parts: string[] = [`[0:a]${asetpts('PTS-STARTPTS')},${shapeChain}[voice]`];
  parts.push(
    `[1:a]${bedBranchChain(
      options.params,
      options.sampleRate,
      options.channels,
      durationSeconds,
      options.frameRate,
      options.bedGainDb,
    )}[bed]`,
  );
  const busChain: string[] = [amix({ inputs: 2, duration: 'first', normalize: false })];
  if (options.params.fadeInSeconds !== undefined) {
    busChain.push(
      afade({ type: 'in', startTimeSeconds: 0, durationSeconds: options.params.fadeInSeconds }),
    );
  }
  if (options.params.fadeOutSeconds !== undefined) {
    busChain.push(
      afade({
        type: 'out',
        startTimeSeconds: durationSeconds - options.params.fadeOutSeconds,
        durationSeconds: options.params.fadeOutSeconds,
      }),
    );
  }
  parts.push(`[voice][bed]${busChain.join(',')}[aout]`);
  const graph = parts.join(';');

  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.videoPath,
    '-i',
    options.bedPath,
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
      durationSeconds.toFixed(DURATION_DECIMALS),
    );
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Asserts a finished mix holds the input frame count (when it has
 * video) and a PCM audio stream, throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames or audio disagree.
 */
export function assertMixOutput(options: AssertMixOutputOptions): void {
  if (options.outputProbe.video !== null) {
    const actualFrames = Number(options.outputProbe.durationFrames);
    if (actualFrames !== options.expectedFrameCount) {
      throw mixFailure(
        'CR-E3101',
        `Mix frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
        'Re-run the mix so it is encoded again with the exact input frame count.',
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
    throw mixFailure(
      'CR-E3101',
      `Mix output for ${options.outputPath} has no PCM audio stream (got ${audioCodec ?? 'none'}).`,
      'Re-run the mix so the mixed audio is written as PCM again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: audioCodec,
      },
    );
  }
}

/**
 * Creates the `mix` node kind.
 *
 * @returns The `mix` node kind.
 */
export function createMixNode(): NodeKind<MixParams, { video: 'video' }> {
  return {
    kind: 'mix',
    version: MIX_NODE_VERSION,
    params: MixParamsSchema,
    inputs: { video: 'video', bed: 'audio' },
    outputs: { video: 'video' },
    // Heavy (constitution C9): two loudness measure passes plus the
    // mix encode run over the copied stream, so the executor must
    // take the heavy lock, like `audio-chain` (task P3.08 review
    // finding 5).
    resources: { heavy: true, memoryMb: MIX_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<MixParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw mixFailure(
          'CR-E2001',
          'The mix node has no video input.',
          'Connect a video asset to the video input of the mix node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const bed = ctx.inputs.bed;
      if (bed === undefined) {
        throw mixFailure(
          'CR-E2001',
          'The mix node has no bed input.',
          'Connect the music bed audio asset to the bed input of the mix node.',
          { reason: 'missing-input', input: 'bed' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.audio === null) {
        throw mixFailure(
          'CR-E3002',
          `Media file has no audio stream to mix a bed under: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw mixFailure(
          'CR-E3002',
          `Media file has no measurable timeline to mix a bed onto: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but dip windows are read
      // in timeline frames: a video probed at another rate would put
      // every dip at the wrong audio time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * ctx.rate.den !== ctx.rate.num * probe.frameRate.den
      ) {
        throw mixFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(ctx.rate.num)}/${String(ctx.rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: ctx.rate,
          },
        );
      }
      const bedProbe = await probeMedia(bed.path, { signal: ctx.signal });
      if (bedProbe.audio === null) {
        throw mixFailure(
          'CR-E3002',
          `Bed file has no audio stream to mix under the voice: ${bed.path}.`,
          'Check that the bed is a complete audio file, or re-export it and try again.',
          { path: bed.path, reason: 'bed-no-audio-stream' },
        );
      }
      const sampleRate = probe.audio.sampleRate;
      const channels = probe.audio.channels;
      if (sampleRate === null || channels === null) {
        throw mixFailure(
          'CR-E3002',
          `Media file reports no sample rate or channel count to mix onto: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-shape' },
        );
      }
      // The soundtrack shape is checked here, before any measure pass
      // runs, because buildMixArgs would only refuse it after both
      // loudness measurements had already decoded the branches.
      if (channels !== 1 && channels !== 2) {
        throw mixFailure(
          'CR-E3003',
          `Mix supports mono or stereo soundtracks; got ${String(channels)} channels.`,
          'Re-export the soundtrack as mono or stereo before mixing the bed.',
          { channels, reason: 'channels-unsupported' },
        );
      }

      // Measure first, mix second (the kit order): the voice pass
      // reads the soundtrack as mixed so far (voice plus effects),
      // the bed pass reads the EQ'd bed trimmed to the timeline, and
      // their difference less underVoiceLu is the bed gain. Both
      // passes refuse here, before any encode, when a branch is
      // silent.
      const frameCount = Number(probe.durationFrames);
      const durationSeconds = frameToSeconds(toFrame(frameCount), ctx.rate);
      const layout = channels === 1 ? 'mono' : 'stereo';
      const shapeChain = `${aresample(sampleRate)},${aformat({ channelLayouts: [layout] })}`;
      const voiceMeasurement = await measureBranchLoudness(
        video.path,
        `${asetpts('PTS-STARTPTS')},${shapeChain}`,
        ctx.signal,
      );
      const bedMeasurement = await measureBranchLoudness(
        bed.path,
        bedBranchChain(ctx.params, sampleRate, channels, durationSeconds, ctx.rate, null),
        ctx.signal,
      );
      const bedGainDb =
        voiceMeasurement.measuredIntegratedLufs -
        ctx.params.underVoiceLu -
        bedMeasurement.measuredIntegratedLufs;

      const outputPath = join(ctx.tmpDir, 'mix.mov');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await run(
          'ffmpeg',
          buildMixArgs({
            videoPath: video.path,
            bedPath: bed.path,
            outputPath: tempPath,
            params: ctx.params,
            bedGainDb,
            sampleRate,
            channels,
            frameCount,
            frameRate: ctx.rate,
            hasVideo: probe.video !== null,
          }),
          { memoryMb: MIX_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertMixOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: frameCount,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the mix output file: ${outputPath}.`,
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
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished mix output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      const signedGainDb = `${bedGainDb >= 0 ? '+' : ''}${bedGainDb.toFixed(1)}`;
      ctx.log.info(
        `Mixed the bed under the voice (bed gain ${signedGainDb} dB, voice ${voiceMeasurement.measuredIntegratedLufs.toFixed(1)} LUFS, bed ${bedMeasurement.measuredIntegratedLufs.toFixed(1)} LUFS).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'mix',
            kind: 'mix',
            kindVersion: MIX_NODE_VERSION,
            inputs: [video.key, bed.key],
          },
        },
      };
    },
  };
}

/**
 * The `mix` node kind: the shared instance planners and executors
 * register.
 */
export const mixNode: NodeKind<MixParams, { video: 'video' }> = createMixNode();
