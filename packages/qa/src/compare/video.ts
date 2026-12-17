/**
 * Video format probing and frame-by-frame comparison at zero offset.
 */
import { existsSync } from 'node:fs';

import {
  COMPARE_MEMORY_MB,
  LOCAL_PROTOCOLS,
  PixelFormatsPayloadSchema,
  ProbePayloadSchema,
  compareFailure,
  defaultCompareRunner,
  extractDisplayMatrix,
  extractRotation,
  formatFraction,
  fractionToSeconds,
  parseFractionText,
  parseStreamEnd,
  ptsFromTicks,
  runCompareCommand,
  subtractFractions,
} from './shared.js';
import type {
  CompareCrop,
  CompareCommandOptions,
  CompareCommandRunner,
  CompareRunOptions,
  ComparedFramePair,
  ComparedFrameRecord,
  CompareVideoFramesOptions,
  ExactFraction,
  VideoCompareResult,
  VideoComparisonProbe,
  VideoFormat,
} from './shared.js';

/**
 * Probes one video's format metadata and stream end time, ignoring
 * attached cover art by selecting `V:0` (as the Python tool does).
 * Runs past 50 lines because command building, JSON validation and
 * field normalisation share one boundary flow, as in the Python tool.
 *
 * @param filePath - Local video file.
 * @param options - Runner, memory cap and signal.
 * @returns The format and stream end time.
 * @throws {CutroomError} CR-E3001 when the file is missing; CR-E3002
 *   when ffprobe fails or the document is not a usable video stream.
 */
export async function probeVideoComparison(
  filePath: string,
  options: CompareRunOptions = {},
): Promise<VideoComparisonProbe> {
  if (!existsSync(filePath)) {
    throw compareFailure(
      'CR-E3001',
      `Video file not found: ${filePath}.`,
      'Check the path and that the media file exists, then try again.',
      { path: filePath },
    );
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const args = [
    '-v',
    'error',
    '-protocol_whitelist',
    LOCAL_PROTOCOLS,
    '-select_streams',
    'V:0',
    '-show_entries',
    'format=duration,start_time:stream=width,height,pix_fmt,sample_aspect_ratio,color_range,color_space,color_transfer,color_primaries,field_order,start_time,duration,nb_frames,tags:stream_side_data=displaymatrix,rotation',
    '-of',
    'json',
    filePath,
  ];
  const output = await runCompareCommand(runner, 'ffprobe', args, {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    inputPath: filePath,
  });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(output.stdout) as unknown;
  } catch (error) {
    throw compareFailure(
      'CR-E3002',
      `ffprobe did not return JSON for ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
      error,
    );
  }
  const parsed = ProbePayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw compareFailure(
      'CR-E3002',
      `Unexpected ffprobe JSON for ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
    );
  }
  const stream = parsed.data.streams[0];
  if (stream === undefined) {
    throw compareFailure(
      'CR-E3002',
      `No video stream in ${filePath}.`,
      'Choose a file with a video stream, then try again.',
      { path: filePath },
    );
  }
  const width = stream.width === undefined ? NaN : Number(stream.width);
  const height = stream.height === undefined ? NaN : Number(stream.height);
  if (
    stream.pix_fmt === undefined ||
    stream.pix_fmt === '' ||
    !Number.isInteger(width) ||
    width < 1 ||
    !Number.isInteger(height) ||
    height < 1
  ) {
    throw compareFailure(
      'CR-E3002',
      `Unknown native video format in ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
    );
  }
  let sampleAspectRatio = stream.sample_aspect_ratio ?? '1:1';
  if (sampleAspectRatio === '' || sampleAspectRatio === '0:1') {
    sampleAspectRatio = '1:1';
  }
  const format: VideoFormat = {
    width,
    height,
    pixelFormat: stream.pix_fmt,
    sampleAspectRatio,
    colorRange: stream.color_range ?? 'unknown',
    colorSpace: stream.color_space ?? 'unknown',
    colorTransfer: stream.color_transfer ?? 'unknown',
    colorPrimaries: stream.color_primaries ?? 'unknown',
    fieldOrder: stream.field_order ?? 'unknown',
    rotation: extractRotation(stream),
    displayMatrix: extractDisplayMatrix(stream),
  };
  return { format, streamEnd: parseStreamEnd(stream, parsed.data.format) };
}

/**
 * Lists every format field that differs between two probed videos in the
 * Python tool's field order.
 *
 * @param baseline - Baseline format.
 * @param candidate - Candidate format.
 * @returns One description per differing field.
 */
function formatDifferences(baseline: VideoFormat, candidate: VideoFormat): string[] {
  const fields: (keyof VideoFormat)[] = [
    'width',
    'height',
    'pixelFormat',
    'sampleAspectRatio',
    'colorRange',
    'colorSpace',
    'colorTransfer',
    'colorPrimaries',
    'fieldOrder',
    'rotation',
    'displayMatrix',
  ];
  const differences: string[] = [];
  for (const field of fields) {
    if (baseline[field] !== candidate[field]) {
      differences.push(
        `${field}: baseline=${JSON.stringify(baseline[field])} vs candidate=${JSON.stringify(candidate[field])}`,
      );
    }
  }
  return differences;
}

/**
 * Reads the chroma sample spacing of one pixel format from ffprobe's
 * pixel-format descriptors, so a crop never crosses a chroma block.
 *
 * @param pixelFormat - Native pixel format, such as `yuv420p`.
 * @param runner - Command runner.
 * @param options - Memory cap and signal.
 * @returns Horizontal and vertical chroma block sizes in pixels.
 */
async function chromaGrid(
  pixelFormat: string,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<{ horizontal: number; vertical: number }> {
  const args = [
    '-v',
    'error',
    '-show_pixel_formats',
    '-show_entries',
    'pixel_format=name,log2_chroma_w,log2_chroma_h',
    '-of',
    'json',
  ];
  const output = await runCompareCommand(runner, 'ffprobe', args, options);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(output.stdout) as unknown;
  } catch (error) {
    throw compareFailure(
      'CR-E3002',
      `ffprobe did not return pixel format information for ${options.inputPath}.`,
      'Check that ffprobe is installed and working, then try again.',
      { path: options.inputPath, pixelFormat },
      error,
    );
  }
  const parsed = PixelFormatsPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw compareFailure(
      'CR-E3002',
      `Unexpected pixel format information from ffprobe for ${options.inputPath}.`,
      'Check that ffprobe is installed and working, then try again.',
      { path: options.inputPath, pixelFormat },
    );
  }
  const layout = parsed.data.pixel_formats.find((entry) => entry.name === pixelFormat);
  if (layout === undefined) {
    throw compareFailure(
      'CR-E3002',
      `No crop alignment information for pixel format ${pixelFormat}.`,
      'Compare files in a standard pixel format such as yuv420p or yuv444p.',
      { path: options.inputPath, pixelFormat },
    );
  }
  return {
    horizontal: 1 << Number(layout.log2_chroma_w ?? 0),
    vertical: 1 << Number(layout.log2_chroma_h ?? 0),
  };
}

/**
 * Builds the decode trim and optional crop filter, enforcing crop bounds
 * and chroma-block alignment exactly as `compare_frames.py` does.
 *
 * @param startFrame - Zero-based first decoded frame.
 * @param crop - Optional crop rectangle.
 * @param video - Format metadata of the source.
 * @param runner - Command runner for the pixel-format probe.
 * @param options - Memory cap, signal and input path for errors.
 * @returns Comma-joined FFmpeg video filter chain.
 */
async function frameFilter(
  startFrame: number,
  crop: CompareCrop | undefined,
  video: VideoFormat,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<string> {
  const filters = [`trim=start_frame=${String(startFrame)}`];
  if (crop !== undefined) {
    if (
      crop.x < 0 ||
      crop.y < 0 ||
      crop.width < 1 ||
      crop.height < 1 ||
      crop.x + crop.width > video.width ||
      crop.y + crop.height > video.height
    ) {
      throw compareFailure(
        'CR-E3002',
        `Crop must fit inside ${String(video.width)}x${String(video.height)} for ${options.inputPath}.`,
        'Pass a crop rectangle with non-negative origin and a positive size inside the picture.',
        { path: options.inputPath, crop, videoWidth: video.width, videoHeight: video.height },
      );
    }
    const grid = await chromaGrid(video.pixelFormat, runner, options);
    if (
      crop.x % grid.horizontal !== 0 ||
      crop.width % grid.horizontal !== 0 ||
      crop.y % grid.vertical !== 0 ||
      crop.height % grid.vertical !== 0
    ) {
      throw compareFailure(
        'CR-E3002',
        `${video.pixelFormat} crop must align to ${String(grid.horizontal)}x${String(grid.vertical)} pixel blocks for ${options.inputPath}.`,
        `Round the crop origin and size to multiples of ${String(grid.horizontal)} by ${String(grid.vertical)}.`,
        {
          path: options.inputPath,
          crop,
          pixelFormat: video.pixelFormat,
          horizontalBlock: grid.horizontal,
          verticalBlock: grid.vertical,
        },
      );
    }
    filters.push(
      `crop=${String(crop.width)}:${String(crop.height)}:${String(crop.x)}:${String(crop.y)}:exact=1`,
    );
  }
  return filters.join(',');
}

/**
 * Hashes a requested frame slice from one local video with FFmpeg's
 * framehash muxer, preserving input timestamps and native pixels, and
 * reports whether the slice reached the stream end.
 *
 * @param filePath - Video file to decode.
 * @param filters - Video filter chain (trim and optional crop).
 * @param count - Number of frames requested.
 * @param runner - Command runner.
 * @param options - Memory cap and signal.
 * @returns Frame records and whether the file ended at or before `count`.
 */
async function readFrameHashes(
  filePath: string,
  filters: string,
  count: number,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<{ frames: ComparedFrameRecord[]; reachedEnd: boolean }> {
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-xerror',
    '-protocol_whitelist',
    LOCAL_PROTOCOLS,
    '-copyts',
    '-threads',
    '2',
    '-noautorotate',
    '-reinit_filter',
    '0',
    '-i',
    filePath,
    '-map',
    '0:V:0',
    '-vf',
    filters,
    '-frames:v',
    String(count + 1),
    '-fps_mode',
    'passthrough',
    '-enc_time_base',
    'demux',
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    '+',
    '-threads:v',
    '1',
    '-f',
    'framehash',
    '-hash',
    'sha256',
    '-',
  ];
  const output = await runCompareCommand(runner, 'ffmpeg', args, options);
  let timeBase: ExactFraction | null = null;
  const frames: ComparedFrameRecord[] = [];
  for (const line of output.stdout.split(/\r?\n/)) {
    if (line.startsWith('#tb 0:')) {
      timeBase = parseFractionText(line.slice('#tb 0:'.length));
      continue;
    }
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const fields = line.split(',').map((field) => field.trim());
    const ptsText = fields[2];
    const digest = fields[5];
    if (
      timeBase === null ||
      fields.length < 6 ||
      ptsText === undefined ||
      digest === undefined ||
      !/^-?\d+$/.test(ptsText) ||
      digest === ''
    ) {
      throw compareFailure(
        'CR-E3002',
        `Incomplete FFmpeg frame hash record for ${filePath}.`,
        'Check that the file is a complete video file and ffmpeg can decode it, then try again.',
        { path: filePath, frame: frames.length },
      );
    }
    const pts = ptsFromTicks(BigInt(ptsText), timeBase);
    frames.push({
      index: frames.length,
      pts: formatFraction(pts),
      ptsSeconds: fractionToSeconds(pts),
      digest,
    });
  }
  if (frames.length < count) {
    throw compareFailure(
      'CR-E3002',
      `${filePath}: requested ${String(count)} frames, decoded ${String(frames.length)} in the range.`,
      'Lower the frame count or start frame so the range fits inside the video.',
      { path: filePath, requestedFrames: count, decodedFrames: frames.length },
    );
  }
  // One extra frame was requested: receiving only `count` means the
  // slice reached the stream end, matching the Python tool's report.
  const reachedEnd = frames.length === count;
  return { frames: frames.slice(0, count), reachedEnd };
}

/**
 * Compares the first video stream of two local files over a decoded frame
 * range at zero offset: formats must match, then every requested frame is
 * compared on native pixel digest and exact PTS. Mismatches are returned
 * as data (`ok: false`) rather than thrown; invalid inputs or process
 * failures throw registered findings. Runs past 50 lines because the
 * probe, decode, hold report and per-frame comparison form one ordered
 * comparison transaction over the same options.
 *
 * @param options - Paths, frame range, optional crop, runner and cap.
 * @returns Per-frame comparison rows and the overall verdict.
 * @throws {CutroomError} CR-E3001 for a missing file; CR-E3002 for an
 *   invalid range, differing format, bad crop, short decode or failed
 *   comparison command.
 */
export async function compareVideoFrames(
  options: CompareVideoFramesOptions,
): Promise<VideoCompareResult> {
  const startFrame = options.startFrame ?? 0;
  if (!Number.isInteger(startFrame) || startFrame < 0) {
    throw compareFailure(
      'CR-E3002',
      `Invalid start frame ${String(startFrame)}: it must be a whole frame at or after 0.`,
      'Pass a non-negative whole startFrame.',
      { startFrame },
    );
  }
  if (!Number.isInteger(options.frames) || options.frames < 1) {
    throw compareFailure(
      'CR-E3002',
      `Invalid frame count ${String(options.frames)}: it must be a positive whole number.`,
      'Pass a whole frame count of at least 1.',
      { frames: options.frames },
    );
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const runOptions = {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const baselineProbe = await probeVideoComparison(options.baselinePath, {
    ...runOptions,
    runner,
  });
  const candidateProbe = await probeVideoComparison(options.candidatePath, {
    ...runOptions,
    runner,
  });
  const differences = formatDifferences(baselineProbe.format, candidateProbe.format);
  if (differences.length > 0) {
    throw compareFailure(
      'CR-E3002',
      `Video formats differ: ${differences.join('; ')}.`,
      'Compare videos encoded with the same size, pixel format, colour tags and rotation.',
      {
        baselinePath: options.baselinePath,
        candidatePath: options.candidatePath,
        differences,
      },
    );
  }
  const filters = await frameFilter(startFrame, options.crop, baselineProbe.format, runner, {
    ...runOptions,
    inputPath: options.baselinePath,
  });
  const baseline = await readFrameHashes(options.baselinePath, filters, options.frames, runner, {
    ...runOptions,
    inputPath: options.baselinePath,
  });
  const candidate = await readFrameHashes(options.candidatePath, filters, options.frames, runner, {
    ...runOptions,
    inputPath: options.candidatePath,
  });

  /**
   * Formats the final-frame hold report for one side, matching the
   * Python tool's human summary.
   *
   * @param streamEnd - Stream end timestamp, or null when unknown.
   * @param frames - Decoded frames on that side.
   * @param reachedEnd - Whether the slice ran to the stream end.
   * @returns Readable hold report.
   */
  const formatHold = (
    streamEnd: ExactFraction | null,
    frames: readonly ComparedFrameRecord[],
    reachedEnd: boolean,
  ): string => {
    if (!reachedEnd) {
      return 'n/a (partial slice)';
    }
    const lastFrame = frames[frames.length - 1];
    if (streamEnd === null || lastFrame === undefined) {
      return 'unknown';
    }
    const lastPts = parseFractionText(lastFrame.pts);
    if (lastPts === null) {
      return 'unknown';
    }
    const hold = subtractFractions(streamEnd, lastPts);
    if (hold.num < 0n) {
      return 'unknown';
    }
    return `${formatFraction(hold)}s (${fractionToSeconds(hold).toFixed(6)}s)`;
  };

  const comparedFrames: ComparedFramePair[] = [];
  let mismatches = 0;
  for (let offset = 0; offset < options.frames; offset += 1) {
    const expected = baseline.frames[offset];
    const actual = candidate.frames[offset];
    if (expected === undefined || actual === undefined) {
      continue;
    }
    const pixelsMatch = expected.digest === actual.digest;
    const ptsMatch = expected.pts === actual.pts;
    if (!pixelsMatch || !ptsMatch) {
      mismatches += 1;
    }
    comparedFrames.push({
      index: startFrame + offset,
      baselinePts: expected.pts,
      candidatePts: actual.pts,
      baselinePtsSeconds: expected.ptsSeconds,
      candidatePtsSeconds: actual.ptsSeconds,
      pixelsMatch,
      ptsMatch,
      baselineDigest: expected.digest,
      candidateDigest: actual.digest,
    });
  }

  return {
    ok: mismatches === 0,
    startFrame,
    frameCount: options.frames,
    baselineFormat: baselineProbe.format,
    candidateFormat: candidateProbe.format,
    frames: comparedFrames,
    mismatches,
    finalFrameHold: {
      baseline: formatHold(baselineProbe.streamEnd, baseline.frames, baseline.reachedEnd),
      candidate: formatHold(candidateProbe.streamEnd, candidate.frames, candidate.reachedEnd),
    },
  };
}
