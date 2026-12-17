import { frameToSeconds, toFrame } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';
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
} from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

import type {
  AudioChainParams,
  AudioChainShotParams,
  BuildAudioChainArgsOptions,
  BuildAudioChainMeasureArgsOptions,
} from './audio-chain-types.js';
import { audioChainFailure } from './audio-chain-types.js';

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
 * @throws {CutwrightError} CR-E3101 for a zero frame count; CR-E3003 for
 *   a gap, an overlap, a reversed span or over-long fades.
 */
export function resolveShots(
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
export function shotBranchChain(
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
export function audioGraph(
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
        // Lookahead latency compensation (finding 7): the picture is
        // stream-copied, so an uncompensated limiter delay would
        // shift the mastered audio samples against it. Both passes
        // share this graph, so both carry `latency=1`.
        latency: true,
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
export function loudnormTarget(params: AudioChainParams): {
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
 * @throws {CutwrightError} CR-E3101 for a zero frame count; CR-E3003 for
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
 * @throws {CutwrightError} CR-E3101 for a zero frame count; CR-E3003 for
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
 * @throws {CutwrightError} CR-E3101 when frames or audio disagree.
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
