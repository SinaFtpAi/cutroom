import { readFile } from 'node:fs/promises';
import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import {
  concat as concatFilter,
  format as pixelFormat,
  fps,
  isFourKInput,
  setptsForRate,
  split as splitFilter,
  unsharp,
} from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

import { anchorShareForShot, punchCropRectangle, shotChain } from './punch-geometry.js';
import type { BuildPunchArgsOptions, PunchHeadTrack } from './punch-types.js';
import { PUNCH_VIDEO_CRF, PunchHeadTrackSchema, punchFailure } from './punch-types.js';

/**
 * Builds ffmpeg arguments for one punch encode, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * One decode feeds every shot branch through `split` (a single shot
 * needs no split), each branch trims, crops from the full-resolution
 * source, scales with lanczos, sharpens and stamps `format` then
 * `fps`, and `concat` joins the branches in shot order. The encode
 * passes both `-frames:v N` and the matching `-t`, copies the source
 * audio untouched (the shots tile the input, so no frame is dropped
 * or reordered), and strips all source metadata. 4K inputs run with
 * `-threads 2` on decode and encode (C9).
 *
 * @param options - Input, output, params and probed sizes.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 for invalid sizes, shots that do not
 *   tile the input, a zoom below 1, a head anchor without its track
 *   entry, an invalid preset unsharp or pixel format; CR-E3101 for a
 *   zero frame count.
 */
export function buildPunchArgs(options: BuildPunchArgsOptions): string[] {
  const { params } = options;
  const rate = params.rate ?? options.frameRate;

  // Geometry and format texts are built (and thereby validated) before
  // the graph: a bad size, zoom or unsharp fails here, not in ffmpeg.
  if (!Number.isInteger(params.outputWidth) || params.outputWidth < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch output width must be a positive whole number of pixels; got ${String(params.outputWidth)}.`,
      'Pass an output width from the preset format, such as 1080.',
      { field: 'outputWidth', value: params.outputWidth },
    );
  }
  if (!Number.isInteger(params.outputHeight) || params.outputHeight < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch output height must be a positive whole number of pixels; got ${String(params.outputHeight)}.`,
      'Pass an output height from the preset format, such as 1920.',
      { field: 'outputHeight', value: params.outputHeight },
    );
  }
  // Preset fields the caller left unset stay absent, so the media
  // builder supplies its own defaults (matrices 5, chroma amount 0)
  // instead of receiving explicit undefined values.
  const presetUnsharp = params.unsharp;
  const unsharpText = unsharp({
    ...(presetUnsharp.lumaMatrixX === undefined ? {} : { lumaMatrixX: presetUnsharp.lumaMatrixX }),
    ...(presetUnsharp.lumaMatrixY === undefined ? {} : { lumaMatrixY: presetUnsharp.lumaMatrixY }),
    ...(presetUnsharp.lumaAmount === undefined ? {} : { lumaAmount: presetUnsharp.lumaAmount }),
    ...(presetUnsharp.chromaMatrixX === undefined
      ? {}
      : { chromaMatrixX: presetUnsharp.chromaMatrixX }),
    ...(presetUnsharp.chromaMatrixY === undefined
      ? {}
      : { chromaMatrixY: presetUnsharp.chromaMatrixY }),
    ...(presetUnsharp.chromaAmount === undefined
      ? {}
      : { chromaAmount: presetUnsharp.chromaAmount }),
  });
  const formatText = pixelFormat(params.pixelFormat);
  if (options.frameCount < 1) {
    throw punchFailure(
      'CR-E3101',
      `Punch encode needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the source again so the punch frame count is the source frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }

  // Shots must tile the input exactly: a gap would drop frames and an
  // overlap would repeat them, and neither may pass silently. Direct
  // callers pass `shots`; compiled runs pass the timeline-derived
  // shots `execute` computed into this same shape.
  const shots = params.shots ?? [];
  if (shots.length < 1) {
    throw punchFailure(
      'CR-E3003',
      'Punch needs at least one shot.',
      'Declare one shot spanning the whole input, such as startFrame 0 to the last frame.',
      { field: 'shots', value: shots.length },
    );
  }
  const totalFrames = Number(options.frameCount);
  const chains: string[] = [];
  let expectedStartFrame = 0;
  for (const shot of shots) {
    if (
      !Number.isInteger(shot.startFrame) ||
      shot.startFrame < 0 ||
      !Number.isInteger(shot.endFrame) ||
      shot.endFrame <= shot.startFrame
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot frames ${String(shot.startFrame)} to ${String(shot.endFrame)} are invalid.`,
        'Pass a shot start frame at or above 0 and an end frame after it.',
        { startFrame: shot.startFrame, endFrame: shot.endFrame },
      );
    }
    if (shot.startFrame !== expectedStartFrame) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot at frame ${String(shot.startFrame)} does not continue the previous shot ending at frame ${String(expectedStartFrame)}; the shots must tile the input without gaps or overlaps.`,
        'Make each shot start where the previous shot ended, from frame 0 to the last frame.',
        {
          startFrame: shot.startFrame,
          expectedStartFrame,
          endFrame: shot.endFrame,
          frameCount: totalFrames,
        },
      );
    }
    const share = anchorShareForShot(shot.anchor, shot.startFrame, options.headTrack);
    const rectangle = punchCropRectangle({
      sourceWidth: options.sourceWidth,
      sourceHeight: options.sourceHeight,
      zoom: shot.zoom,
      anchorXShare: share.xShare,
      anchorYShare: share.yShare,
      outputWidth: params.outputWidth,
      outputHeight: params.outputHeight,
      ...(options.sourceSar === undefined ? {} : { sourceSar: options.sourceSar }),
    });
    chains.push(
      shotChain({
        shot,
        rectangle,
        rate,
        outputWidth: params.outputWidth,
        outputHeight: params.outputHeight,
        unsharpText,
        formatText,
      }),
    );
    expectedStartFrame = shot.endFrame;
  }
  if (expectedStartFrame !== totalFrames) {
    throw punchFailure(
      'CR-E3003',
      `Punch shots end at frame ${String(expectedStartFrame)}, not at the input's last frame ${String(totalFrames)}; the shots must tile the whole input.`,
      'End the last shot at the source frame count.',
      { endFrame: expectedStartFrame, frameCount: totalFrames },
    );
  }

  // The graph: one decode, one trimmed branch per shot (each stamped
  // with monotonic joined PTS before its CFR stamp, see shotChain),
  // then concat in shot order and the joined monotonic stamp plus
  // final CFR enforcement below (finding 5).
  // Labels are numbered by shot so the graph stays readable in
  // failure output. Every branch carries setsar=1 (see shotChain),
  // so concat never sees the mixed SARs different zooms would stamp.
  const graphParts: string[] = [];
  if (chains.length === 1) {
    const onlyChain = chains[0] ?? '';
    graphParts.push(`[0:v]${onlyChain}[p0]`);
  } else {
    const splitLabels = chains.map((unused, shotIndex) => `[s${String(shotIndex)}]`).join('');
    graphParts.push(`[0:v]${splitFilter(chains.length)}${splitLabels}`);
    chains.forEach((chain, shotIndex) => {
      graphParts.push(`[s${String(shotIndex)}]${chain}[p${String(shotIndex)}]`);
    });
    const concatLabels = chains.map((unused, shotIndex) => `[p${String(shotIndex)}]`).join('');
    graphParts.push(
      `${concatLabels}${concatFilter({ segments: chains.length, videoStreams: 1, audioStreams: 0 })}[joined]`,
    );
  }
  // Joined stamp (finding 5): monotonic PTS from the joined frame
  // index `N`, then the single CFR `fps` enforcement on the joined
  // stream, so no segment rounding can drop or duplicate a frame.
  graphParts.push(
    `[${chains.length === 1 ? 'p0' : 'joined'}]${setptsForRate(rate)},${fps(rate)}[vout]`,
  );
  const graph = graphParts.join(';');

  const durationSeconds = frameToSeconds(options.frameCount, rate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-filter_complex', graph, '-map', '[vout]');
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    params.pixelFormat,
    '-crf',
    String(PUNCH_VIDEO_CRF),
    '-preset',
    'veryfast',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
  );
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
  );
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertPunchOutput}.
 */
export interface AssertPunchOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was punched, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the source count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have. */
  expectedWidth: number;
  /** Exact displayed height the output must have. */
  expectedHeight: number;
  /** Probe result of the finished punch file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished punch holds the source frame count and the output
 * size and is H.264, throwing CR-E3101 on any mismatch. Exported as
 * the test seam for the post-encode guard `execute` runs before the
 * output is renamed into place: a normal encode cannot disagree, so
 * tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames, codec or size disagree.
 */
export function assertPunchOutput(options: AssertPunchOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw punchFailure(
      'CR-E3101',
      `Punch frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the punch so it is encoded again with the exact source frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  if (
    options.outputProbe.video?.codecName !== 'h264' ||
    options.outputProbe.width !== options.expectedWidth ||
    options.outputProbe.height !== options.expectedHeight
  ) {
    throw punchFailure(
      'CR-E3101',
      `Punch size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the punch so it is encoded again at the output size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
}

/**
 * Reads and parses the head track JSON input at its boundary.
 *
 * @param path - Head track file path from the wired asset.
 * @returns The parsed head track document.
 * @throws {CutwrightError} CR-E4303 when the file cannot be read;
 *   CR-E3003 when its JSON or shape is not a version 1 head track.
 */
export async function readHeadTrack(path: string): Promise<PunchHeadTrack> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the head track file: ${path}.`,
        hint: 'Check that the head track asset exists and is readable, then run again.',
        location: { file: path },
        data: { path, reason: 'head-track-unreadable' },
      }),
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E3003', {
        message: `Head track file is not valid JSON: ${path}.`,
        hint: 'Fix the head track JSON to version 1 with per-frame x_share and y_share entries.',
        location: { file: path },
        data: { path, reason: 'head-track-invalid' },
      }),
      { cause: error },
    );
  }
  const result = PunchHeadTrackSchema.safeParse(parsedJson);
  if (!result.success) {
    throw punchFailure(
      'CR-E3003',
      `Head track file does not match the version 1 head track shape: ${path}.`,
      'Fix the head track JSON to version 1 with per-frame x_share and y_share entries.',
      { path, reason: 'head-track-invalid' },
    );
  }
  return result.data;
}
