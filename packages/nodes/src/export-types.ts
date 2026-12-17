import { fileURLToPath } from 'node:url';
import { CutroomError, finding } from '@cutroom/core';
import type { Frame, Rate } from '@cutroom/core';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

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
export const EXPORT_NODE_VERSION = '1' as const;

/**
 * Default exports presets file: `presets/base/exports.yaml` at the
 * Cutroom checkout root, resolved from this source file so a run from
 * any working folder reads the shipped profiles.
 */
export const DEFAULT_EXPORT_PRESETS_FILE = fileURLToPath(
  new URL('../../../presets/base/exports.yaml', import.meta.url),
);

/** Lowercase folder-safe slug shape, matching `cutroom new` slugs. */
export const EXPORT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Export profile id shape: one lowercase filename-safe word. */
export const EXPORT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** x264 encode preset names the profile schema accepts. */
export const X264_PRESET_NAMES = [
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
export function exportFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}
