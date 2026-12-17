import { CutwrightError, finding } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { z } from 'zod';

/**
 * Memory cap for one sfx run, in megabytes: decoding the soundtrack plus
 * a handful of short library samples and mixing them fits inside it;
 * the picture is stream-copied, never decoded. This is the planned
 * declaration for the `sfx` kind in `compile.ts`.
 */
export const SFX_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
export const SFX_NODE_VERSION = '1' as const;

/**
 * Audio file extensions a library sound may carry, lowercase with dot.
 * The library holds mixed banks (wav hits beside mp3 recordings), so a
 * stem match considers every one of them and refuses when two files
 * share the stem: picking one silently would place the wrong sound.
 */
export const SFX_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.wav',
  '.mp3',
  '.ogg',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.aif',
  '.aiff',
]);

/**
 * Largest decoded sample kept in memory while its peak is measured, in
 * bytes: mono float32 at 48 kHz is 192 KB per second, so this cap holds
 * about five minutes of sample. Library effects are seconds long; a
 * longer file is a bed wearing an effect's name and should be trimmed
 * or split before it is cued.
 */
export const SFX_PEAK_DECODE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * One cue anchor in frame space, mirroring the compiled anchor the
 * `compile.ts` compiler emits for `sound.sfx` entries and the graphics
 * cue anchor it shares the shape with: exactly one of a word in a
 * segment, a segment, a frame, or a marker (`seconds` anchors already
 * became frames at compile time, constitution C3). `occurrence` belongs
 * only to the word anchor and `segmentEnd` only to the segment anchor.
 */
export const SfxAnchorParamsSchema = z
  .strictObject({
    word: z.string().trim().min(1).optional(),
    segment: z.string().trim().min(1).optional(),
    occurrence: z.number().int().nonnegative().optional(),
    segmentEnd: z.boolean().optional(),
    frame: z.number().int().nonnegative().optional(),
    marker: z.string().trim().min(1).optional(),
  })
  .refine(
    (anchor) => {
      const hasWord = anchor.word !== undefined;
      const hasSegment = anchor.segment !== undefined;
      const wordAnchor = hasWord && hasSegment;
      const segmentAnchor = hasSegment && !hasWord;
      const anchorGroups = [
        wordAnchor,
        segmentAnchor,
        anchor.frame !== undefined,
        anchor.marker !== undefined,
      ];
      const exactlyOneGroup = anchorGroups.filter((present) => present).length === 1;
      const wordHasSegment = !hasWord || hasSegment;
      const occurrenceBelongsToWord = anchor.occurrence === undefined || hasWord;
      const segmentEndBelongsToSegment = anchor.segmentEnd === undefined || segmentAnchor;
      return (
        exactlyOneGroup && wordHasSegment && occurrenceBelongsToWord && segmentEndBelongsToSegment
      );
    },
    {
      error:
        'An sfx anchor needs exactly one of a word in a segment, a segment, a frame or a marker.',
    },
  );

/**
 * Parsed sfx anchor params.
 */
export type SfxAnchorParams = z.infer<typeof SfxAnchorParamsSchema>;

/**
 * One sound-effect cue as the compiler emits it: where it lands, the
 * library sound name or path, and its gain in decibels.
 */
export const SfxCueParamsSchema = z.strictObject({
  at: SfxAnchorParamsSchema,
  sound: z.string().trim().min(1),
  // Bounded here, at plan validation, to the same -96 to +96 dB band
  // the mix builder enforces, so an out-of-range gain refuses in
  // milliseconds instead of after every sample is peak-decoded. The
  // builder keeps its own guard for direct callers.
  gainDb: z
    .number()
    .min(-96, { error: 'SFX gainDb must be between -96 and 96 decibels.' })
    .max(96, { error: 'SFX gainDb must be between -96 and 96 decibels.' })
    .refine((gain) => Number.isFinite(gain), {
      error: 'SFX gainDb must be a finite number of decibels.',
    }),
});

/**
 * Parsed sfx cue params.
 */
export type SfxCueParams = z.infer<typeof SfxCueParamsSchema>;

/**
 * One segment span in timeline frames, the measured table a segment
 * anchor resolves against (start, or end with `segmentEnd`). The wiring
 * supplies measured spans; declared edit spans would drift from the cut.
 */
export const SfxSegmentParamsSchema = z
  .strictObject({
    id: z.string().min(1),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
  })
  .refine((segment) => segment.endFrame > segment.startFrame, {
    error: 'SFX segment endFrame must be after its startFrame.',
    path: ['endFrame'],
  });

/**
 * Parsed sfx segment params.
 */
export type SfxSegmentParams = z.infer<typeof SfxSegmentParamsSchema>;

/**
 * One named marker in timeline frames, the table a marker anchor
 * resolves against.
 */
export const SfxMarkerParamsSchema = z.strictObject({
  name: z.string().min(1),
  frame: z.number().int().nonnegative(),
});

/**
 * Parsed sfx marker params.
 */
export type SfxMarkerParams = z.infer<typeof SfxMarkerParamsSchema>;

/**
 * One aligned word in timeline frames, in spoken order: a word anchor
 * picks the `occurrence`-th entry matching its segment and text.
 */
export const SfxWordParamsSchema = z.strictObject({
  segmentId: z.string().min(1),
  text: z.string().min(1),
  frame: z.number().int().nonnegative(),
});

/**
 * Parsed sfx word params.
 */
export type SfxWordParams = z.infer<typeof SfxWordParamsSchema>;

/**
 * Params of the `sfx` node kind: the anchored cues the compiler emits
 * under `sound.sfx`, the workspace library directory they resolve in,
 * the credits file that must credit every used sound, and the measured
 * anchor tables (segments, markers, words) in timeline frames.
 * `libraryDir` defaults to the workspace-relative `sound/sfx`; the
 * wiring passes the absolute workspace path. Without `creditsPath`,
 * each sound is credited by the nearest `credits.txt` (or
 * `CREDITS.txt`) from its own folder up to the library folder; an
 * explicit `creditsPath` wins for every sound and resolves against
 * the library folder when relative.
 */
export const SfxParamsSchema = z.strictObject({
  sfx: z.array(SfxCueParamsSchema).default([]),
  libraryDir: z.string().trim().min(1).default('sound/sfx'),
  creditsPath: z.string().trim().min(1).optional(),
  segments: z.array(SfxSegmentParamsSchema).default([]),
  markers: z.array(SfxMarkerParamsSchema).default([]),
  words: z.array(SfxWordParamsSchema).default([]),
});

/**
 * Parsed params of the `sfx` node kind.
 */
export type SfxParams = z.infer<typeof SfxParamsSchema>;

/**
 * The anchor resolution tables a cue anchor is read against: measured
 * segment spans, marker frames and aligned word frames, all in
 * timeline frames.
 */
export interface SfxAnchorTables {
  /** Measured segment spans by segment id. */
  segments: readonly SfxSegmentParams[];
  /** Named marker frames. */
  markers: readonly SfxMarkerParams[];
  /** Aligned words in spoken order. */
  words: readonly SfxWordParams[];
}

/**
 * One resolved library sound: the file to decode and the stem its
 * credit is looked up by.
 */
export interface ResolveSfxSoundFileResult {
  /** Absolute or library-relative path of the one matching file. */
  filePath: string;
  /** File name without its extension, as the credits file lists it. */
  stem: string;
}

/**
 * One placed cue ready for the mix render: the sample file, its gain
 * in decibels, its delay from the timeline head, and how much of its
 * head to trim when the peak offset runs past the anchor.
 */
export interface SfxPlacement {
  /** Library sample file to mix in. */
  filePath: string;
  /** Gain in decibels, applied exactly. */
  gainDb: number;
  /** Seconds from the timeline head to the (trimmed) sample start. */
  delaySeconds: number;
  /** Seconds of sample head to drop so the peak still lands on the anchor. */
  trimStartSeconds: number;
}

/**
 * Options for {@link buildSfxArgs}.
 */
export interface BuildSfxArgsOptions {
  /** Video file carrying the picture (and the soundtrack when no voice is wired). */
  videoPath: string;
  /**
   * Processed voice audio file to mix onto instead of the video's
   * own soundtrack (input 1); the picture still copies from input 0.
   */
  voicePath?: string | undefined;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Resolved placements, one per cue, in cue order. */
  placements: readonly SfxPlacement[];
  /** Sample rate every branch is resampled to, from the soundtrack probe. */
  sampleRate: number;
  /** Channel count of the soundtrack: 1 (mono) or 2 (stereo). */
  channels: number;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: number;
  /** Timeline frame rate; the `-t` value derives from it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
}

/**
 * Options for {@link measureSfxPeak}.
 */
export interface MeasureSfxPeakOptions {
  /** Scratch folder for the decoded mono sample; created if missing. */
  tmpDir: string;
  /** Cancellation signal forwarded to the capped runner. */
  signal?: AbortSignal;
}

/**
 * One measured sample peak: where the loudest sample sits.
 */
export interface MeasureSfxPeakResult {
  /** Seconds from the sample head to its loudest sample. */
  peakSeconds: number;
  /** Absolute value of the loudest sample, 0 to 1 for normalised files. */
  peakAmplitude: number;
  /** Sample rate the sample was decoded at, in hertz. */
  sampleRate: number;
  /** Number of samples decoded. */
  sampleCount: number;
}

/**
 * The loudest sample of a decoded buffer, earliest on a tie.
 */
export interface FindPeakSampleResult {
  /** Index of the loudest sample. */
  index: number;
  /** Absolute value at that index. */
  amplitude: number;
}

/**
 * Builds a registered error for one sfx failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function sfxFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}
