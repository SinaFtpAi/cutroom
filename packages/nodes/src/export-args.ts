import { readFile } from 'node:fs/promises';
import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type { NodeContext } from '@cutwright/core';
import { isFourKInput } from '@cutwright/media';

import { DURATION_DECIMALS, displayedSize } from './internal/media-helpers.js';

import { buildExportFilterChain } from './export-presets.js';
import type {
  AssertExportOutputOptions,
  BuildExportArgsOptions,
  ExportCropPlan,
  ExportParams,
  ExportPreset,
  ExportReframeWindowsDocument,
} from './export-types.js';
import { ExportReframeWindowsDocumentSchema, exportFailure } from './export-types.js';

/**
 * Builds the ffmpeg arguments for one pass of an export encode, without
 * the `ffmpeg` executable. Pure: the same options always give the same
 * arguments. Pass 1 writes the pass log to a null sink with video only;
 * pass 2 encodes the final file with AAC 48 kHz stereo audio and the
 * MP4 faststart index, and both passes bound the exact frame count with
 * `-frames:v N` and `-t frames/fps` (the playbook 2026-11-06 rule: never
 * `-shortest`, which can drop the last frame).
 *
 * @param options - Paths, profile, pass, frame expectation and crop plan.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3101 when the frame count is below 1;
 *   CR-E1001 from the frame conversion for a malformed rate.
 */
export function buildExportArgs(options: BuildExportArgsOptions): string[] {
  const { preset, pass, frameCount, rate } = options;
  if (frameCount < 1) {
    throw exportFailure(
      'CR-E3101',
      `Export needs at least one frame, got ${String(frameCount)}.`,
      'Encode a picture with at least one frame, then run the export again.',
      { expectedFrameCount: Number(frameCount), pass },
    );
  }
  const durationSeconds = frameToSeconds(frameCount, rate);
  const codec = preset.codec;
  const threadsFor4k = isFourKInput(options.inputWidth ?? null, options.inputHeight ?? null);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  // Decode side of the 4K rule (C9): cap the decoder before the input.
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-map', '0:v:0');
  if (pass === 2) {
    args.push('-map', '0:a:0');
  }
  args.push(
    '-vf',
    buildExportFilterChain(preset, options.crop),
    '-c:v',
    codec.encoder,
    '-profile:v',
    codec.profile,
    '-preset',
    codec.preset,
    '-r',
    `${String(rate.num)}/${String(rate.den)}`,
    '-b:v',
    `${String(codec.bitrate_kbps)}k`,
    '-maxrate',
    `${String(codec.maxrate_kbps)}k`,
    '-bufsize',
    `${String(codec.bufsize_kbps)}k`,
    '-pass',
    String(pass),
    '-passlogfile',
    options.passLogPath,
    '-color_primaries',
    codec.color_primaries,
    '-color_trc',
    codec.color_trc,
    '-colorspace',
    codec.colorspace,
    '-color_range',
    codec.color_range,
  );
  if (pass === 1) {
    args.push('-an', '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_chapters', '-1');
  } else {
    args.push(
      '-c:a',
      codec.audio,
      '-aac_coder',
      codec.audio_coder,
      '-ar',
      String(codec.audio_sample_rate_hz),
      '-b:a',
      `${String(codec.audio_bitrate_kbps)}k`,
      '-ac',
      String(codec.audio_channels),
    );
    if (codec.faststart) {
      args.push('-movflags', '+faststart');
    }
    args.push(
      '-map_metadata',
      '-1',
      '-map_metadata:s:v',
      '-1',
      '-map_metadata:s:a',
      '-1',
      '-map_chapters',
      '-1',
    );
  }
  args.push('-frames:v', String(frameCount), '-t', durationSeconds.toFixed(DURATION_DECIMALS));
  // Encode side of the 4K rule (C9): cap the encoder threads too.
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  if (pass === 1) {
    args.push('-f', 'null', '-');
  } else {
    args.push(options.outputPath);
  }
  return args;
}

/**
 * Checks one message/condition pair for {@link assertExportOutput},
 * throwing CR-E3101 when the finished export disagrees with its profile.
 *
 * @param condition - True when the checked field matches.
 * @param message - One sentence naming the mismatch.
 * @param hint - One sentence saying how to fix it.
 * @param data - Machine-readable mismatch details.
 * @throws {CutwrightError} CR-E3101 when the condition is false.
 */
export function requireDeliveryMatch(
  condition: boolean,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): void {
  if (!condition) {
    throw exportFailure('CR-E3101', message, hint, data);
  }
}

/**
 * Asserts a finished export matches its delivery profile: exact frame
 * count, frame rate, H.264 codec, displayed size, pixel format, BT.709
 * TV colour tags, square pixels and AAC 48 kHz stereo audio, throwing
 * CR-E3101 on any mismatch. Exported as the test seam for the
 * post-encode guard `execute` runs before renaming a file into place.
 * Runs past 50 lines on purpose: it walks every probed field in one
 * readable report (the encode-final guard shape).
 *
 * @param options - Output, profile, expectations and the probed output.
 * @throws {CutwrightError} CR-E3101 when any delivery field disagrees.
 */
export function assertExportOutput(options: AssertExportOutputOptions): void {
  const { outputPath, sourcePath, preset, outputProbe } = options;
  const codec = preset.codec;
  const actualFrames = Number(outputProbe.durationFrames);
  requireDeliveryMatch(
    actualFrames === options.expectedFrameCount,
    `Export frame count mismatch for ${outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
    'Re-run the export so the final is encoded with the exact input frame count.',
    {
      outputPath,
      sourcePath,
      expectedFrameCount: options.expectedFrameCount,
      actualFrameCount: actualFrames,
    },
  );
  const displayed = displayedSize(outputProbe.width, outputProbe.height, outputProbe.rotation);
  requireDeliveryMatch(
    outputProbe.video?.codecName === codec.video &&
      displayed !== null &&
      displayed.width === preset.width &&
      displayed.height === preset.height &&
      outputProbe.video.pixelFormat === codec.pixel_format,
    `Export picture mismatch for ${outputPath}: expected ${codec.video} ${codec.pixel_format} at ${String(preset.width)}x${String(preset.height)}, got ${String(outputProbe.video?.codecName)} ${String(outputProbe.video?.pixelFormat)} at ${String(displayed?.width)}x${String(displayed?.height)}.`,
    'Re-run the export so the picture is encoded at the preset size and pixel format.',
    {
      outputPath,
      sourcePath,
      expectedWidth: preset.width,
      expectedHeight: preset.height,
      expectedCodec: codec.video,
      expectedPixelFormat: codec.pixel_format,
      actualWidth: displayed?.width ?? null,
      actualHeight: displayed?.height ?? null,
      actualCodec: outputProbe.video?.codecName ?? null,
      actualPixelFormat: outputProbe.video?.pixelFormat ?? null,
    },
  );
  const actualRate = outputProbe.frameRate;
  requireDeliveryMatch(
    actualRate !== null && actualRate.num * options.rate.den === options.rate.num * actualRate.den,
    `Export frame rate mismatch for ${outputPath}: expected ${String(options.rate.num)}/${String(options.rate.den)} fps, got ${actualRate === null ? 'none' : `${String(actualRate.num)}/${String(actualRate.den)}`} fps.`,
    'Re-run the export so the output is encoded at the preset frame rate.',
    { outputPath, sourcePath, expectedRate: options.rate, actualRate },
  );
  const color = outputProbe.color;
  requireDeliveryMatch(
    color?.primaries === codec.color_primaries &&
      color.transfer === codec.color_trc &&
      color.space === codec.colorspace &&
      color.range === codec.color_range,
    `Export colour tags mismatch for ${outputPath}: expected ${codec.color_primaries}/${codec.color_trc}/${codec.colorspace}/${codec.color_range}, got ${String(color?.primaries)}/${String(color?.transfer)}/${String(color?.space)}/${String(color?.range)}.`,
    'Re-run the export so the BT.709 TV colour tags are stamped on the frames.',
    { outputPath, sourcePath, actualColor: color },
  );
  const sar = outputProbe.video?.sampleAspectRatio;
  requireDeliveryMatch(
    sar === undefined || sar === null || sar.num === sar.den,
    `Export sample aspect ratio mismatch for ${outputPath}: expected square pixels, got ${sar === undefined || sar === null ? 'none' : `${String(sar.num)}:${String(sar.den)}`}.`,
    'Re-run the export so the picture is scaled with square pixels.',
    { outputPath, sourcePath, actualSampleAspectRatio: sar ?? null },
  );
  const audio = outputProbe.audio;
  requireDeliveryMatch(
    audio !== null &&
      audio.codecName === codec.audio &&
      audio.sampleRate === codec.audio_sample_rate_hz &&
      audio.channels === codec.audio_channels,
    `Export audio mismatch for ${outputPath}: expected ${codec.audio} ${String(codec.audio_sample_rate_hz)} Hz ${String(codec.audio_channels)} channel(s), got ${String(audio?.codecName)} ${String(audio?.sampleRate)} Hz ${String(audio?.channels)} channel(s).`,
    'Re-run the export so the mixed audio is encoded as AAC at the preset sample rate and channels.',
    {
      outputPath,
      sourcePath,
      expectedAudioCodec: codec.audio,
      expectedSampleRate: codec.audio_sample_rate_hz,
      expectedChannels: codec.audio_channels,
      actualAudioCodec: audio?.codecName ?? null,
      actualSampleRate: audio?.sampleRate ?? null,
      actualChannels: audio?.channels ?? null,
    },
  );
}

/**
 * Whether an export profile needs a reframe crop window: everything
 * other than 9:16 full-height vertical delivery.
 *
 * @param preset - Delivery profile to test.
 * @returns True when the profile aspect differs from 9:16.
 */
export function needsReframeCrop(preset: ExportPreset): boolean {
  return preset.width * 16 !== preset.height * 9;
}

/**
 * Resolves and validates the crop plan for one non-9:16 export from the
 * parsed reframe windows document.
 *
 * @param exportName - Export profile name.
 * @param preset - Delivery profile.
 * @param document - Parsed reframe windows document.
 * @param sourceWidth - Displayed source picture width in pixels.
 * @param sourceHeight - Displayed source picture height in pixels.
 * @param frameCount - Exact source frame count.
 * @param commandFilePath - Where the sendcmd command file will be written.
 * @returns The validated crop plan.
 * @throws {CutwrightError} CR-E3003 when the windows entry is missing or
 *   disagrees with the source/profile/bounds; CR-E3101 when the frame
 *   count disagrees.
 */
export function resolveCropPlan(
  exportName: string,
  preset: ExportPreset,
  document: ExportReframeWindowsDocument,
  sourceWidth: number,
  sourceHeight: number,
  frameCount: number,
  commandFilePath: string,
): ExportCropPlan {
  const windows = document.presets.find((entry) => entry.id === exportName);
  if (windows === undefined) {
    throw exportFailure(
      'CR-E3003',
      `Reframe windows have no entry for export profile "${exportName}".`,
      `Run the reframe node with preset "${exportName}" in its presets list, then run the export again.`,
      { exportName, available: document.presets.map((entry) => entry.id) },
    );
  }
  if (document.source.width !== sourceWidth || document.source.height !== sourceHeight) {
    throw exportFailure(
      'CR-E3003',
      `Reframe windows were planned for ${String(document.source.width)}x${String(document.source.height)}, but the input picture is ${String(sourceWidth)}x${String(sourceHeight)}.`,
      'Re-run reframe on the current input picture, then run the export again.',
      {
        exportName,
        windowsSource: document.source,
        inputSource: { width: sourceWidth, height: sourceHeight },
      },
    );
  }
  if (windows.width !== preset.width || windows.height !== preset.height) {
    throw exportFailure(
      'CR-E3003',
      `Reframe windows for "${exportName}" target ${String(windows.width)}x${String(windows.height)}, but the export profile is ${String(preset.width)}x${String(preset.height)}.`,
      `Configure reframe with the "${exportName}" profile size from presets/base/exports.yaml, then run the export again.`,
      {
        exportName,
        windowsSize: { width: windows.width, height: windows.height },
        profileSize: { width: preset.width, height: preset.height },
      },
    );
  }
  if (windows.frames.length !== frameCount) {
    throw exportFailure(
      'CR-E3101',
      `Reframe windows for "${exportName}" hold ${String(windows.frames.length)} frame(s), but the input has ${String(frameCount)} frames.`,
      'Re-run reframe so its windows cover every input frame, then run the export again.',
      { exportName, expectedFrameCount: frameCount, actualFrameCount: windows.frames.length },
    );
  }
  for (const [index, window] of windows.frames.entries()) {
    if (window.frame !== index) {
      throw exportFailure(
        'CR-E3003',
        `Reframe windows for "${exportName}" are out of frame order at position ${String(index)} (frame ${String(window.frame)}).`,
        'Re-run reframe so its windows hold one entry per frame from 0 in order, then run the export again.',
        { exportName, index, frame: window.frame },
      );
    }
    if (
      window.x < 0 ||
      window.y < 0 ||
      window.x + window.width > sourceWidth ||
      window.y + window.height > sourceHeight
    ) {
      throw exportFailure(
        'CR-E3003',
        `Reframe window at frame ${String(index)} for "${exportName}" lies outside the ${String(sourceWidth)}x${String(sourceHeight)} source.`,
        'Re-run reframe on the current input picture, then run the export again.',
        { exportName, frame: index, window, sourceWidth, sourceHeight },
      );
    }
  }
  return {
    cropWidth: windows.cropWidth,
    cropHeight: windows.cropHeight,
    frames: windows.frames,
    commandFilePath,
  };
}

/**
 * Resolves the deduplicated requested export names: the edit's export
 * list when it names any, else the preset's primary format.
 *
 * @param params - Parsed encode params.
 * @returns Requested export names in first-use order, at least one.
 */
export function requestedExportNames(params: ExportParams): string[] {
  const requested = params.exports.length > 0 ? params.exports : [params.format];
  return [...new Set(requested)];
}

/**
 * Reads and parses the optional reframe windows input at its boundary.
 *
 * @param ctx - Node context carrying the optional windows asset.
 * @returns The parsed reframe windows document.
 * @throws {CutwrightError} CR-E2001 when the input is missing;
 *   CR-E4303 when its file cannot be read; CR-E3003 when its JSON or
 *   document shape is invalid.
 */
export async function readReframeWindows(
  ctx: NodeContext<ExportParams>,
): Promise<ExportReframeWindowsDocument> {
  const windowsInput = ctx.inputs.windows;
  if (windowsInput === undefined) {
    throw exportFailure(
      'CR-E2001',
      'The export node has no reframe windows input for a non-9:16 export.',
      'Connect the reframe windows json asset to the windows input of the encode node, or request only a 9:16 export.',
      { reason: 'missing-input', input: 'windows' },
    );
  }
  let text: string;
  try {
    text = await readFile(windowsInput.path, { encoding: 'utf8', signal: ctx.signal });
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the reframe windows input: ${windowsInput.path}.`,
        hint: 'Check that the reframe windows asset exists and is readable, then run the export again.',
        location: { file: windowsInput.path },
        data: { path: windowsInput.path },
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
        message: `Reframe windows input is not valid JSON: ${windowsInput.path}.`,
        hint: 'Regenerate the reframe windows asset with the reframe node, or fix its JSON, then run the export again.',
        location: { file: windowsInput.path },
        data: { path: windowsInput.path, reason: 'invalid-windows-json' },
      }),
      { cause: error },
    );
  }
  const parsed = ExportReframeWindowsDocumentSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw exportFailure(
      'CR-E3003',
      `Reframe windows input is not a version 1 reframe windows document: ${windowsInput.path}.`,
      'Regenerate the reframe windows asset with the reframe node, then run the export again.',
      {
        path: windowsInput.path,
        reason: 'invalid-windows-document',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      },
    );
  }
  return parsed.data;
}
