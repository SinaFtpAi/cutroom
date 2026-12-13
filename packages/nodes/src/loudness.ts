import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  CutroomError,
  finding,
  frameToSeconds,
  toFrame,
} from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  alimiter,
  aresample,
  loudnormApply,
  loudnormMeasure,
  parseLoudnormMeasurement,
  probeMedia,
  run,
} from '@cutroom/media';
import type { LoudnormMeasurement, MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `loudness` node kind (task P6.04): the mastering step after
 * `mix`. It runs two-pass loudnorm to the preset master (integrated
 * loudness, true-peak ceiling and loudness range, linear mode by
 * default) behind the preset limiter ceiling, exactly the kit
 * `mix.py` order (limiter, then measure, then applied loudnorm), and
 * reports the mastered integrated loudness, true peak and loudness
 * range as a JSON asset next to the mastered video. The picture is
 * stream-copied; the audio is written as float PCM in a MOV
 * intermediate that the final encode re-encodes to AAC.
 *
 * The report is measured from the finished file with a third
 * loudnorm pass, not copied from the target: a report that only
 * restates the target would pass even when the apply pass landed
 * off (non-linear limiting, silent heads), which is the failure the
 * Done-when bound (-14 LUFS within 0.5 LU, true peak at most
 * -1.5 dBTP) exists to catch.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, measure, apply, re-measure,
 * verify and stamp two assets in one dispatch (the same shape as the
 * other node kinds in this package, and as `audio-chain`, whose
 * two-pass figure this mirrors).
 */

/**
 * Memory cap for one loudness run, in megabytes: three loudnorm
 * decode passes over one copied stream fit inside it (the same cap
 * as `audio-chain`, which runs the same figure). The picture is
 * stream-copied, never decoded.
 */
export const LOUDNESS_MEMORY_MB = 1024;

/**
 * The landing bound the mastered report must meet (task P6.04 Done
 * when): integrated loudness within 0.5 LU of the preset master and
 * true peak at most -1.5 dBTP. Exported so export QA and the reel
 * pipeline gate against one spelling instead of re-typing the bound.
 */
export const REQUIRED_LOUDNESS_TOLERANCES = {
  integratedLufs: 0.5,
  truePeakDb: -1.5,
} as const;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const LOUDNESS_NODE_VERSION = '1' as const;

/**
 * Limiter attack in the kit `mix.py` master form
 * (`alimiter=limit=0.89:attack=2:release=60:level=disabled`).
 */
const MASTER_LIMITER_ATTACK_MS = 2;
/**
 * Limiter release in the kit `mix.py` master form (see
 * {@link MASTER_LIMITER_ATTACK_MS}).
 */
const MASTER_LIMITER_RELEASE_MS = 60;
/**
 * Output sample rate of the mastered audio in hertz: the kit mixes
 * work at 48 kHz (`SR = 48000` in `mix.py`) and the delivery encode
 * expects 48 kHz stereo, so loudnorm's 192 kHz internal rate is
 * resampled back down after the apply pass.
 */
const MASTER_SAMPLE_RATE_HZ = 48000;

/**
 * Preset loudness master of this node: integrated loudness (LUFS),
 * true-peak ceiling (dBTP), optional linear limiter ceiling and
 * loudness range (LU). The shape mirrors the `sound.master` preset
 * block the compiler emits for `loudness` (`lufs`, `truePeakDb`,
 * `limiter`), with the bounds imported from `@cutroom/core` so node
 * schema and compiler share one spelling (the `audio-chain`
 * precedent, task P3.08 review finding 9). The defaults spell the
 * Studio master (-14 LUFS, -1.5 dBTP, LRA 11).
 */
const MasterParamsSchema = z.strictObject({
  lufs: z.number().min(AUDIO_CHAIN_MIN_LUFS).max(AUDIO_CHAIN_MAX_LUFS).default(-14),
  truePeakDb: z
    .number()
    .min(AUDIO_CHAIN_MIN_TRUE_PEAK_DB)
    .max(AUDIO_CHAIN_MAX_TRUE_PEAK_DB)
    .default(-1.5),
  limiter: z.number().min(AUDIO_CHAIN_MIN_LIMITER).max(AUDIO_CHAIN_MAX_LIMITER).optional(),
  loudnessRange: z.number().min(1).max(50).default(11),
});

/**
 * Params of the `loudness` node kind. `linear` selects loudnorm's
 * linear mode (default on, the kit form): the mastered level then
 * moves by gain alone when the true-peak ceiling allows it, and the
 * limiter only catches the peaks linear mode cannot.
 */
export const LoudnessParamsSchema = z.strictObject({
  // A full-object default (the `audio-chain` precedent): zod uses a
  // `.default({})` value as-is without running the inner defaults,
  // so an absent master would carry no loudness values at all.
  master: MasterParamsSchema.default({ lufs: -14, loudnessRange: 11, truePeakDb: -1.5 }),
  linear: z.boolean().default(true),
});

/**
 * Parsed params of the `loudness` node kind.
 */
export type LoudnessParams = z.infer<typeof LoudnessParamsSchema>;

/**
 * The mastered loudness report written beside the video: the
 * measured integrated loudness, true peak and loudness range of the
 * finished file, with the target they were mastered to.
 */
export interface LoudnessReport {
  /** Measured integrated loudness of the finished audio, in LUFS. */
  integratedLufs: number;
  /** Measured true peak of the finished audio, in dBTP. */
  truePeakDb: number;
  /** Measured loudness range of the finished audio, in LU. */
  loudnessRange: number;
  /** Integrated loudness target the audio was mastered to, in LUFS. */
  targetIntegratedLufs: number;
  /** True-peak ceiling the audio was mastered to, in dBTP. */
  targetTruePeakDb: number;
  /** Whether loudnorm ran in linear mode. */
  linear: boolean;
}

/**
 * Options for {@link buildLoudnessMeasureArgs}.
 */
export interface BuildLoudnessMeasureArgsOptions {
  /** Media file to measure (probed before anything is spawned). */
  inputPath: string;
  /** Parsed loudness params carrying the master and limiter. */
  params: LoudnessParams;
  /**
   * Apply the preset limiter before measuring (default true, the
   * mastering figure). The report pass over the finished file passes
   * false: the finished audio already carries the limiter, and
   * limiting it again would report a peak the listener never hears.
   */
  withLimiter?: boolean;
}

/**
 * Options for {@link buildLoudnessArgs}.
 */
export interface BuildLoudnessArgsOptions {
  /** Source media file to master (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed loudness params carrying the master and limiter. */
  params: LoudnessParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: number;
  /** Timeline frame rate; the `-t` value derives from it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
  /** First-pass loudnorm measurement the apply pass bakes in. */
  measurement: LoudnormMeasurement;
}

/**
 * Options for {@link assertLoudnessOutput}.
 */
export interface AssertLoudnessOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was mastered, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Probe result of the finished loudness file. */
  outputProbe: MediaProbe;
}

/**
 * Builds a registered error for one loudness failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function loudnessFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * The limiter filter text of the master, or nothing when the master
 * sets no ceiling. Auto-level stays disabled and lookahead latency
 * is compensated (the `audio-chain` precedent): the picture is
 * stream-copied, so an uncompensated limiter delay would shift the
 * mastered audio samples against it.
 *
 * @param params - Parsed loudness params.
 * @returns Filter text such as `alimiter=limit=0.89:...`, or empty.
 */
function limiterFilter(params: LoudnessParams): string {
  if (params.master.limiter === undefined) {
    return '';
  }
  return alimiter({
    limit: params.master.limiter,
    attack: MASTER_LIMITER_ATTACK_MS,
    release: MASTER_LIMITER_RELEASE_MS,
    autoLevel: false,
    latency: true,
  });
}

/**
 * The loudnorm target of the params, in the media builder's shape.
 *
 * @param params - Parsed loudness params.
 * @returns The loudnorm target for measure and apply.
 */
function loudnormTarget(params: LoudnessParams): {
  integratedLufs: number;
  truePeakDb: number;
  loudnessRange: number;
} {
  return {
    integratedLufs: params.master.lufs,
    truePeakDb: params.master.truePeakDb,
    loudnessRange: params.master.loudnessRange,
  };
}

/**
 * Builds ffmpeg arguments for one loudnorm measurement pass over a
 * file's audio, without the `ffmpeg` executable. Pure: the same
 * options always give the same arguments. The report lands on stderr
 * for {@link parseLoudnormMeasurement}; audio only is measured into
 * the null muxer, so no file is written. The mastering measure runs
 * behind the limiter (the figure the apply pass bakes in); the
 * report measure over the finished file passes `withLimiter: false`.
 *
 * @param options - Input, params and limiter choice.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for a loudness target outside
 *   ffmpeg's ranges (from the loudnorm builder).
 */
export function buildLoudnessMeasureArgs(options: BuildLoudnessMeasureArgsOptions): string[] {
  const stages: string[] = [];
  if (options.withLimiter !== false) {
    const limiter = limiterFilter(options.params);
    if (limiter !== '') {
      stages.push(limiter);
    }
  }
  stages.push(loudnormMeasure(loudnormTarget(options.params)));
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-y',
    '-i',
    options.inputPath,
    '-filter_complex',
    `[0:a]${stages.join(',')}[aout]`,
    '-map',
    '[aout]',
    '-f',
    'null',
    '-',
  ];
}

/**
 * Builds ffmpeg arguments for the mastering apply pass, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The picture (when the input has one) is stream-copied
 * with an exact `-frames:v N` and matching `-t`; the mastered audio
 * is resampled to the delivery rate and written as float PCM. All
 * source metadata is stripped.
 *
 * @param options - Input, output, params, probed streams and measurement.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for a measurement or target outside
 *   ffmpeg's ranges (from the loudnorm builder).
 */
export function buildLoudnessArgs(options: BuildLoudnessArgsOptions): string[] {
  const stages: string[] = [];
  const limiter = limiterFilter(options.params);
  if (limiter !== '') {
    stages.push(limiter);
  }
  stages.push(
    loudnormApply(
      { ...loudnormTarget(options.params), linear: options.params.linear },
      options.measurement,
    ),
  );
  stages.push(aresample(MASTER_SAMPLE_RATE_HZ));
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-filter_complex',
    `[0:a]${stages.join(',')}[aout]`,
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
      frameToSeconds(toFrame(options.frameCount), options.frameRate).toFixed(DURATION_DECIMALS),
    );
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Asserts a finished mastering holds the input frame count (when it
 * has video) and a PCM audio stream, throwing CR-E3101 on any
 * mismatch. Exported as the test seam for the post-encode guard
 * `execute` runs before the output is renamed into place: a normal
 * encode cannot disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutroomError} CR-E3101 when frames or audio disagree.
 */
export function assertLoudnessOutput(options: AssertLoudnessOutputOptions): void {
  if (options.outputProbe.video !== null) {
    const actualFrames = Number(options.outputProbe.durationFrames);
    if (actualFrames !== options.expectedFrameCount) {
      throw loudnessFailure(
        'CR-E3101',
        `Loudness frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
        'Re-run the loudness master so it is encoded again with the exact input frame count.',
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
    throw loudnessFailure(
      'CR-E3101',
      `Loudness output for ${options.outputPath} has no PCM audio stream (got ${audioCodec ?? 'none'}).`,
      'Re-run the loudness master so the mastered audio is written as PCM again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: audioCodec,
      },
    );
  }
}

/**
 * Trims a mastered file by one measured true-peak overshoot and
 * returns the trimmed path: loudnorm's true-peak control is
 * predictive, and the 192 kHz to 48 kHz resample can rebuild a peak
 * a few hundredths of a decibel over the ceiling (reel 15 lands at
 * -1.45 dBTP against a -1.5 target), so the finished file is pulled
 * down by exactly the overshoot and re-measured by the caller. The
 * picture is stream-copied; only the audio gain changes. Exported as
 * the test seam for the trim loop `execute` runs (the
 * {@link assertLoudnessOutput} precedent): through `execute` the trim
 * only engages on a measured overshoot, so tests drive this seam
 * directly on an over-ceiling file and on invalid gains.
 *
 * @param inputPath - Mastered temp file to trim.
 * @param outputPath - Trimmed temp file path.
 * @param trimDb - Gain change in decibels (negative).
 * @param hasVideo - True when the file carries a picture to copy.
 * @param signal - Cancellation signal forwarded to the runner.
 * @throws {CutroomError} CR-E3003 when the trim is not a finite
 *   negative gain in the sane -96 to 0 dB band.
 */
export async function applyTruePeakTrim(
  inputPath: string,
  outputPath: string,
  trimDb: number,
  hasVideo: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (!Number.isFinite(trimDb) || trimDb >= 0 || trimDb < -96) {
    throw loudnessFailure(
      'CR-E3003',
      `True-peak trim must be a finite gain below 0 dB; got ${String(trimDb)}.`,
      'Re-measure the mastered file so the trim lands in range.',
      { trimDb, reason: 'true-peak-trim-invalid' },
    );
  }
  // The volume text is built locally from the validated number
  // because `@cutroom/media` has no volume builder yet (the `sfx`
  // and `mix` nodes note the same gap).
  const trimText = String(Number(trimDb.toFixed(DURATION_DECIMALS)));
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath];
  if (hasVideo) {
    args.push('-map', '0:v:0', '-c:v', 'copy');
  }
  args.push(
    '-map',
    '0:a:0',
    '-af',
    `volume=${trimText}dB`,
    '-c:a',
    'pcm_f32le',
    '-map_metadata',
    '-1',
    outputPath,
  );
  await run('ffmpeg', args, { memoryMb: LOUDNESS_MEMORY_MB, signal });
}

/**
 * Writes the loudness report JSON beside the mastered video. The
 * file is written to a temp sibling and renamed, so a failure never
 * leaves a half-written report under its final name (constitution
 * C4).
 *
 * @param reportPath - Final report path under the node tmpDir.
 * @param report - Measured report values.
 * @throws {CutroomError} CR-E4303 when the report cannot be written.
 */
async function writeLoudnessReport(reportPath: string, report: LoudnessReport): Promise<void> {
  const tempPath = tempSiblingPath(reportPath);
  try {
    await writeFile(tempPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await rename(tempPath, reportPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not write the loudness report file: ${reportPath}.`,
        hint: 'Check that the output directory exists, is writable and has enough free space.',
        location: { file: reportPath },
        data: { outputPath: reportPath },
      }),
      { cause: error },
    );
  }
}

/**
 * Measures one finished file with the report pass (no second
 * limiting), so reports and trims state what the listener gets.
 *
 * @param inputPath - Finished media file to measure.
 * @param params - Parsed loudness params carrying the target.
 * @param signal - Cancellation signal forwarded to the runner.
 * @returns The parsed loudnorm measurement.
 */
async function measureFinishedLoudness(
  inputPath: string,
  params: LoudnessParams,
  signal: AbortSignal,
): Promise<{ measurement: LoudnormMeasurement }> {
  const lines: string[] = [];
  await run('ffmpeg', buildLoudnessMeasureArgs({ inputPath, params, withLimiter: false }), {
    memoryMb: LOUDNESS_MEMORY_MB,
    signal,
    onStderrLine: (line) => {
      lines.push(line);
    },
  });
  return { measurement: parseLoudnormMeasurement(lines) };
}

/**
 * Creates the `loudness` node kind.
 *
 * @returns The `loudness` node kind.
 */
export function createLoudnessNode(): NodeKind<LoudnessParams, { report: 'json'; video: 'video' }> {
  return {
    kind: 'loudness',
    version: LOUDNESS_NODE_VERSION,
    params: LoudnessParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video', report: 'json' },
    // Heavy (constitution C9): three loudnorm decode passes run over
    // the copied stream, so the executor must take the heavy lock,
    // like `audio-chain` (task P3.08 review finding 5).
    resources: { heavy: true, memoryMb: LOUDNESS_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<LoudnessParams>): Promise<Record<'report' | 'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw loudnessFailure(
          'CR-E2001',
          'The loudness node has no video input.',
          'Connect a video asset to the video input of the loudness node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.audio === null) {
        throw loudnessFailure(
          'CR-E3002',
          `Media file has no audio stream to master: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw loudnessFailure(
          'CR-E3002',
          `Media file has no measurable timeline to master audio on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but the `-t` bound reads
      // in timeline frames: a video probed at another rate would cut
      // the mastered audio at the wrong time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * ctx.rate.den !== ctx.rate.num * probe.frameRate.den
      ) {
        throw loudnessFailure(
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

      const outputPath = join(ctx.tmpDir, 'loudness.mov');
      const reportPath = join(ctx.tmpDir, 'loudness.json');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Pass one measures (behind the limiter) to the null muxer;
        // the report is collected from the stderr callback because
        // the runner returns only a tail of the log.
        const measureLines: string[] = [];
        await run(
          'ffmpeg',
          buildLoudnessMeasureArgs({ inputPath: video.path, params: ctx.params }),
          {
            memoryMb: LOUDNESS_MEMORY_MB,
            signal: ctx.signal,
            onStderrLine: (line) => {
              measureLines.push(line);
            },
          },
        );
        const measurement = parseLoudnormMeasurement(measureLines);
        await run(
          'ffmpeg',
          buildLoudnessArgs({
            inputPath: video.path,
            outputPath: tempPath,
            params: ctx.params,
            frameCount: Number(probe.durationFrames),
            frameRate: ctx.rate,
            hasVideo: probe.video !== null,
            measurement,
          }),
          { memoryMb: LOUDNESS_MEMORY_MB, signal: ctx.signal },
        );
        // Pass three measures the finished file (no second limiting),
        // so the report states what the listener gets. When the
        // measured true peak still sits over the ceiling (the
        // resample rebuilds a few hundredths of a decibel), trim by
        // the overshoot and measure again; two rounds always land,
        // because a pure gain trim moves the peak by exactly itself.
        let finished = (await measureFinishedLoudness(tempPath, ctx.params, ctx.signal))
          .measurement;
        for (
          let trimAttempt = 0;
          trimAttempt < 2 && finished.measuredTruePeakDb > ctx.params.master.truePeakDb;
          trimAttempt += 1
        ) {
          const trimmedPath = tempSiblingPath(tempPath);
          await applyTruePeakTrim(
            tempPath,
            trimmedPath,
            ctx.params.master.truePeakDb - finished.measuredTruePeakDb,
            probe.video !== null,
            ctx.signal,
          );
          await rename(trimmedPath, tempPath);
          finished = (await measureFinishedLoudness(tempPath, ctx.params, ctx.signal)).measurement;
        }
        await writeLoudnessReport(reportPath, {
          integratedLufs: finished.measuredIntegratedLufs,
          truePeakDb: finished.measuredTruePeakDb,
          loudnessRange: finished.measuredLoudnessRange,
          targetIntegratedLufs: ctx.params.master.lufs,
          targetTruePeakDb: ctx.params.master.truePeakDb,
          linear: ctx.params.linear,
        });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertLoudnessOutput({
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
        await rm(reportPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the loudness output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      let reportSha256: string;
      let reportBytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
        ({ sha256: reportSha256, bytes: reportBytes } = await hashFileSha256(reportPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished loudness output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Mastered ${video.path} to ${String(ctx.params.master.lufs)} LUFS (see loudness report).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'loudness',
            kind: 'loudness',
            kindVersion: LOUDNESS_NODE_VERSION,
            inputs: [video.key],
          },
        },
        report: {
          key: reportSha256,
          type: 'json',
          path: reportPath,
          sha256: reportSha256,
          bytes: reportBytes,
          producedBy: {
            node: 'loudness',
            kind: 'loudness',
            kindVersion: LOUDNESS_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `loudness` node kind: the shared instance planners and
 * executors register.
 */
export const loudnessNode: NodeKind<LoudnessParams, { report: 'json'; video: 'video' }> =
  createLoudnessNode();
