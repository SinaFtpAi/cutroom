import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutroomError, finding, frameToSeconds, rateFromFps, toFrame } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  crop,
  format,
  isFourKInput,
  probeMedia,
  run,
  scale,
  sendcmd,
  setparams,
  setpts,
  setsar,
  videoChain,
} from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { loadYamlWithSchema, suggest } from '@cutroom/schema';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The export presets and final encode (task P6.05, feature F-53): the
 * `encode` node kind that closes a reel plan. It loads the six built-in
 * delivery profiles from `presets/base/exports.yaml`, encodes every
 * requested export with the playbook section 4 delivery profile
 * (two-pass H.264 High at 14 Mbps, yuv420p, BT.709 TV tags stamped on
 * the frames with `setparams`, AAC 48 kHz 320 kbps stereo with the fast
 * coder, `+faststart`, no metadata), crops non-9:16 profiles from the
 * `reframe` node's per-frame windows with a deterministic `sendcmd`
 * crop program, and writes each final file as
 * `<slug>-<export>.mp4` (in `renders/` when the caller supplies that
 * folder, and always under the node's temporary output folder for the
 * executor to publish).
 *
 * The audio is copied into the delivery as AAC without another loudness
 * pass: the mix and `loudness` nodes upstream already master to the
 * preset's -14 LUFS / -1.5 dBTP values, and the export profile's
 * loudness block records the export QA gate those outputs must meet.
 * Every export is verified frame-exact (frame count, rate, codec, size,
 * pixel format, colour tags, square pixels and AAC audio) before it is
 * renamed into place, so a failed encode never leaves a half-written
 * file under its final name (constitution C4).
 */

/**
 * Memory cap for one export encode run, in megabytes: one 4K decode
 * (constitution C9, held through `decoders4k: 1`) plus the delivery
 * encode must fit inside it, matching `encode-final`.
 */
export const EXPORT_MEMORY_MB = 2048;

/**
 * Version of the `encode` node kind; bumped when its output can change,
 * and part of every cache key and of each produced asset's provenance.
 */
const EXPORT_NODE_VERSION = '1' as const;

/**
 * Default exports presets file: `presets/base/exports.yaml` at the
 * Cutroom checkout root, resolved from this source file so a run from
 * any working folder reads the shipped profiles.
 */
export const DEFAULT_EXPORT_PRESETS_FILE = fileURLToPath(
  new URL('../../../presets/base/exports.yaml', import.meta.url),
);

/** Lowercase folder-safe slug shape, matching `cutroom new` slugs. */
const EXPORT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Export profile id shape: one lowercase filename-safe word. */
const EXPORT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** x264 encode preset names the profile schema accepts. */
const X264_PRESET_NAMES = [
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
] as const;

/**
 * One normalized safe-zone rectangle of an export preset, as frame
 * fractions: `(x, y)` is the top-left corner and `(width, height)` the
 * size, both 0 to 1. The rectangle must stay inside the frame.
 */
export const ExportRectSchema = z
  .strictObject({
    x: z.number().min(0).max(1).describe('Left edge as a frame fraction, 0 to 1.'),
    y: z.number().min(0).max(1).describe('Top edge as a frame fraction, 0 to 1.'),
    width: z.number().gt(0).max(1).describe('Width as a frame fraction, above 0.'),
    height: z.number().gt(0).max(1).describe('Height as a frame fraction, above 0.'),
  })
  .refine((rect) => rect.x + rect.width <= 1 && rect.y + rect.height <= 1, {
    error: 'safe-zone rectangle must lie within the frame',
  });

/**
 * Inferred normalized safe-zone rectangle.
 */
export type ExportRect = z.infer<typeof ExportRectSchema>;

/**
 * The three platform UI rectangles of an export preset that content
 * must stay out of: the bottom caption zone, the right-hand button
 * column and the top bar.
 */
export const ExportSafeZonesSchema = z.strictObject({
  caption_zone: ExportRectSchema.describe('Bottom platform caption zone to stay out of.'),
  button_column: ExportRectSchema.describe('Right-hand action button column to stay out of.'),
  top_bar: ExportRectSchema.describe('Top status or navigation bar to stay out of.'),
});

/**
 * Inferred safe-zone rectangle set of an export preset.
 */
export type ExportSafeZones = z.infer<typeof ExportSafeZonesSchema>;

/**
 * Delivery codec settings of an export preset: the exact H.264/AAC
 * profile `export_ig.sh` and the playbook section 4 use. The colour
 * tags are fixed to BT.709 TV range because the export QA gate checks
 * them on every final.
 */
export const ExportCodecSchema = z.strictObject({
  video: z.literal('h264').describe('Delivered video codec name checked by export QA.'),
  encoder: z.literal('libx264').describe('ffmpeg video encoder.'),
  profile: z.enum(['high', 'main', 'baseline']).describe('H.264 profile.'),
  preset: z.enum(X264_PRESET_NAMES).describe('x264 speed preset.'),
  pixel_format: z.string().trim().min(1).describe('Delivered pixel format, such as yuv420p.'),
  bitrate_kbps: z.number().int().positive().describe('Target video bitrate in kbit/s.'),
  maxrate_kbps: z.number().int().positive().describe('Maximum video bitrate in kbit/s.'),
  bufsize_kbps: z.number().int().positive().describe('Rate-control buffer in kbit/s.'),
  passes: z.literal(2).describe('Two-pass rate control, as in export_ig.sh.'),
  audio: z.literal('aac').describe('Delivered audio codec name checked by export QA.'),
  audio_bitrate_kbps: z.number().int().positive().describe('Audio bitrate in kbit/s.'),
  audio_sample_rate_hz: z.number().int().positive().describe('Audio sample rate in hertz.'),
  audio_channels: z.number().int().min(1).max(8).describe('Audio channel count.'),
  audio_coder: z.enum(['fast', 'twoloop']).describe('AAC coder; fast avoids the twoloop hang.'),
  faststart: z.boolean().describe('Whether to move the MP4 index to the front.'),
  color_primaries: z.literal('bt709').describe('Colour primaries tag.'),
  color_trc: z.literal('bt709').describe('Colour transfer tag.'),
  colorspace: z.literal('bt709').describe('Colour matrix tag.'),
  color_range: z.literal('tv').describe('Colour range tag.'),
});

/**
 * Inferred delivery codec settings of an export preset.
 */
export type ExportCodec = z.infer<typeof ExportCodecSchema>;

/**
 * Loudness gate of an export preset, mirroring the export QA target
 * (`loudness`, `loudnessTolerance`, `truePeakMaxDb` in the export-qa
 * node): integrated loudness in LUFS, allowed tolerance in LU and the
 * highest allowed true peak in dBTP.
 */
export const ExportLoudnessSchema = z.strictObject({
  lufs: z.number().describe('Target integrated loudness in LUFS.'),
  tolerance_lu: z.number().nonnegative().describe('Allowed distance from lufs in LU.'),
  true_peak_max_db: z.number().describe('Highest allowed true peak in dBTP.'),
});

/**
 * Inferred loudness gate of an export preset.
 */
export type ExportLoudness = z.infer<typeof ExportLoudnessSchema>;

/**
 * One delivery profile of `presets/base/exports.yaml`: the output size
 * and frame rate, codec settings, loudness gate and safe zones.
 */
export const ExportPresetSchema = z.strictObject({
  width: z.number().int().positive().describe('Export width in pixels.'),
  height: z.number().int().positive().describe('Export height in pixels.'),
  fps: z.number().positive().describe('Export frame rate in frames per second.'),
  codec: ExportCodecSchema.describe('Video and audio codec settings.'),
  loudness: ExportLoudnessSchema.describe('Loudness and true-peak gate.'),
  safe_zones: ExportSafeZonesSchema.describe('Reserved platform UI rectangles.'),
});

/**
 * Inferred export preset.
 */
export type ExportPreset = z.infer<typeof ExportPresetSchema>;

/**
 * The `presets/base/exports.yaml` document: version 1 and the export
 * profiles keyed by export name (`reel`, `story`, `feed45`, `square`,
 * `shorts`, `wide`).
 */
export const ExportPresetsFileSchema = z.strictObject({
  version: z.literal(1).describe('Exports presets file version.'),
  presets: z
    .record(
      z
        .string()
        .trim()
        .min(1)
        .regex(
          EXPORT_NAME_PATTERN,
          'Export profile names must use lowercase letters, digits, underscores or dashes.',
        ),
      ExportPresetSchema,
    )
    .describe('Profiles by export name.'),
});

/**
 * Inferred exports presets document.
 */
export type ExportPresetsFile = z.infer<typeof ExportPresetsFileSchema>;

/**
 * One per-frame crop window of a reframe windows document, mirroring
 * the P4.09 `reframe-windows.json` contract (the export node runs on a
 * base that predates the reframe file; the shapes must stay in step
 * when the branches meet).
 */
export const ExportReframeWindowFrameSchema = z.strictObject({
  frame: z.number().int().nonnegative().describe('Timeline frame number.'),
  x: z.number().int().nonnegative().describe('Left edge of the crop in source pixels.'),
  y: z.number().int().nonnegative().describe('Top edge of the crop in source pixels.'),
  width: z.number().int().positive().describe('Crop width in source pixels.'),
  height: z.number().int().positive().describe('Crop height in source pixels.'),
});

/**
 * Inferred per-frame crop window.
 */
export type ExportReframeWindowFrame = z.infer<typeof ExportReframeWindowFrameSchema>;

/**
 * The crop windows of one export preset in a reframe windows document.
 */
export const ExportReframePresetWindowsSchema = z
  .strictObject({
    id: z.string().trim().min(1).describe('Export preset id these windows belong to.'),
    width: z.number().int().positive().describe('Export width in pixels.'),
    height: z.number().int().positive().describe('Export height in pixels.'),
    cropWidth: z.number().int().positive().describe('Constant crop width in source pixels.'),
    cropHeight: z.number().int().positive().describe('Constant crop height in source pixels.'),
    frames: z
      .array(ExportReframeWindowFrameSchema)
      .min(1)
      .describe('One crop window per source frame, in frame order.'),
  })
  .refine(
    (preset) =>
      preset.frames.every(
        (frame) => frame.width === preset.cropWidth && frame.height === preset.cropHeight,
      ),
    { error: 'every reframe window must hold the preset crop size' },
  );

/**
 * Inferred per-preset crop windows.
 */
export type ExportReframePresetWindows = z.infer<typeof ExportReframePresetWindowsSchema>;

/**
 * The version 1 reframe windows document the export node reads for
 * non-9:16 profiles.
 */
export const ExportReframeWindowsDocumentSchema = z.strictObject({
  version: z.literal(1).describe('Reframe windows document version.'),
  source: z
    .strictObject({
      width: z.number().int().positive().describe('Source picture width in pixels.'),
      height: z.number().int().positive().describe('Source picture height in pixels.'),
    })
    .describe('Source picture size the windows were planned against.'),
  presets: z.array(ExportReframePresetWindowsSchema).describe('Windows by export preset id.'),
});

/**
 * Inferred reframe windows document.
 */
export type ExportReframeWindowsDocument = z.infer<typeof ExportReframeWindowsDocumentSchema>;

/**
 * Params of the `encode` node kind. `format` is the preset's delivery
 * export name and `exports` lists the exports an edit asks for (empty
 * falls back to `format`); `slug` names the `<slug>-<export>.mp4`
 * files, `rendersDir` is the `renders/` folder the finished files are
 * copied into, and `presetsFile` overrides the shipped exports file.
 */
export const ExportParamsSchema = z.strictObject({
  format: z.string().trim().min(1).describe('Primary export name from the preset format.'),
  exports: z
    .array(z.string().trim().min(1).describe('One requested export name.'))
    .default([])
    .describe('Export names the edit requests; empty means the format only.'),
  slug: z
    .string()
    .trim()
    .regex(EXPORT_SLUG_PATTERN, 'Export slug must be lowercase words joined by single dashes.')
    .default('edit')
    .describe('Slug prefix of each final file name.'),
  rendersDir: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Folder the finished <slug>-<export>.mp4 files are copied into.'),
  presetsFile: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Exports presets YAML file; defaults to presets/base/exports.yaml.'),
});

/**
 * Parsed params of the `encode` node kind.
 */
export type ExportParams = z.infer<typeof ExportParamsSchema>;

/**
 * The per-frame crop plan of one non-9:16 export: the constant source
 * crop size, the per-frame windows and the sendcmd file carrying the
 * origin changes.
 */
export interface ExportCropPlan {
  /** Constant crop width in source pixels. */
  cropWidth: number;
  /** Constant crop height in source pixels. */
  cropHeight: number;
  /** Per-frame windows in frame order, at least one. */
  frames: readonly ExportReframeWindowFrame[];
  /** Path of the sendcmd command file the encoder reads. */
  commandFilePath: string;
}

/**
 * Options for {@link buildExportArgs}.
 */
export interface BuildExportArgsOptions {
  /** Source media file to encode. */
  inputPath: string;
  /** Final output path (the temp path when called from the node); unused on pass 1. */
  outputPath: string;
  /** Delivery profile to encode. */
  preset: ExportPreset;
  /** Which two-pass encode pass to build. */
  pass: 1 | 2;
  /** Prefix of the x264 pass log files, unique per encode. */
  passLogPath: string;
  /** Exact number of video frames the output must contain (at least 1). */
  frameCount: Frame;
  /** Output frame rate; sets `-r` and the `-t` value. */
  rate: Rate;
  /** Probing input width for the 4K thread cap, or null when unknown. */
  inputWidth?: number | null;
  /** Probing input height for the 4K thread cap, or null when unknown. */
  inputHeight?: number | null;
  /** Per-frame reframe crop plan for non-9:16 exports. */
  crop?: ExportCropPlan | undefined;
}

/**
 * Options for {@link assertExportOutput}.
 */
export interface AssertExportOutputOptions {
  /** Output path named in a failure. */
  outputPath: string;
  /** Source file that was encoded, named in a failure. */
  sourcePath: string;
  /** Delivery profile the output must match. */
  preset: ExportPreset;
  /** Exact frame count the output must contain. */
  expectedFrameCount: number;
  /** Expected output frame rate. */
  rate: Rate;
  /** Probe result of the finished export file. */
  outputProbe: MediaProbe;
}

/**
 * Builds a registered error for one export failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function exportFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Loads and schema-validates an exports presets file.
 *
 * @param filePath - Exports YAML file; defaults to the shipped base file.
 * @returns The parsed exports presets document.
 * @throws {CutroomError} CR-E3003 when the file cannot be read, or the
 *   loader's registered CR-E11xx finding when the YAML or schema fails.
 */
export async function loadExportPresets(
  filePath: string = DEFAULT_EXPORT_PRESETS_FILE,
): Promise<ExportPresetsFile> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3003', {
        message: `Could not read the export presets file: ${filePath}.`,
        hint: 'Check that presets/base/exports.yaml exists and is readable, or pass presetsFile with an exports file path.',
        location: { file: filePath },
        data: { path: filePath },
      }),
      { cause: error },
    );
  }
  const loaded = loadYamlWithSchema(text, ExportPresetsFileSchema, { file: filePath, env: {} });
  if (!loaded.ok) {
    const first = loaded.findings[0];
    if (first === undefined) {
      throw exportFailure(
        'CR-E3003',
        `The export presets file is invalid: ${filePath}.`,
        'Fix the YAML or schema errors listed for the exports presets file, then run again.',
        { path: filePath },
      );
    }
    throw new CutroomError(
      finding(first.code, {
        message: first.message,
        hint: first.hint,
        location: first.location,
        ...(first.data === undefined ? {} : { data: { ...first.data, findings: loaded.findings } }),
      }),
    );
  }
  return loaded.data;
}

/**
 * Looks up one export profile by name, refusing an unknown name with
 * the valid names and a nearest-name suggestion.
 *
 * @param presets - Parsed exports presets document.
 * @param name - Export profile name.
 * @returns The named delivery profile.
 * @throws {CutroomError} CR-E3003 when the name is not in the file.
 */
export function resolveExportPreset(presets: ExportPresetsFile, name: string): ExportPreset {
  // Own-property check keeps names like `constructor` or `toString` from
  // resolving to Object.prototype members instead of a missing profile.
  const preset = Object.hasOwn(presets.presets, name) ? presets.presets[name] : undefined;
  if (preset !== undefined) {
    return preset;
  }
  const available = Object.keys(presets.presets);
  const suggestion = suggest(name, available)[0];
  const suggestionText = suggestion === undefined ? '' : ` Did you mean ${suggestion}?`;
  throw exportFailure(
    'CR-E3003',
    `Export profile "${name}" is not defined in the export presets file.`,
    `Use one of ${available.join(', ')} in format.export or edit.export.${suggestionText}`,
    { exportName: name, available },
  );
}

/**
 * Names one delivery file as `<slug>-<export>.mp4`, refusing a slug or
 * export id that could escape the renders folder.
 *
 * @param slug - Folder-safe lowercase slug.
 * @param exportName - Export profile name.
 * @returns The final file name.
 * @throws {CutroomError} CR-E3003 when the slug or export name is not
 *   filename-safe.
 */
export function exportFileName(slug: string, exportName: string): string {
  if (!EXPORT_SLUG_PATTERN.test(slug)) {
    throw exportFailure(
      'CR-E3003',
      `Export slug "${slug}" is not a folder-safe name.`,
      'Pass a lowercase slug of letters, digits and single dashes, such as twenty-times-faster.',
      { field: 'slug', value: slug },
    );
  }
  if (!EXPORT_NAME_PATTERN.test(exportName)) {
    throw exportFailure(
      'CR-E3003',
      `Export name "${exportName}" is not a filename-safe profile name.`,
      'Use a lowercase export profile name such as reel or feed45.',
      { field: 'export', value: exportName },
    );
  }
  return `${slug}-${exportName}.mp4`;
}

/**
 * Lists the exports presets file whose content joins the cache key of an
 * `encode` node (the `paramFilePaths` contract), so editing the profiles
 * invalidates a stale export instead of reusing it.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns The exports presets file path to hash.
 */
export function exportParamFilePaths(params: unknown): string[] {
  if (typeof params === 'object' && params !== null) {
    const record = params as { presetsFile?: unknown };
    if (typeof record.presetsFile === 'string' && record.presetsFile !== '') {
      return [record.presetsFile];
    }
  }
  return [DEFAULT_EXPORT_PRESETS_FILE];
}

/**
 * Builds the deterministic `sendcmd` command file that moves the crop
 * origin to each frame's window. Commands fire halfway between frames,
 * so floating-point rounding of a frame timestamp can never apply a
 * change one frame early or late, and a command is emitted only when
 * the origin actually changes (holding a deadband window still).
 *
 * @param frames - Per-frame crop windows in frame order.
 * @param rate - Timeline frame rate.
 * @returns The sendcmd file text, empty when the origin never moves.
 * @throws {CutroomError} CR-E3003 when the frame list is empty.
 */
export function exportCropCommands(
  frames: readonly ExportReframeWindowFrame[],
  rate: Rate,
): string {
  const first = frames[0];
  if (first === undefined) {
    throw exportFailure(
      'CR-E3003',
      'Export crop windows must hold at least one frame.',
      'Pass a reframe windows entry that covers every frame of the export.',
      { frameCount: 0 },
    );
  }
  let previousX = first.x;
  let previousY = first.y;
  const lines: string[] = [];
  for (let index = 1; index < frames.length; index += 1) {
    const window = frames[index];
    if (window === undefined) {
      continue;
    }
    if (window.x === previousX && window.y === previousY) {
      continue;
    }
    const previousTime = frameToSeconds(toFrame(index - 1), rate);
    const currentTime = frameToSeconds(toFrame(index), rate);
    const midpoint = ((previousTime + currentTime) / 2).toFixed(DURATION_DECIMALS);
    if (window.x !== previousX) {
      lines.push(`${midpoint} crop x ${String(window.x)};`);
      previousX = window.x;
    }
    if (window.y !== previousY) {
      lines.push(`${midpoint} crop y ${String(window.y)};`);
      previousY = window.y;
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * Builds the video filter chain for one export: reset timestamps, apply
 * the per-frame reframe crop (non-9:16 only), scale with lanczos to the
 * preset size in BT.709 TV range, convert to the preset pixel format,
 * stamp the colour tags on the frames and set square pixels.
 *
 * @param preset - Delivery profile being encoded.
 * @param cropPlan - Per-frame crop plan, or undefined for full-frame exports.
 * @returns The comma-joined `-vf` filter chain.
 */
function buildExportFilterChain(
  preset: ExportPreset,
  cropPlan: ExportCropPlan | undefined,
): string {
  const filters: string[] = [setpts('PTS-STARTPTS')];
  if (cropPlan !== undefined) {
    const firstWindow = cropPlan.frames[0];
    if (firstWindow === undefined) {
      throw exportFailure(
        'CR-E3003',
        'Export crop windows must hold at least one frame.',
        'Pass a reframe windows entry that covers every frame of the export.',
        { frameCount: 0 },
      );
    }
    // sendcmd refuses an empty command file, so a still window skips
    // it and the static crop filter alone applies the constant origin.
    if (cropPlan.frames.some((frame) => frame.x !== firstWindow.x || frame.y !== firstWindow.y)) {
      filters.push(sendcmd(cropPlan.commandFilePath));
    }
    filters.push(
      crop({
        width: cropPlan.cropWidth,
        height: cropPlan.cropHeight,
        x: firstWindow.x,
        y: firstWindow.y,
      }),
    );
  }
  filters.push(
    scale({
      width: preset.width,
      height: preset.height,
      flags: 'lanczos',
      outColorMatrix: preset.codec.colorspace,
      outRange: preset.codec.color_range,
    }),
  );
  filters.push(format(preset.codec.pixel_format));
  filters.push(
    setparams({
      colorPrimaries: preset.codec.color_primaries,
      colorTrc: preset.codec.color_trc,
      colorspace: preset.codec.colorspace,
      range: preset.codec.color_range,
    }),
  );
  filters.push(setsar(1));
  return videoChain(...filters);
}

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
 * @throws {CutroomError} CR-E3101 when the frame count is below 1;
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
 * @throws {CutroomError} CR-E3101 when the condition is false.
 */
function requireDeliveryMatch(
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
 * @throws {CutroomError} CR-E3101 when any delivery field disagrees.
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
function needsReframeCrop(preset: ExportPreset): boolean {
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
 * @throws {CutroomError} CR-E3003 when the windows entry is missing or
 *   disagrees with the source/profile/bounds; CR-E3101 when the frame
 *   count disagrees.
 */
function resolveCropPlan(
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
function requestedExportNames(params: ExportParams): string[] {
  const requested = params.exports.length > 0 ? params.exports : [params.format];
  return [...new Set(requested)];
}

/**
 * Reads and parses the optional reframe windows input at its boundary.
 *
 * @param ctx - Node context carrying the optional windows asset.
 * @returns The parsed reframe windows document.
 * @throws {CutroomError} CR-E2001 when the input is missing;
 *   CR-E4303 when its file cannot be read; CR-E3003 when its JSON or
 *   document shape is invalid.
 */
async function readReframeWindows(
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
    throw new CutroomError(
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
    throw new CutroomError(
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

/**
 * Creates the `encode` node kind: the export preset loader, final
 * encoder and render publisher described in the module doc.
 *
 * @returns The `encode` node kind.
 */
export function createExportNode(): NodeKind<ExportParams, { video: 'video' }> {
  return {
    kind: 'encode',
    version: EXPORT_NODE_VERSION,
    params: ExportParamsSchema,
    inputs: { video: 'video' },
    // Reframe windows are only wired when the edit makes a non-9:16
    // export; optional so 9:16-only plans need no head-track or reframe
    // work, and hashed into the cache key when wired (R-17).
    optionalInputs: { windows: 'json' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: EXPORT_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    paramFilePaths: exportParamFilePaths,
    async execute(ctx: NodeContext<ExportParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw exportFailure(
          'CR-E2001',
          'The export node has no video input.',
          'Connect the video asset to the video input of the export node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const presets = await loadExportPresets(
        ctx.params.presetsFile ?? DEFAULT_EXPORT_PRESETS_FILE,
      );
      const exportNames = requestedExportNames(ctx.params);
      // Without a renders folder only the primary export becomes an asset;
      // the executor deletes the other temp files after publication, so
      // reject a multi-export request before encoding drops a requested final.
      if (exportNames.length > 1 && ctx.params.rendersDir === undefined) {
        throw exportFailure(
          'CR-E3003',
          `Exporting ${String(exportNames.length)} profiles (${exportNames.join(', ')}) needs a renders folder.`,
          'Set rendersDir so every requested export is published, or request a single export profile.',
          {
            exports: exportNames,
            rendersDir: null,
            reason: 'multiple-exports-without-renders-dir',
          },
        );
      }
      const selected = exportNames.map((name) => ({
        name,
        // Validate the slug and profile name before any path uses them.
        fileName: exportFileName(ctx.params.slug, name),
        preset: resolveExportPreset(presets, name),
      }));
      const primaryName = exportNames.includes(ctx.params.format)
        ? ctx.params.format
        : (exportNames[0] ?? ctx.params.format);
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no usable video stream to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate' },
        );
      }
      if (probe.durationFrames < 1) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no frames to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      if (probe.audio === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no audio stream to export: ${video.path}.`,
          'Mix or master the edit so its picture carries sound, then run the export again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file reports no picture size to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const frameCount = probe.durationFrames;
      const needsWindows = selected.some((entry) => needsReframeCrop(entry.preset));
      const windowsDocument = needsWindows ? await readReframeWindows(ctx) : undefined;
      const commandDir = join(ctx.tmpDir, 'crop-commands');
      const cropPlans = new Map<string, ExportCropPlan>();
      if (windowsDocument !== undefined) {
        await mkdir(commandDir, { recursive: true });
        for (const entry of selected) {
          if (!needsReframeCrop(entry.preset)) {
            continue;
          }
          const commandFilePath = join(commandDir, `${entry.name}.sendcmd`);
          const cropPlan = resolveCropPlan(
            entry.name,
            entry.preset,
            windowsDocument,
            displayed.width,
            displayed.height,
            Number(frameCount),
            commandFilePath,
          );
          const presetRate = rateFromFps(entry.preset.fps);
          await writeFile(commandFilePath, exportCropCommands(cropPlan.frames, presetRate), 'utf8');
          cropPlans.set(entry.name, cropPlan);
        }
      }
      const exportsDir = join(ctx.tmpDir, 'exports');
      const passLogDir = join(ctx.tmpDir, 'passlogs');
      await mkdir(exportsDir, { recursive: true });
      await mkdir(passLogDir, { recursive: true });
      const outputs = new Map<string, string>();
      for (const entry of selected) {
        const presetRate = rateFromFps(entry.preset.fps);
        if (probe.frameRate.num * presetRate.den !== presetRate.num * probe.frameRate.den) {
          throw exportFailure(
            'CR-E3002',
            `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match export "${entry.name}" at ${String(presetRate.num)}/${String(presetRate.den)} fps.`,
            'Re-export the video at the timeline frame rate, or set the export profile fps to the video frame rate.',
            {
              path: video.path,
              exportName: entry.name,
              actualRate: probe.frameRate,
              expectedRate: presetRate,
            },
          );
        }
        const exportDir = join(exportsDir, entry.name);
        await mkdir(exportDir, { recursive: true });
        const outputPath = join(exportDir, entry.fileName);
        const tempPath = tempSiblingPath(outputPath);
        const passLogPath = join(passLogDir, entry.name);
        const common = {
          inputPath: video.path,
          outputPath: tempPath,
          preset: entry.preset,
          passLogPath,
          frameCount,
          rate: presetRate,
          inputWidth: probe.width,
          inputHeight: probe.height,
          ...(cropPlans.has(entry.name) ? { crop: cropPlans.get(entry.name) } : {}),
        };
        try {
          await run('ffmpeg', buildExportArgs({ ...common, pass: 1 }), {
            memoryMb: EXPORT_MEMORY_MB,
            signal: ctx.signal,
          });
          await run('ffmpeg', buildExportArgs({ ...common, pass: 2 }), {
            memoryMb: EXPORT_MEMORY_MB,
            signal: ctx.signal,
          });
          const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
          assertExportOutput({
            outputPath,
            sourcePath: video.path,
            preset: entry.preset,
            expectedFrameCount: Number(frameCount),
            rate: presetRate,
            outputProbe,
          });
          await rename(tempPath, outputPath);
        } catch (error) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          await rm(outputPath, { force: true }).catch(() => undefined);
          if (error instanceof CutroomError) {
            throw error;
          }
          throw new CutroomError(
            finding('CR-E4303', {
              message: `Could not write the export output file: ${outputPath}.`,
              hint: 'Check that the output folder exists, is writable and has enough free space.',
              location: { file: outputPath },
              data: { outputPath, exportName: entry.name, sourcePath: video.path },
            }),
            { cause: error },
          );
        }
        outputs.set(entry.name, outputPath);
      }
      if (ctx.params.rendersDir !== undefined) {
        try {
          await mkdir(ctx.params.rendersDir, { recursive: true });
        } catch (error) {
          throw new CutroomError(
            finding('CR-E4303', {
              message: `Could not create the renders folder: ${ctx.params.rendersDir}.`,
              hint: 'Check that the renders folder exists, is writable and has enough free space.',
              location: { file: ctx.params.rendersDir },
              data: { rendersDir: ctx.params.rendersDir },
            }),
            { cause: error },
          );
        }
        for (const [name, outputPath] of outputs) {
          const renderPath = join(ctx.params.rendersDir, exportFileName(ctx.params.slug, name));
          const stagedRenderPath = tempSiblingPath(renderPath);
          try {
            await copyFile(outputPath, stagedRenderPath);
            await rename(stagedRenderPath, renderPath);
          } catch (error) {
            await rm(stagedRenderPath, { force: true }).catch(() => undefined);
            throw new CutroomError(
              finding('CR-E4303', {
                message: `Could not publish the export render file: ${renderPath}.`,
                hint: 'Check that the renders folder exists, is writable and has enough free space.',
                location: { file: renderPath },
                data: { renderPath, exportName: name, outputPath },
              }),
              { cause: error },
            );
          }
        }
      }
      const primaryOutputPath = outputs.get(primaryName);
      if (primaryOutputPath === undefined) {
        throw exportFailure(
          'CR-E3003',
          `Export profile "${primaryName}" did not produce an output file.`,
          'Request at least one valid export profile in format.export or edit.export, then run again.',
          { exportName: primaryName, exports: exportNames },
        );
      }
      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(primaryOutputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished export output: ${primaryOutputPath}.`,
            hint: 'Check that the output folder exists and is readable, then run the export again.',
            location: { file: primaryOutputPath },
            data: { outputPath: primaryOutputPath },
          }),
          { cause: error },
        );
      }
      const primaryPreset = resolveExportPreset(presets, primaryName);
      const windowsInput = ctx.inputs.windows;
      const usedWindows = needsReframeCrop(primaryPreset) && windowsInput !== undefined;
      ctx.log.info(
        `Exported ${exportNames.join(', ')} (${String(displayed.width)}x${String(displayed.height)} source) as ${String(exportNames.length)} file(s).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: primaryOutputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'encode',
            kind: 'encode',
            kindVersion: EXPORT_NODE_VERSION,
            inputs: usedWindows ? [video.key, windowsInput.key] : [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `encode` node kind with the real ffmpeg runner: the shared
 * instance planners and executors register.
 */
export const exportNode: NodeKind<ExportParams, { video: 'video' }> = createExportNode();
