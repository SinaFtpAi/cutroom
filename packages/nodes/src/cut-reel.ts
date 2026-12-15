import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  DEFAULT_SILENCE_MIN_SECONDS,
  DEFAULT_SILENCE_NOISE_DB,
  EDGE_SILENCE_CODE,
  JOIN_FADE_SECONDS,
  buildJoinFadeFilter,
  checkEdgeSilence,
  measureEdgeTrace,
  measureLevelWindowsDb,
  measureSilences,
  planChoiceEdges,
  probeMedia,
  run,
} from '@cutroom/media';
import type { EdgeCheckSegment, EdgeSourceMeasurement, EdgeViolation } from '@cutroom/media';
import { z } from 'zod';

import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import {
  displayedSize,
  hashFileSha256,
  secondsText,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `cut-reel` node kind (pulled forward from task P4.03 by the
 * P3.09 fix round, finding 1): assembles the measured cut-plan
 * timeline into one cut video. Each measured clip is trimmed by
 * frame from its own source file (the timeline clip's `sourcePath`,
 * written by cut-plan), scaled to the first clip's canvas, stamped
 * at the timeline rate, one clip per ffmpeg invocation so only one
 * source decodes at a time under the declared single 4K decoder, then
 * joined by stream copy in timeline order with its audio trimmed to
 * the same span. The output is a near-lossless intermediate: punch
 * reframes it per shot and the final encode replaces it, so the
 * assembly encode never decides delivery quality. Gaps, mixed audio
 * presence and mixed displayed source sizes refuse `CR-E3003`
 * instead of fabricating black or silent frames the cut plan never
 * measured, or distorting a source onto a foreign canvas.
 *
 * Measured edges (task P4.03): when `wordsPath` is given, every
 * clip edge is proved against silence measured on the raw mic
 * audio (plus the aligned words) before assembly, and a clipped
 * onset or tail, a breath or click burst, or a verdict word across
 * a join refuses `CR-E3301` with the RMS edge trace. Every audio
 * clip carries the 8 ms join fades, so no splice click survives
 * the join. When `segmentsPath` is given, the assembled segments
 * are written there as the generated `edit/segments.yaml` list
 * `edit.yaml` references, which the agent then refines.
 */

/**
 * Memory cap for one cut-reel run, in megabytes: one 4K decoder
 * (held via `decoders4k: 1`) plus the trim and concat branches.
 */
export const CUT_REEL_MEMORY_MB = 1024;

/**
 * x264 CRF of the assembly output: an intermediate punch re-encodes,
 * so it stays near-lossless at the punch intermediate level (12),
 * never at a delivery CRF.
 */
const CUT_REEL_VIDEO_CRF = 12;

/** Version of this node kind; bumped when its output can change. */
const CUT_REEL_NODE_VERSION = '3' as const;

/** Audio sample rate every clip intermediate and the final share. */
const CUT_REEL_AUDIO_SAMPLE_RATE = 48_000;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `cut-reel` node kind: the timeline rate, the segment
 * ids the compiler planned (validated against the measured timeline
 * clip names, which stay authoritative for the assembly itself; fix
 * round, finding 13), and per-source hashes run wiring stamps so the
 * cache key sees every source's bytes (fix round, finding 7 twin).
 * The P4.03 additions are all optional so compiled plans keep
 * parsing: `joinFadeSeconds` (8 ms by default), `wordsPath` turning
 * on the measured-edge proof, `segmentsPath` writing the generated
 * segments list, `segmentSources` naming each segment's footage
 * source id for that list (the timeline carries file paths, not
 * ids), and the silence measurement settings behind the proof.
 */
export const CutReelParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  segments: z.array(z.string().min(1)).optional(),
  sourceHashes: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  joinFadeSeconds: z.number().nonnegative().optional(),
  wordsPath: z.string().min(1).optional(),
  segmentsPath: z.string().min(1).optional(),
  segmentSources: z.record(z.string().min(1), z.string().min(1)).optional(),
  silenceDb: z.number().optional(),
  silenceMinSeconds: z.number().positive().optional(),
});

/**
 * Parsed params of the `cut-reel` node kind.
 */
export type CutReelParams = z.infer<typeof CutReelParamsSchema>;

/**
 * One row of the generated `edit/segments.yaml`: a segment in
 * source seconds, the shape `edit.yaml` references by path.
 */
export interface CutReelSegmentRow {
  /** Segment id, such as `L01`. */
  id: string;
  /** Footage source id the segment cuts from, such as `A`. */
  source: string;
  /** Segment start in source seconds. */
  inSeconds: number;
  /** Segment end in source seconds. */
  outSeconds: number;
}

/**
 * One saved line choice as the segments planner consumes it: the
 * picks shape (`take`, `other`, `skip`) with its source id and
 * picked range in source seconds. Skipped lines carry no range.
 */
export interface CutReelChoiceInput {
  /** Segment id of the line, such as `L01`. */
  id: string;
  /** Footage source id the pick cuts from, such as `A`. */
  source: string;
  /** Choice kind: a listed take, an own range, or left out. */
  choice: 'take' | 'other' | 'skip';
  /** Picked range start in source seconds; required unless skipped. */
  startSeconds?: number | undefined;
  /** Picked range end in source seconds; required unless skipped. */
  endSeconds?: number | undefined;
}

/**
 * The result of {@link planSegmentsFromChoices}: the segments to
 * write and every edge that failed the measured-silence proof, so
 * the caller decides whether to refuse or to adjust the picks.
 */
export interface PlanSegmentsFromChoicesResult {
  /** Planned segment rows in choice order, skipped lines excluded. */
  segments: CutReelSegmentRow[];
  /** Edges that do not sit in measured silence, in segment order. */
  violations: EdgeViolation[];
}

/** Segment ids and source ids spell plainly in YAML (the edit schema id rule). */
const SEGMENT_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Formats one segment time for `segments.yaml` at microsecond
 * precision without float noise or trailing zeros.
 *
 * @param seconds - Time in source seconds.
 * @returns The compact decimal spelling.
 */
function segmentsYamlSeconds(seconds: number): string {
  return String(Number(seconds.toFixed(6)));
}

/**
 * Renders the generated `edit/segments.yaml` document: one list
 * item per segment with id, source and source-time edges, the
 * exact list shape an `edit.yaml` `segments:` path references.
 * Rendering is manual (this package takes no YAML dependency for
 * one flat list) and refuses ids or times the list cannot spell.
 *
 * @param segments - Segment rows in timeline order.
 * @returns The YAML text, ending in a newline (`[]` when empty).
 * @throws {CutroomError} `CR-E3003` for a token an id cannot spell
 *   or for invalid or crossing times.
 */
export function renderSegmentsYaml(segments: readonly CutReelSegmentRow[]): string {
  if (segments.length === 0) {
    return '[]\n';
  }
  const rows: string[] = [];
  for (const segment of segments) {
    if (!SEGMENT_TOKEN_PATTERN.test(segment.id) || !SEGMENT_TOKEN_PATTERN.test(segment.source)) {
      throw cutReelFailure(
        'CR-E3003',
        `Segment "${segment.id}" source "${segment.source}" cannot be written to segments.yaml.`,
        'Use segment and source ids made of letters, digits, underscores and dashes.',
        { segment: segment.id, source: segment.source, reason: 'segments-yaml-token' },
      );
    }
    if (
      !Number.isFinite(segment.inSeconds) ||
      !Number.isFinite(segment.outSeconds) ||
      segment.inSeconds < 0 ||
      segment.outSeconds <= segment.inSeconds
    ) {
      throw cutReelFailure(
        'CR-E3003',
        `Segment "${segment.id}" has invalid times ${String(segment.inSeconds)} to ${String(segment.outSeconds)} seconds for segments.yaml.`,
        'Plan segment edges with the out time after the in time, both at or above zero.',
        { segment: segment.id, reason: 'segments-yaml-times' },
      );
    }
    rows.push(
      `- id: ${segment.id}\n  source: ${segment.source}\n  in: ${segmentsYamlSeconds(segment.inSeconds)}\n  out: ${segmentsYamlSeconds(segment.outSeconds)}`,
    );
  }
  return `${rows.join('\n')}\n`;
}

/**
 * Plans segments from the owner's choices (task P4.03): kept picks
 * become segments at their measured edges and skipped lines drop
 * out. The choice range is the owner's decision; the edges around
 * it are measured, and any edge that cannot sit in silence (a
 * clipped onset or tail, a verdict across the join) comes back in
 * `violations` for the node to refuse with `CR-E3301`.
 *
 * @param choices - Saved line choices in segment order.
 * @param measurementsBySourceId - Edge measurement per source id.
 * @returns The planned segments and the edges that failed proof.
 * @throws {CutroomError} `CR-E3003` when a kept choice has no
 *   range or no measurement, or a measurement is invalid.
 */
export function planSegmentsFromChoices(
  choices: readonly CutReelChoiceInput[],
  measurementsBySourceId: ReadonlyMap<string, EdgeSourceMeasurement>,
): PlanSegmentsFromChoicesResult {
  const segments: CutReelSegmentRow[] = [];
  const checkSegments: EdgeCheckSegment[] = [];
  for (const choice of choices) {
    if (choice.choice === 'skip') {
      continue;
    }
    if (choice.startSeconds === undefined || choice.endSeconds === undefined) {
      throw cutReelFailure(
        'CR-E3003',
        `Choice "${choice.id}" is kept but carries no picked range.`,
        'Save one take or an own range per kept line on the picks page, then plan its segments again.',
        { segment: choice.id, reason: 'choice-range-missing' },
      );
    }
    const measurement = measurementsBySourceId.get(choice.source);
    if (measurement === undefined) {
      throw cutReelFailure(
        'CR-E3003',
        `Choice "${choice.id}" has no edge measurement for source ${choice.source}.`,
        'Measure silence and words for every source the choices cut from, then plan again.',
        { segment: choice.id, source: choice.source, reason: 'choice-source-missing' },
      );
    }
    const planned = planChoiceEdges(
      [{ id: choice.id, startSeconds: choice.startSeconds, endSeconds: choice.endSeconds }],
      measurement.words,
      measurement.silences,
      measurement.durationSeconds,
      {
        // Measured level windows ride along when the caller
        // measured them, so the planner uses the kit decay walks
        // (and the checker the measured word intervals) instead
        // of the coarse silencedetect spans.
        ...(measurement.levelWindowsDb === undefined
          ? {}
          : { levelWindowsDb: measurement.levelWindowsDb }),
        ...(measurement.levelWindowSeconds === undefined
          ? {}
          : { levelWindowSeconds: measurement.levelWindowSeconds }),
      },
    )[0];
    if (planned === undefined) {
      throw cutReelFailure(
        'CR-E3003',
        `Choice "${choice.id}" produced no planned edges.`,
        'Plan the choice again so its range sits inside the measured source file.',
        { segment: choice.id, reason: 'choice-plan-missing' },
      );
    }
    segments.push({
      id: choice.id,
      source: choice.source,
      inSeconds: planned.inSeconds,
      outSeconds: planned.outSeconds,
    });
    // The checker keys measurements by path; the source id stands
    // in for it here so one map serves both steps.
    checkSegments.push({
      id: choice.id,
      sourcePath: choice.source,
      inSeconds: planned.inSeconds,
      outSeconds: planned.outSeconds,
    });
  }
  return { segments, violations: checkEdgeSilence(checkSegments, measurementsBySourceId) };
}

/**
 * One clip to assemble: a source file span in frames (end exclusive).
 */
export interface CutReelClip {
  /** Source file the clip is trimmed from. */
  sourcePath: string;
  /** First source frame of the clip. */
  startFrame: number;
  /** End source frame of the clip (exclusive). */
  endFrame: number;
}

/**
 * Options for {@link buildCutReelClipArgs}.
 */
export interface BuildCutReelClipArgsOptions {
  /** The one clip to trim and scale. */
  clip: CutReelClip;
  /** Canvas width the clip scales to, in pixels. */
  canvasWidth: number;
  /** Canvas height the clip scales to, in pixels. */
  canvasHeight: number;
  /** Timeline rate the output is stamped at. */
  rate: Rate;
  /** True when the clip source carries audio to trim along. */
  hasAudio: boolean;
  /** Output file path (the per-clip intermediate path). */
  outputPath: string;
}

/**
 * Options for {@link buildCutReelConcatArgs}.
 */
export interface BuildCutReelConcatArgsOptions {
  /** Path of the concat list file naming every clip intermediate. */
  listPath: string;
  /** True when the clip intermediates carry an audio stream. */
  hasAudio: boolean;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
}

/**
 * Builds a registered error for one cut-reel failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function cutReelFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Formats a frame count as seconds for an ffmpeg trim value, the frame
 * count converted through the rate so the audio trim lands on the same
 * instant as the video trim. The spelling itself is the shared
 * {@link secondsText} from the media helpers (fix round, finding 14).
 *
 * @param frame - Frame count to format.
 * @param rate - Timeline rate.
 * @returns The seconds text.
 */
function frameSecondsText(frame: number, rate: Rate): string {
  return secondsText(frameToSeconds(toFrame(frame), rate));
}

/**
 * Builds the ffmpeg arguments trimming and scaling one clip: exactly
 * one input, so the node decodes one source at a time under its
 * declared single 4K decoder (constitution C9, fix round finding 8).
 * The audio spelling is fixed (AAC, 48 kHz stereo) so the per-clip
 * intermediates share stream parameters the concat step can copy.
 * Pure string building, so the graph shape is testable without
 * spawning ffmpeg.
 *
 * @param options - Clip, canvas, rate, audio flag and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelClipArgs(options: BuildCutReelClipArgsOptions): string[] {
  const { clip } = options;
  const rateText = `${String(options.rate.num)}/${String(options.rate.den)}`;
  // Frame-grid timestamps: after the fps stamp, re-basing every
  // frame on its frame index (`N` frames at the timeline rate, in
  // stream timebase units) makes a non-whole-second clip length join
  // on the exact grid instead of inheriting source offsets.
  const branches = [
    `[0:v]trim=start_frame=${String(clip.startFrame)}:end_frame=${String(clip.endFrame)},setpts=PTS-STARTPTS,scale=${String(options.canvasWidth)}:${String(options.canvasHeight)}:flags=lanczos,setsar=1,fps=${rateText},setpts=N*${String(options.rate.den)}/(${String(options.rate.num)}*TB)[vout]`,
  ];
  if (options.hasAudio) {
    branches.push(
      `[0:a]atrim=start=${frameSecondsText(clip.startFrame, options.rate)}:end=${frameSecondsText(clip.endFrame, options.rate)},asetpts=PTS-STARTPTS[aout]`,
    );
  }
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-i',
    clip.sourcePath,
    '-filter_complex',
    branches.join(';'),
    '-map',
    '[vout]',
  ];
  if (options.hasAudio) {
    args.push('-map', '[aout]', '-c:a', 'aac', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CUT_REEL_VIDEO_CRF),
    '-frames:v',
    String(clip.endFrame - clip.startFrame),
    options.outputPath,
  );
  return args;
}

/**
 * Builds the ffmpeg arguments joining the per-clip intermediates with
 * the concat demuxer and stream copy: no decoding happens here, so the
 * join never opens a second decoder beside the clip trims. Pure string
 * building, testable without spawning ffmpeg.
 *
 * @param options - Concat list path, audio flag and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelConcatArgs(options: BuildCutReelConcatArgsOptions): string[] {
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    options.listPath,
    '-c',
    'copy',
  ];
  if (!options.hasAudio) {
    args.push('-an');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link buildCutReelAudioArgs}.
 */
export interface BuildCutReelAudioArgsOptions {
  /** The one clip whose audio span to cut (sample-aligned). */
  clip: CutReelClip;
  /** Timeline rate the clip frames are counted at. */
  rate: Rate;
  /** Output file path (the per-clip WAV intermediate path). */
  outputPath: string;
  /** Join fade at both clip ends in seconds; defaults to {@link JOIN_FADE_SECONDS}, 0 fades nothing. */
  joinFadeSeconds?: number | undefined;
}

/**
 * Builds the ffmpeg arguments cutting one clip's audio as a WAV
 * intermediate: resampled to the shared 48 kHz first, then trimmed on
 * exact sample boundaries derived from the frame span, with
 * sample-grid timestamps. WAV carries no encoder priming, so the
 * joins below splice samples, not AAC packets.
 *
 * @param options - Clip, rate and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelAudioArgs(options: BuildCutReelAudioArgsOptions): string[] {
  const { clip } = options;
  const startSample = Math.round(
    (clip.startFrame * CUT_REEL_AUDIO_SAMPLE_RATE * options.rate.den) / options.rate.num,
  );
  const endSample = Math.round(
    (clip.endFrame * CUT_REEL_AUDIO_SAMPLE_RATE * options.rate.den) / options.rate.num,
  );
  // The 8 ms join fades ride the trimmed clip itself, so the splice
  // the concat makes later carries no click (task P4.03).
  const fadeFilter = buildJoinFadeFilter(
    (endSample - startSample) / CUT_REEL_AUDIO_SAMPLE_RATE,
    options.joinFadeSeconds ?? JOIN_FADE_SECONDS,
  );
  const audioFilter = [
    `aresample=${String(CUT_REEL_AUDIO_SAMPLE_RATE)}`,
    `atrim=start_sample=${String(startSample)}:end_sample=${String(endSample)}`,
    'asetpts=N/SR/TB',
    ...(fadeFilter === '' ? [] : [fadeFilter]),
  ].join(',');
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-i',
    clip.sourcePath,
    '-vn',
    '-af',
    audioFilter,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(CUT_REEL_AUDIO_SAMPLE_RATE),
    '-ac',
    '2',
    options.outputPath,
  ];
}

/**
 * Options for {@link buildCutReelFinalMuxArgs}.
 */
export interface BuildCutReelFinalMuxArgsOptions {
  /** Joined silent video intermediate path. */
  videoPath: string;
  /** Joined WAV audio intermediate path, when the reel has audio. */
  audioPath?: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
}

/**
 * Builds the ffmpeg arguments muxing the joined video and audio
 * together: video streams across untouched, and AAC encodes exactly
 * once over the sample-spliced WAV, so no per-clip priming can shift
 * an onset across a join.
 *
 * @param options - Joined intermediates and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelFinalMuxArgs(options: BuildCutReelFinalMuxArgsOptions): string[] {
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-threads',
    '2',
    '-i',
    options.videoPath,
  ];
  if (options.audioPath !== undefined) {
    args.push('-i', options.audioPath, '-map', '0:v:0', '-map', '1:a:0');
  } else {
    args.push('-map', '0:v:0', '-an');
  }
  args.push('-c:v', 'copy');
  if (options.audioPath !== undefined) {
    args.push('-c:a', 'aac', '-ar', String(CUT_REEL_AUDIO_SAMPLE_RATE), '-ac', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * One aligned word of a `words.json` document, at the boundary the
 * align tool writes: text plus source-time start and end in
 * seconds, the same shape the captions node parses.
 */
const CutReelWordSchema = z
  .object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
  })
  .refine((word) => word.end >= word.start, {
    error: 'Aligned word end must not be before its start.',
    path: ['end'],
  });

/** The aligned-words document shape the edge proof reads. */
const CutReelWordsDocumentSchema = z.object({ words: z.array(CutReelWordSchema) });

/**
 * Options for {@link proveTimelineEdges}.
 */
interface ProveTimelineEdgesOptions {
  /** Clips the timeline assembles, in timeline order. */
  clips: readonly CutReelClip[];
  /** Clip names (segment ids), parallel to `clips`. */
  clipNames: readonly string[];
  /** Aligned words file the proof reads. */
  wordsPath: string;
  /** Silence threshold in dB; defaults to the preset floor. */
  silenceDb?: number | undefined;
  /** Minimum silence duration in seconds; defaults to the preset value. */
  silenceMinSeconds?: number | undefined;
  /** Timeline rate the clip frames are counted at. */
  rate: Rate;
  /** True when the clips carry audio to measure levels on. */
  hasAudio: boolean;
  /** Cancellation signal for the measurements. */
  signal: AbortSignal;
  /** Probed duration in seconds per distinct source path. */
  durationsByPath: ReadonlyMap<string, number>;
}

/**
 * Spells one edge-proof failure in plain words for its finding.
 *
 * @param violation - The first violation the proof found.
 * @returns One sentence naming what crossed the join.
 */
function edgeViolationMessage(violation: EdgeViolation): string {
  const sideText = violation.side === 'in' ? 'in' : 'out';
  const edgeText = `${String(Number(violation.edgeSeconds.toFixed(6)))} s`;
  switch (violation.reason) {
    case 'word-across-join':
      return `Segment "${violation.segmentId}" ${sideText} edge at ${edgeText} cuts through the spoken word "${violation.wordText ?? ''}", so a word outside the take crosses the join.`;
    case 'clipped-onset':
      return `Segment "${violation.segmentId}" in edge at ${edgeText} lands inside sounding speech, so the first word onset is clipped.`;
    case 'clipped-tail':
      return `Segment "${violation.segmentId}" out edge at ${edgeText} lands inside sounding speech, so the last word tail is clipped.`;
    case 'burst-across-join':
      return `Segment "${violation.segmentId}" ${sideText} edge at ${edgeText} lets a breath, click or other burst sound across the join.`;
    case 'edges-cross':
      return `Segment "${violation.segmentId}" edges cross at ${edgeText}.`;
  }
}

/**
 * Proves every timeline clip edge against measured silence before
 * assembly (task P4.03): each distinct source is measured once for
 * silence and 20 ms level windows on its raw audio, the aligned
 * words bound the takes, and
 * the first violating edge refuses `CR-E3301` carrying the RMS
 * level trace around that edge from {@link measureEdgeTrace}, the
 * kit's hand-check row, so the operator sees the sound at the join.
 * The one `wordsPath` times one source only, so a timeline cutting
 * from more than one source file refuses `CR-E3003` instead of
 * proving the other sources against words that never sounded there.
 *
 * @param options - Clips, words path, measurement settings and signal.
 * @throws {CutroomError} `CR-E3301` naming the first bad edge;
 *   `CR-E3003` when the clips span more than one source or the
 *   words file cannot be read as a words document; the measurement
 *   codes when ffmpeg fails.
 */
async function proveTimelineEdges(options: ProveTimelineEdgesOptions): Promise<void> {
  const sourcePaths = [...new Set(options.clips.map((clip) => clip.sourcePath))];
  if (sourcePaths.length > 1) {
    throw cutReelFailure(
      'CR-E3003',
      `The edge proof cannot prove a timeline cutting from ${String(sourcePaths.length)} source files (${sourcePaths.join(', ')}) against one aligned words file.`,
      'Cut the reel one source at a time with that source\u2019s own words file so every edge is proved against words from its own file.',
      { sources: sourcePaths, reason: 'edge-proof-multiple-sources' },
    );
  }
  let wordsDocument: z.infer<typeof CutReelWordsDocumentSchema>;
  try {
    wordsDocument = CutReelWordsDocumentSchema.parse(
      JSON.parse(await readFile(options.wordsPath, 'utf8')) as unknown,
    );
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3003', {
        message: `Could not read the aligned words file as a words document: ${options.wordsPath}.`,
        hint: 'Wire the words.json asset the align node wrote (a flat word list with text, start and end seconds), then run again.',
        data: { path: options.wordsPath, reason: 'words-unreadable' },
      }),
      { cause: error },
    );
  }
  const words = wordsDocument.words.map((word) => ({
    text: word.text,
    startSeconds: word.start,
    endSeconds: word.end,
  }));
  const measurements = new Map<string, EdgeSourceMeasurement>();
  for (const clip of options.clips) {
    if (measurements.has(clip.sourcePath)) {
      continue;
    }
    const durationSeconds = options.durationsByPath.get(clip.sourcePath);
    if (durationSeconds === undefined) {
      throw cutReelFailure(
        'CR-E3003',
        `Timeline segment source ${clip.sourcePath} carries no probed duration for the edge proof.`,
        'Probe the cut sources again so every segment source has a duration, then run again.',
        { path: clip.sourcePath, reason: 'edge-proof-no-duration' },
      );
    }
    const silenceReport = await measureSilences(clip.sourcePath, {
      noiseDb: options.silenceDb ?? DEFAULT_SILENCE_NOISE_DB,
      minDurationSeconds: options.silenceMinSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
      signal: options.signal,
    });
    // The 20 ms level windows ride along when the source carries
    // audio, so the proof measures word intervals and decays at
    // kit resolution instead of the 0.12 s silencedetect spans
    // (fix round: those spans merge back-to-back takes).
    const levelWindowsDb = options.hasAudio
      ? await measureLevelWindowsDb(clip.sourcePath, { signal: options.signal })
      : undefined;
    measurements.set(clip.sourcePath, {
      silences: silenceReport.spans,
      words,
      durationSeconds,
      ...(levelWindowsDb === undefined ? {} : { levelWindowsDb }),
    });
  }
  const edges: EdgeCheckSegment[] = options.clips.map((clip, clipIndex) => ({
    id: options.clipNames[clipIndex] ?? '',
    sourcePath: clip.sourcePath,
    inSeconds: frameToSeconds(toFrame(clip.startFrame), options.rate),
    outSeconds: frameToSeconds(toFrame(clip.endFrame), options.rate),
  }));
  const [firstViolation] = checkEdgeSilence(edges, measurements);
  if (firstViolation === undefined) {
    return;
  }
  const trace = await measureEdgeTrace(
    firstViolation.sourcePath,
    firstViolation.edgeSeconds,
    firstViolation.side,
    { signal: options.signal },
  );
  throw new CutroomError(
    finding(EDGE_SILENCE_CODE, {
      message: edgeViolationMessage(firstViolation),
      location: {
        file: firstViolation.sourcePath,
        seconds: firstViolation.edgeSeconds,
        node: firstViolation.segmentId,
      },
      data: {
        segment: firstViolation.segmentId,
        side: firstViolation.side,
        reason: firstViolation.reason,
        edgeSeconds: firstViolation.edgeSeconds,
        sourcePath: firstViolation.sourcePath,
        trace,
        ...(firstViolation.wordText === undefined ? {} : { wordText: firstViolation.wordText }),
      },
    }),
  );
}

/**
 * Creates the `cut-reel` node kind.
 *
 * @returns The cut-reel node kind.
 */
export function createCutReelNode(): NodeKind<CutReelParams, { video: 'video' }> {
  return {
    kind: 'cut-reel',
    version: CUT_REEL_NODE_VERSION,
    params: CutReelParamsSchema,
    inputs: { timeline: 'timeline' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: CUT_REEL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    // The aligned words are named only by the `wordsPath` param, so
    // their content hash joins the cache key through this
    // declaration: re-aligned words at the same path must miss the
    // cache and re-run the edge proof, never reuse a reel proved
    // against the old words.
    paramFilePaths: (params: unknown): string[] => {
      if (typeof params !== 'object' || params === null) {
        return [];
      }
      const wordsPath: unknown = (params as { wordsPath?: unknown }).wordsPath;
      return typeof wordsPath === 'string' && wordsPath !== '' ? [wordsPath] : [];
    },
    async execute(ctx: NodeContext<CutReelParams>): Promise<Record<'video', Asset>> {
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw cutReelFailure(
          'CR-E2001',
          'The cut-reel node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the cut-reel node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw cutReelFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          { reason: 'timeline-rate-mismatch', timelineRate: timeline.rate, expectedRate: rate },
        );
      }
      const clips: CutReelClip[] = [];
      const clipNames: string[] = [];
      for (const span of timelineVideoSpans(timeline)) {
        if (span.sourceStartFrame === undefined || span.sourceEndFrame === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline carries a gap at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)}, which the cut reel cannot assemble.`,
            'Run the cut plan again so the measured timeline has one segment per planned segment with no gaps.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-gap',
            },
          );
        }
        if (span.sourcePath === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline segment "${span.name ?? ''}" carries no source file to trim from.`,
            'Wire the timeline the cut-plan node wrote, whose segments name their source files.',
            { segmentId: span.name ?? '', reason: 'timeline-missing-source-path' },
          );
        }
        clips.push({
          sourcePath: span.sourcePath,
          startFrame: span.sourceStartFrame,
          endFrame: span.sourceEndFrame,
        });
        clipNames.push(span.name ?? '');
      }
      // The compiler emits the planned segment ids (fix round, finding
      // 13): validate them against the measured clip names instead of
      // declaring a param nothing reads, so a hand-built plan pairing
      // the wrong segments with this timeline refuses before assembly.
      if (ctx.params.segments !== undefined) {
        const plannedSegments = ctx.params.segments;
        const segmentsMatch =
          plannedSegments.length === clipNames.length &&
          plannedSegments.every((segmentId, index) => segmentId === clipNames[index]);
        if (!segmentsMatch) {
          throw cutReelFailure(
            'CR-E3003',
            `Planned segments ${plannedSegments.join(', ')} do not match the measured timeline segments ${clipNames.join(', ')}.`,
            'Wire the cut-plan timeline asset for the planned segments, or rebuild the plan from the edit.',
            {
              plannedSegments,
              timelineSegments: clipNames,
              reason: 'segments-timeline-mismatch',
            },
          );
        }
      }
      if (clips.length === 0) {
        throw cutReelFailure(
          'CR-E3003',
          'The measured timeline carries no segments to assemble.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // The generated segments list is rendered before any assembly
      // work, so an unspellable id or crossing edge refuses in the
      // same early pass as the other timeline shape errors; the
      // text is written only after the reel itself is assembled.
      let segmentsText: string | undefined;
      if (ctx.params.segmentsPath !== undefined) {
        const segmentRows: CutReelSegmentRow[] = [];
        for (const [clipIndex, clip] of clips.entries()) {
          const segmentId = clipNames[clipIndex] ?? '';
          // A missing entry refuses instead of defaulting to one
          // source: a multi-source edit would otherwise write
          // segments.yaml naming footage the segment never cuts from.
          const segmentSource = ctx.params.segmentSources?.[segmentId];
          if (segmentSource === undefined) {
            throw cutReelFailure(
              'CR-E3003',
              `Segment "${segmentId}" has no source named in segmentSources for the generated segments file.`,
              `Name the footage source of segment "${segmentId}" in segmentSources, then run again.`,
              { segment: segmentId, reason: 'segment-source-missing' },
            );
          }
          segmentRows.push({
            id: segmentId,
            source: segmentSource,
            inSeconds: frameToSeconds(toFrame(clip.startFrame), rate),
            outSeconds: frameToSeconds(toFrame(clip.endFrame), rate),
          });
        }
        segmentsText = renderSegmentsYaml(segmentRows);
      }

      // Probe each distinct source once: the first clip's displayed
      // size is the canvas, every source must run at the timeline
      // rate, and audio presence must agree across sources.
      interface SourceFacts {
        width: number;
        height: number;
        hasAudio: boolean;
        durationSeconds: number;
      }

      const factsByPath = new Map<string, SourceFacts>();
      for (const clip of clips) {
        if (factsByPath.has(clip.sourcePath)) {
          continue;
        }
        const probe = await probeMedia(clip.sourcePath, { signal: ctx.signal });
        for (const item of probe.findings) {
          ctx.findings.add(item);
        }
        const size = displayedSize(probe.width, probe.height, probe.rotation);
        if (probe.video === null || probe.frameRate === null || size === null) {
          throw cutReelFailure(
            'CR-E3002',
            `Media file has no usable video stream to cut from: ${clip.sourcePath}.`,
            'Check that the source file is a complete media file, or re-export it and try again.',
            { path: clip.sourcePath, reason: 'no-video-stream' },
          );
        }
        if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
          throw cutReelFailure(
            'CR-E3002',
            `Source frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${clip.sourcePath}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
            'Cut from sources at the preset frame rate, or set the preset rate to the source rate.',
            {
              path: clip.sourcePath,
              reason: 'frame-rate-mismatch',
              actualRate: probe.frameRate,
              expectedRate: rate,
            },
          );
        }
        factsByPath.set(clip.sourcePath, {
          width: size.width,
          height: size.height,
          hasAudio: probe.audio !== null,
          // The edge proof measures durations in seconds; the frame
          // count converts at the source rate (already matched to
          // the timeline rate above), never at the timeline rate.
          durationSeconds:
            probe.durationSeconds ?? frameToSeconds(probe.durationFrames, probe.frameRate),
        });
      }
      const firstClip = clips[0];
      const canvas = firstClip === undefined ? undefined : factsByPath.get(firstClip.sourcePath);
      if (canvas === undefined) {
        throw cutReelFailure(
          'CR-E3003',
          'The measured timeline carries no segments to assemble.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // Mixed displayed sizes refuse (fix round, finding 8): scaling a
      // differently sized source onto the first clip's canvas silently
      // distorts it whenever the aspects differ, and the cut plan never
      // measured a canvas change.
      const displayedSizes = [
        ...new Set(
          [...factsByPath.values()].map(
            (facts) => `${String(facts.width)}x${String(facts.height)}`,
          ),
        ),
      ];
      if (displayedSizes.length > 1) {
        throw cutReelFailure(
          'CR-E3003',
          `Cut sources have mixed displayed sizes (${displayedSizes.join(', ')}), which the reel cannot assemble on one canvas.`,
          'Cut from sources that share one displayed size, or split the edit so each run cuts from one size.',
          { displayedSizes, reason: 'mixed-source-sizes' },
        );
      }
      const audioPresence = new Set([...factsByPath.values()].map((facts) => facts.hasAudio));
      if (audioPresence.size !== 1) {
        throw cutReelFailure(
          'CR-E3003',
          'Cut sources disagree on audio presence, so the reel cannot keep one audio stream.',
          'Trim sources that all carry audio, or all carry none, then run again.',
          { reason: 'mixed-audio-presence' },
        );
      }
      const hasAudio = canvas.hasAudio;
      const expectedFrames = clips.reduce(
        (total, clip) => total + (clip.endFrame - clip.startFrame),
        0,
      );

      // The measured-edge proof runs before any assembly work, so
      // a clipped onset refuses while the run has spent nothing on
      // trims (constitution C4 fail-early).
      if (ctx.params.wordsPath !== undefined) {
        await proveTimelineEdges({
          clips,
          clipNames,
          wordsPath: ctx.params.wordsPath,
          silenceDb: ctx.params.silenceDb,
          silenceMinSeconds: ctx.params.silenceMinSeconds,
          rate,
          hasAudio,
          signal: ctx.signal,
          durationsByPath: new Map(
            [...factsByPath].map(([sourcePath, facts]) => [sourcePath, facts.durationSeconds]),
          ),
        });
      }

      const outputPath = join(ctx.tmpDir, 'cut-reel.mp4');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // One ffmpeg invocation per clip, in timeline order: each opens
        // exactly one input, so concurrent decoding never exceeds the
        // declared single 4K decoder however many sources the timeline
        // cuts from (fix round, finding 8).
        const clipPaths: string[] = [];
        const audioClipPaths: string[] = [];
        for (const [clipIndex, clip] of clips.entries()) {
          const clipPath = join(ctx.tmpDir, `clip-${String(clipIndex).padStart(4, '0')}.mp4`);
          // Video-only intermediates on the frame grid: audio rides
          // separate WAV intermediates (below), so no AAC priming can
          // shift a clip's onset at the join.
          await run(
            'ffmpeg',
            buildCutReelClipArgs({
              clip,
              canvasWidth: canvas.width,
              canvasHeight: canvas.height,
              rate,
              hasAudio: false,
              outputPath: clipPath,
            }),
            { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
          );
          clipPaths.push(clipPath);
          if (hasAudio) {
            const audioClipPath = join(
              ctx.tmpDir,
              `clip-${String(clipIndex).padStart(4, '0')}.wav`,
            );
            await run(
              'ffmpeg',
              buildCutReelAudioArgs({
                clip,
                rate,
                outputPath: audioClipPath,
                joinFadeSeconds: ctx.params.joinFadeSeconds ?? JOIN_FADE_SECONDS,
              }),
              {
                memoryMb: CUT_REEL_MEMORY_MB,
                signal: ctx.signal,
              },
            );
            audioClipPaths.push(audioClipPath);
          }
        }
        // Join by stream copy through the concat demuxer: the joins
        // decode nothing, and every intermediate shares encoder
        // parameters, so each copy is a plain packet splice on the
        // frame grid (video) and the sample grid (audio).
        const writeConcatList = async (
          listName: string,
          paths: readonly string[],
        ): Promise<string> => {
          const listPath = join(ctx.tmpDir, listName);
          const listText = paths
            .map((clipPath) => `file '${clipPath.replaceAll("'", "'\\''")}'`)
            .join('\n');
          await writeFile(listPath, `${listText}\n`, 'utf8');
          return listPath;
        };
        const joinedVideoPath = join(ctx.tmpDir, 'joined-video.mp4');
        const videoListPath = await writeConcatList('concat-list.txt', clipPaths);
        await run(
          'ffmpeg',
          buildCutReelConcatArgs({
            listPath: videoListPath,
            hasAudio: false,
            outputPath: joinedVideoPath,
          }),
          { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
        );
        let joinedAudioPath: string | undefined;
        if (hasAudio) {
          joinedAudioPath = join(ctx.tmpDir, 'joined-audio.wav');
          const audioListPath = await writeConcatList('concat-audio-list.txt', audioClipPaths);
          await run(
            'ffmpeg',
            buildCutReelConcatArgs({
              listPath: audioListPath,
              hasAudio: true,
              outputPath: joinedAudioPath,
            }),
            { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
          );
        }
        // One AAC encode over the spliced WAV at the final mux.
        await run(
          'ffmpeg',
          buildCutReelFinalMuxArgs({
            videoPath: joinedVideoPath,
            ...(joinedAudioPath === undefined ? {} : { audioPath: joinedAudioPath }),
            outputPath: tempPath,
          }),
          { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        if (Number(outputProbe.durationFrames) !== expectedFrames) {
          throw cutReelFailure(
            'CR-E3101',
            `Cut reel has ${String(Number(outputProbe.durationFrames))} frames, not the measured ${String(expectedFrames)}.`,
            'Check the source files against the measured timeline, then run again.',
            {
              expectedFrames,
              actualFrames: Number(outputProbe.durationFrames),
              reason: 'frame-count-mismatch',
            },
          );
        }
        await rename(tempPath, outputPath);
        // The generated segments list lands only after the reel
        // assembles, written through a temp sibling and renamed so
        // a failed write never leaves a half-written segments file
        // that `edit.yaml` could reference.
        if (segmentsText !== undefined && ctx.params.segmentsPath !== undefined) {
          const segmentsPath = ctx.params.segmentsPath;
          const segmentsTempPath = tempSiblingPath(segmentsPath);
          try {
            await mkdir(dirname(segmentsPath), { recursive: true });
            await writeFile(segmentsTempPath, segmentsText, 'utf8');
            await rename(segmentsTempPath, segmentsPath);
          } catch (error) {
            await rm(segmentsTempPath, { force: true }).catch(() => undefined);
            throw new CutroomError(
              finding('CR-E4303', {
                message: `Could not write the generated segments file: ${segmentsPath}.`,
                hint: 'Check that the segments directory exists, is writable and has enough free space.',
                location: { file: segmentsPath },
                data: { outputPath: segmentsPath },
              }),
              { cause: error },
            );
          }
        }
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the cut-reel output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }

      let hash: { sha256: string; bytes: number };
      try {
        hash = await hashFileSha256(outputPath);
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished cut-reel output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Assembled cut reel of ${String(clips.length)} segment(s), ${String(expectedFrames)} frames.`,
      );
      return {
        video: {
          key: hash.sha256,
          type: 'video',
          path: outputPath,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy: {
            node: 'cut-reel',
            kind: 'cut-reel',
            kindVersion: CUT_REEL_NODE_VERSION,
            inputs: [timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `cut-reel` node kind: the shared instance planners and
 * executors register.
 */
export const cutReelNode: NodeKind<CutReelParams, { video: 'video' }> = createCutReelNode();
