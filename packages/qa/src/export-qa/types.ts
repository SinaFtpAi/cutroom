/**
 * Shared export QA constants, delivery target, report types and ffprobe
 * schemas.
 */
import type { Finding } from '@cutwright/core';
import { z } from 'zod';

import type {
  MediaCommandRunner as ExportQaCommandRunner,
  MediaRunnerProfile,
} from '../media-runner.js';

export type {
  MediaCommandOptions as ExportQaCommandOptions,
  MediaCommandResult as ExportQaCommandResult,
  MediaCommandRunner as ExportQaCommandRunner,
} from '../media-runner.js';

/** Prefix on every QA tool failure so nested wraps stay idempotent. */
export const QA_FAILURE_PREFIX = 'Export QA could not run: ';

/** Allowed distance between the probed and expected frame rates. */
export const FPS_TOLERANCE = 0.01;

/** Blackdetect pixel threshold of the export QA gate (unchanged). */
export const BLACK_PIXEL_THRESHOLD = 0.1;

/** Shortest black interval the head/tail scan reports (export QA gate). */
export const BLACK_MINIMUM_SECONDS = 0.1;

/** Freezedetect noise threshold of the export QA gate (unchanged). */
export const FREEZE_NOISE_THRESHOLD = 0.003;

/** Shortest frozen interval the head/tail scan reports (export QA gate). */
export const FREEZE_MINIMUM_SECONDS = 0.5;

/** Ebur128 summary pattern carrying the integrated loudness (export QA gate). */
export const INTEGRATED_LOUDNESS_RE =
  /Integrated loudness:[\s\S]*?I:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*LUFS/;

/** Ebur128 summary pattern carrying the true peak (export QA gate). */
export const TRUE_PEAK_RE = /True peak:[\s\S]*?Peak:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dBFS/;

/** Memory cap for one export QA run in megabytes (C9). */
export const EXPORT_QA_MEMORY_MB = 512;

/** Shared media-runner wording and cap for export QA. */
export const EXPORT_QA_RUNNER_PROFILE: MediaRunnerProfile = {
  failurePrefix: QA_FAILURE_PREFIX,
  failureHint: 'Check that the video file exists and FFmpeg is installed, then run again.',
  defaultMemoryMb: EXPORT_QA_MEMORY_MB,
};

/**
 * Finding code per failed check name, grouped by gate area. The codes
 * match the interim Python tool so both ports produce one vocabulary.
 */
export const EXPORT_QA_CHECK_CODES = {
  container: 'CR-E7001',
  video_stream: 'CR-E7001',
  audio_stream: 'CR-E7001',
  video_codec: 'CR-E7002',
  resolution: 'CR-E7002',
  fps: 'CR-E7002',
  pixel_format: 'CR-E7002',
  sample_aspect_ratio: 'CR-E7002',
  color_primaries: 'CR-E7002',
  color_transfer: 'CR-E7002',
  color_space: 'CR-E7002',
  color_range: 'CR-E7002',
  head_tail_black: 'CR-E7003',
  head_tail_freeze: 'CR-E7003',
  audio_codec: 'CR-E7004',
  audio_sample_rate: 'CR-E7004',
  audio_channels: 'CR-E7004',
  loudness: 'CR-E7005',
  true_peak: 'CR-E7005',
} as const;

/** Stable name of one export QA check. */
export type ExportQaCheckName = keyof typeof EXPORT_QA_CHECK_CODES;

/**
 * The delivery profile an export is checked against. Every field has
 * the generic export QA default in {@link DEFAULT_EXPORT_QA_TARGET}.
 */
export interface ExportQaTarget {
  /** Expected displayed width in pixels. */
  width: number;
  /** Expected displayed height in pixels. */
  height: number;
  /** Expected frame rate. */
  fps: number;
  /** Expected pixel format, such as `yuv420p`. */
  pixelFormat: string;
  /** Expected video codec name. */
  videoCodec: string;
  /** Expected audio codec name. */
  audioCodec: string;
  /** Expected audio sample rate in Hz. */
  sampleRate: number;
  /** Expected audio channel count. */
  channels: number;
  /** Expected primaries tag. */
  colorPrimaries: string;
  /** Expected transfer tag. */
  colorTransfer: string;
  /** Expected matrix tag. */
  colorSpace: string;
  /** Expected range tag. */
  colorRange: string;
  /** Expected integrated loudness in LUFS. */
  loudness: number;
  /** Allowed distance from the loudness target in LU. */
  loudnessTolerance: number;
  /** Highest allowed true peak in dBTP. */
  truePeakMax: number;
  /** Seconds at each end checked for black or frozen frames. */
  headTailSeconds: number;
}

/** Default delivery profile for an Instagram reel (generic gate defaults). */
export const DEFAULT_EXPORT_QA_TARGET: Readonly<ExportQaTarget> = Object.freeze({
  width: 1080,
  height: 1920,
  fps: 30,
  pixelFormat: 'yuv420p',
  videoCodec: 'h264',
  audioCodec: 'aac',
  sampleRate: 48_000,
  channels: 2,
  colorPrimaries: 'bt709',
  colorTransfer: 'bt709',
  colorSpace: 'bt709',
  colorRange: 'tv',
  loudness: -14,
  loudnessTolerance: 1,
  truePeakMax: -1,
  headTailSeconds: 0.5,
});

/** One named check result in a report. */
export interface ExportQaCheck {
  /** Short stable check name, such as `resolution`. */
  name: ExportQaCheckName;
  /** Whether the file satisfies the check. */
  ok: boolean;
  /** Measured values and the expectation in one readable line. */
  detail: string;
  /** Whether a failure makes the export invalid. */
  hard: boolean;
}

/** The whole QA result for one file, ready to serialize as JSON. */
export interface ExportQaReport {
  /** Resolved path of the checked file. */
  file: string;
  /** Whether every hard check passed. */
  ok: boolean;
  /** Full delivery profile the file was checked against. */
  target: ExportQaTarget;
  /** Every check in reading order. */
  checks: ExportQaCheck[];
  /** Names of failed hard checks. */
  errors: string[];
  /** Names of failed soft checks. */
  warnings: string[];
}

/** QA report plus the findings for its failed hard checks. */
export interface ExportQaResult {
  /** Complete measured report. */
  report: ExportQaReport;
  /** One registered finding per failed hard check, in check order. */
  findings: Finding[];
}

/** Options for {@link checkExportQa}. */
export interface ExportQaOptions {
  /** Cancels the probe and media scans. */
  signal?: AbortSignal;
  /** Memory cap in megabytes for each child; defaults to {@link EXPORT_QA_MEMORY_MB}. */
  memoryMb?: number;
  /** Injected command runner for tests; the real capped runner by default. */
  runner?: ExportQaCommandRunner;
}

/** One numeric ffprobe field: numbers, numeric strings, or JSON null. */
export const NumericFieldSchema = z.union([z.number(), z.string(), z.null()]);

/** One ffprobe stream's fields the QA gate reads; unknown fields strip. */
export const ProbeStreamSchema = z.object({
  index: NumericFieldSchema.optional(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  width: NumericFieldSchema.optional(),
  height: NumericFieldSchema.optional(),
  pix_fmt: z.string().optional(),
  color_primaries: z.string().optional(),
  color_transfer: z.string().optional(),
  color_space: z.string().optional(),
  color_range: z.string().optional(),
  sample_aspect_ratio: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  duration: NumericFieldSchema.optional(),
  sample_rate: NumericFieldSchema.optional(),
  channels: NumericFieldSchema.optional(),
  tags: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  side_data_list: z.array(z.object({ rotation: NumericFieldSchema.optional() })).optional(),
  disposition: z.object({ attached_pic: NumericFieldSchema.optional() }).optional(),
});

export type ProbeStream = z.infer<typeof ProbeStreamSchema>;

/** The parts of the ffprobe JSON document export QA reads. */
export const ProbePayloadSchema = z.object({
  streams: z.array(ProbeStreamSchema).default([]),
  format: z
    .object({
      format_name: z.string().optional(),
      duration: NumericFieldSchema.optional(),
    })
    .optional(),
});

export type ProbePayload = z.infer<typeof ProbePayloadSchema>;

/** One start/end interval parsed from FFmpeg filter output, in seconds. */
export type Interval = readonly [number, number];

/** A parsed probe with its video and audio stream lists. */
export interface ParsedProbe {
  /** Resolved file path the probe describes. */
  file: string;
  /** Container format name, or `unknown` when absent. */
  containerName: string;
  /** Container duration in seconds, 0 when missing or malformed. */
  duration: number;
  /** Container format object was present. */
  hasContainer: boolean;
  /** Video streams excluding attached cover art. */
  videoStreams: ProbeStream[];
  /** Audio streams in file order. */
  audioStreams: ProbeStream[];
}

/** Checks plus the head/tail counts that depend on the media commands. */
export interface VideoCheckResult {
  /** Stream metadata checks in report order. */
  metadataChecks: ExportQaCheck[];
  /** Head and tail black/freeze checks; empty without a video stream. */
  headTailChecks: ExportQaCheck[];
}
