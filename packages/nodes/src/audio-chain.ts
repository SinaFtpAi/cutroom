import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  CutroomError,
  finding,
  flatten,
  frameToSeconds,
  rangeOf,
  toFrame,
  validateTimeline,
} from '@cutroom/core';
import type {
  Asset,
  Frame,
  NodeContext,
  NodeKind,
  Rate,
  Stack,
  Timeline,
  Track,
} from '@cutroom/core';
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
  parseLoudnormMeasurement,
  probeMedia,
  run,
} from '@cutroom/media';
import type { LoudnormMeasurement, MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

// Re-exported so `@cutroom/nodes` consumers keep one import path; the
// parser home is beside the loudnorm builders in `@cutroom/media`
// (task P3.08 review, finding 11).
export { parseLoudnormMeasurement };

/**
 * The `audio-chain` node kind (task P3.08): the story audio finish that
 * runs after the overlay. Every shot of the timeline is trimmed from the
 * input audio, highpassed at 80 Hz, faded in over 0.02 s and out over
 * 0.04 s (the Siavash story build.py shot chain), and the faded branches
 * are concatenated back into one stream in shot order. An optional
 * limiter (the preset master ceiling) guards the concat, and the whole
 * stream is then mastered with two-pass `loudnorm`: a measurement pass
 * (`print_format=json`) reads the integrated loudness, true peak, LRA
 * and threshold from ffmpeg's stderr report, and the apply pass bakes
 * those measured values into the second loudnorm filter, so the output
 * lands on the preset master instead of guessing one gain.
 *
 * Inputs and outputs: the node takes the overlaid video and returns a
 * video carrying the chained audio. The picture stream is copied
 * untouched (`-c:v copy`); only the audio is decoded, so no second 4K
 * picture decode happens here (constitution C9). The audio is written
 * as float PCM in a MOV intermediate that the final encode re-encodes
 * to AAC. Shots tile the input exactly (the punch rule): a gap would
 * drop audio and an overlap would repeat it, and neither may pass
 * silently. When no shots are declared, the whole input is one shot, so
 * the chain fades only the head and tail.
 *
 * Measured spans (task P3.08 fix round, finding 3): when the
 * `timeline` input is wired, shot spans are recomputed from the
 * measured cut-plan timeline by {@link deriveAudioShotsFromTimeline}
 * - measured segment edges supersede the declared edit spans, so a
 * declared tiling that no longer matches the measured input never
 * reaches the tiling refusal. Derivation places children with the
 * core timeline placement and refuses a measured timeline whose
 * rate disagrees with the run rate (task P3.08 review round 2,
 * finding 6). The `timeline` port follows the punch
 * head-track precedent: core requires every declared input wired, so
 * direct callers that wire no timeline keep the params `shots`
 * fallback instead of an optional port the graph cannot spell.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, measure, apply, verify and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 */

/**
 * Memory cap for one audio-chain run, in megabytes: decoding one audio
 * stream, splitting it across shot branches and running two loudnorm
 * passes must fit inside it. The picture is stream-copied, never decoded.
 */
export const AUDIO_CHAIN_MEMORY_MB = 1024;

/**
 * Story voice highpass cutoff in hertz (task P3.08): the Siavash story
 * audio chain runs `highpass=f=80` on every shot. This is the voice
 * chain cutoff, not the preset music-bed highpass, so it lives here as
 * the node default rather than in `sound.bed.highpass_hz`.
 */
export const STORY_AUDIO_HIGHPASS_HZ = 80;

/**
 * Per-shot fade-in duration in seconds (task P3.08; the build.py
 * `afade=t=in:d=0.02` of every story shot).
 */
export const STORY_FADE_IN_SECONDS = 0.02;

/**
 * Per-shot fade-out duration in seconds (task P3.08; the build.py
 * `afade=t=out:d=0.04` ending every story shot).
 */
export const STORY_FADE_OUT_SECONDS = 0.04;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const AUDIO_CHAIN_NODE_VERSION = '3' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * One shot of the audio chain: the frame span it covers in the input
 * (`endFrame` exclusive). Shots must tile the input without gaps.
 */
export const AudioChainShotParamsSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
});

/**
 * Parsed params of one audio-chain shot.
 */
export type AudioChainShotParams = z.infer<typeof AudioChainShotParamsSchema>;

/**
 * One declared camera shot of the blueprint the compiler emits: the
 * segment it belongs to and its start frame in SOURCE time. The node
 * maps it onto the measured timeline (see
 * {@link deriveAudioShotsFromTimeline}); it is never a timeline span
 * itself, because measured segment edges move every span boundary.
 */
export const AudioChainDeclaredShotSchema = z.strictObject({
  segmentId: z.string().min(1),
  startFrame: z.number().int().nonnegative(),
});

/**
 * Parsed params of one declared audio-chain shot.
 */
export type AudioChainDeclaredShotParams = z.infer<typeof AudioChainDeclaredShotSchema>;

/**
 * Loudness master of the chain: the integrated loudness (LUFS), true
 * peak ceiling (dBTP) and loudness range (LU) two-pass loudnorm lands
 * on. The defaults spell the Studio master (-14 LUFS, -1.5 dBTP, LRA
 * 11) that the preset `sound.master` also carries; the compiler always
 * emits the preset values. The LUFS and true-peak bounds are the
 * exported `@cutroom/core` constants the compiler validates preset
 * masters against, imported here so node schema and compiler share
 * one spelling instead of two literals that can drift (task P3.08
 * review round 2, finding 9).
 */
const LoudnessParamsSchema = z.strictObject({
  integratedLufs: z.number().min(AUDIO_CHAIN_MIN_LUFS).max(AUDIO_CHAIN_MAX_LUFS).default(-14),
  truePeakDb: z
    .number()
    .min(AUDIO_CHAIN_MIN_TRUE_PEAK_DB)
    .max(AUDIO_CHAIN_MAX_TRUE_PEAK_DB)
    .default(-1.5),
  loudnessRange: z.number().min(1).max(50).default(11),
});

/**
 * Preset limiter of the chain: the linear output ceiling (0.89 in the
 * base preset master) with optional attack and release in milliseconds.
 * Auto-level stays disabled, the Studio `mix.py` form, so the limiter
 * only ceilings peaks and never pumps the level before loudnorm.
 */
const LimiterParamsSchema = z.strictObject({
  // Bounds imported from `@cutroom/core` for the same single-source
  // reason as the loudness bounds above (finding 9).
  limit: z.number().min(AUDIO_CHAIN_MIN_LIMITER).max(AUDIO_CHAIN_MAX_LIMITER).default(0.89),
  attack: z.number().min(0.1).max(80).optional(),
  release: z.number().min(1).max(8000).optional(),
});

/**
 * Params of the `audio-chain` node kind. Timing spans are frames
 * (constitution C3); the fade durations stay in seconds because they
 * are ffmpeg `afade` durations from the story build (0.02 s is below
 * one frame at 30 fps, so a frame count could not spell them).
 */
export const AudioChainParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  highpassHz: z.number().nonnegative().default(STORY_AUDIO_HIGHPASS_HZ),
  fadeInSeconds: z.number().positive().default(STORY_FADE_IN_SECONDS),
  fadeOutSeconds: z.number().positive().default(STORY_FADE_OUT_SECONDS),
  loudness: LoudnessParamsSchema.default({
    integratedLufs: -14,
    truePeakDb: -1.5,
    loudnessRange: 11,
  }),
  limiter: LimiterParamsSchema.optional(),
  shots: z.array(AudioChainShotParamsSchema).min(1).optional(),
  // The declared camera-shot blueprint (source frames per segment):
  // with the measured timeline wired, spans derive from it and
  // measured edges win over any declared `shots` tiling.
  declaredShots: z.array(AudioChainDeclaredShotSchema).optional(),
});

/**
 * Parsed params of the `audio-chain` node kind.
 */
export type AudioChainParams = z.infer<typeof AudioChainParamsSchema>;

/**
 * Options for {@link buildAudioChainArgs}.
 */
export interface BuildAudioChainArgsOptions {
  /** Source media file to chain (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed audio-chain params. */
  params: AudioChainParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: Frame;
  /** Timeline frame rate; shot frame spans convert through it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
  /** First-pass loudnorm measurement the apply pass bakes in. */
  measurement: LoudnormMeasurement;
}

/**
 * Options for {@link buildAudioChainMeasureArgs}.
 */
export interface BuildAudioChainMeasureArgsOptions {
  /** Source media file to measure (probed before anything is spawned). */
  inputPath: string;
  /** Parsed audio-chain params. */
  params: AudioChainParams;
  /** Exact number of frames the input holds (validates the shot tiling). */
  frameCount: Frame;
  /** Timeline frame rate; shot frame spans convert through it. */
  frameRate: Rate;
}

/**
 * Builds a registered error for one audio-chain failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function audioChainFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * One span of the measured timeline's video track, in timeline
 * frames: a named media clip carries its source range, while a gap
 * carries only its timeline span (it still needs fades to tile).
 */
export interface TimelineSpan {
  /** Clip name (the segment id), absent for a gap. */
  name?: string;
  /** First timeline frame of the span. */
  timelineStartFrame: number;
  /** End timeline frame of the span (exclusive). */
  timelineEndFrame: number;
  /** Source start frame of a media clip. */
  sourceStartFrame?: number;
  /** Source end frame of a media clip (exclusive). */
  sourceEndFrame?: number;
  /** Source file path of a media clip, when the timeline carries it. */
  sourcePath?: string;
}

/**
 * Flattens the first enabled Video track of a timeline into spans in
 * play order (also consumed by the `captions` node, task P3.09, so
 * both nodes place measured clips with one placement semantics),
 * placing every child with the core timeline placement
 * (`flatten` + `rangeOf` in `@cutroom/core`) instead of re-deriving
 * positions here (task P3.08 review round 2, finding 6): one
 * placement semantics means a disabled clip still occupies its range,
 * a transition straddles the cut without advancing the cursor, an
 * adjustment clip occupies frames between media clips, and a stack
 * nested inside the track plays its tracks in sequence. Media clips
 * carry their segment name and source range; every other child
 * (gap, adjustment clip) still occupies its span so the shots tile
 * the measured timeline exactly. The cut-plan node writes one flat
 * Video track, so the general path costs nothing there and stays
 * correct for hand-built timelines.
 *
 * @param timeline - Measured timeline document.
 * @returns Spans in timeline order, empty when no Video track exists.
 */
export function timelineVideoSpans(timeline: Timeline): TimelineSpan[] {
  const findVideoTrack = (node: Stack): Track | undefined => {
    for (const child of node.children) {
      if (child.type === 'Track' && child.kind === 'Video' && child.enabled) {
        return child;
      }
      if (child.type === 'Stack') {
        const nested = findVideoTrack(child);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  };
  const videoTrack = findVideoTrack(timeline.tracks);
  if (videoTrack === undefined) {
    return [];
  }
  // Core placement is the single source of track positions: flatten
  // turns nested stacks sequential, and `rangeOf` places each child
  // (transitions excluded below because they straddle a cut instead
  // of occupying sequential time).
  const flattened = flatten(videoTrack);
  const spans: TimelineSpan[] = [];
  for (const child of flattened.children) {
    if (child.type === 'Transition') {
      continue;
    }
    const placed = rangeOf(flattened, child);
    if (child.type === 'Clip' && child.kind === 'media') {
      spans.push({
        name: child.name,
        timelineStartFrame: Number(placed.start),
        timelineEndFrame: Number(placed.end),
        sourceStartFrame: Number(child.sourceRange.start),
        sourceEndFrame: Number(child.sourceRange.end),
        ...(child.sourcePath === undefined ? {} : { sourcePath: child.sourcePath }),
      });
    } else {
      spans.push({
        timelineStartFrame: Number(placed.start),
        timelineEndFrame: Number(placed.end),
      });
    }
  }
  return spans;
}

/**
 * Recomputes audio shot spans from a measured timeline (task P3.08
 * fix round, finding 3): each measured clip starts a span, and every
 * declared camera shot strictly inside its clip's measured source
 * range starts another at the measured offset. Declared shots at or
 * outside the measured edges collapse into the clip span - measured
 * edges supersede declared ones, exactly as the compiler's declared
 * tiling collapsed shots outside trimmed segments. The result tiles
 * the measured timeline from frame 0; the builders' tiling check
 * then proves it against the probed input frame count.
 *
 * @param timeline - Measured cut-plan timeline document.
 * @param declaredShots - Declared camera shots in source frames.
 * @param expectedRate - Run rate the spans must be read at; a timeline
 *   written at another rate refuses instead of deriving spans that
 *   would put every fade at the wrong audio time (finding 6).
 * @returns Shot spans tiling the measured timeline.
 * @throws {CutroomError} CR-E3003 when the timeline has no video
 *   clips, a declared shot names a segment the timeline lacks, or the
 *   timeline rate disagrees with `expectedRate`.
 */
export function deriveAudioShotsFromTimeline(
  timeline: Timeline,
  declaredShots: readonly AudioChainDeclaredShotParams[],
  expectedRate?: Rate,
): AudioChainShotParams[] {
  // Cross-multiplication compares speeds, so an unreduced spelling
  // such as 60/2 still matches a 30/1 run rate.
  if (
    expectedRate !== undefined &&
    timeline.rate.num * expectedRate.den !== expectedRate.num * timeline.rate.den
  ) {
    throw audioChainFailure(
      'CR-E3003',
      `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(expectedRate.num)}/${String(expectedRate.den)} fps.`,
      'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
      {
        reason: 'timeline-rate-mismatch',
        timelineRate: timeline.rate,
        expectedRate,
      },
    );
  }
  const spans = timelineVideoSpans(timeline);
  const clipNames = new Set(spans.flatMap((span) => (span.name === undefined ? [] : [span.name])));
  if (clipNames.size === 0) {
    throw audioChainFailure(
      'CR-E3003',
      'The measured timeline carries no video segments to derive audio shots from.',
      'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
      { reason: 'timeline-no-clips' },
    );
  }
  for (const declaredShot of declaredShots) {
    if (!clipNames.has(declaredShot.segmentId)) {
      throw audioChainFailure(
        'CR-E3003',
        `Declared audio shot names segment "${declaredShot.segmentId}", which the measured timeline has no segment for.`,
        'Declare shots only for segments in the edit, so the measured timeline carries their segments.',
        { segmentId: declaredShot.segmentId, reason: 'timeline-unknown-segment' },
      );
    }
  }
  const shots: AudioChainShotParams[] = [];
  for (const span of spans) {
    const boundaries = [span.timelineStartFrame];
    const { name: spanName, sourceStartFrame, sourceEndFrame } = span;
    if (spanName !== undefined && sourceStartFrame !== undefined && sourceEndFrame !== undefined) {
      const innerBoundaries = declaredShots
        .filter(
          (declaredShot) =>
            declaredShot.segmentId === spanName &&
            declaredShot.startFrame > sourceStartFrame &&
            declaredShot.startFrame < sourceEndFrame,
        )
        .map(
          (declaredShot) => span.timelineStartFrame + (declaredShot.startFrame - sourceStartFrame),
        )
        .sort((first, second) => first - second);
      for (const boundary of innerBoundaries) {
        if (boundary > (boundaries.at(-1) ?? span.timelineStartFrame)) {
          boundaries.push(boundary);
        }
      }
    }
    boundaries.push(span.timelineEndFrame);
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startFrame = boundaries[boundaryIndex] ?? span.timelineStartFrame;
      const endFrame = boundaries[boundaryIndex + 1] ?? span.timelineEndFrame;
      if (endFrame > startFrame) {
        shots.push({ startFrame, endFrame });
      }
    }
  }
  return shots;
}

/**
 * Reads and validates the measured timeline asset wired to the
 * `timeline` input: the file boundary is parsed as JSON and checked
 * with the core timeline validator, so a foreign or corrupt document
 * refuses here instead of deriving spans from a guessed shape.
 *
 * @param path - Timeline asset path.
 * @returns The validated timeline document.
 * @throws {CutroomError} CR-E4303 when the file cannot be read;
 *   CR-E3003 when it is not valid JSON or fails timeline validation.
 */
export async function readMeasuredTimeline(path: string): Promise<Timeline> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the measured timeline file: ${path}.`,
        hint: 'Check that the timeline asset exists and is readable, then run again.',
        location: { file: path },
        data: { path, reason: 'timeline-unreadable' },
      }),
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    // Keep the parse failure as the cause, like the read-error path
    // above, so a `--debug` run shows why the document did not parse
    // (task P3.08 review round 2, finding 12).
    throw new CutroomError(
      finding('CR-E3003', {
        message: `Measured timeline file is not valid JSON: ${path}.`,
        hint: 'Wire the timeline.json asset the cut-plan node wrote, then run again.',
        data: { path, reason: 'timeline-invalid-json' },
      }),
      { cause: error },
    );
  }
  // The core validator is the boundary check for this document: it
  // reports shape and rate problems as findings instead of guessing.
  const timeline = parsedJson as Timeline;
  const validationErrors = validateTimeline(timeline).filter((item) => item.severity === 'error');
  const firstError = validationErrors[0];
  if (firstError !== undefined) {
    throw audioChainFailure(
      'CR-E3003',
      `Measured timeline file is not a valid timeline (${firstError.code}: ${firstError.message}): ${path}.`,
      'Wire the timeline.json asset the cut-plan node wrote, then run again.',
      { path, reason: 'timeline-invalid', code: firstError.code },
    );
  }
  return timeline;
}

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
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
 *   a gap, an overlap, a reversed span or over-long fades.
 */
function resolveShots(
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
function shotBranchChain(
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
function audioGraph(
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
function loudnormTarget(params: AudioChainParams): {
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
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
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
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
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
 * @throws {CutroomError} CR-E3101 when frames or audio disagree.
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

/**
 * Creates the `audio-chain` node kind.
 *
 * @returns The `audio-chain` node kind.
 */
export function createAudioChainNode(): NodeKind<AudioChainParams, { video: 'video' }> {
  return {
    kind: 'audio-chain',
    version: AUDIO_CHAIN_NODE_VERSION,
    params: AudioChainParamsSchema,
    inputs: { video: 'video', timeline: 'timeline' },
    outputs: { video: 'video' },
    // Heavy (constitution C9): two loudnorm decode passes run over the
    // copied stream, so the executor must take the heavy lock for this
    // node like it does for punch and encode-final (finding 5).
    resources: { heavy: true, memoryMb: AUDIO_CHAIN_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<AudioChainParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw audioChainFailure(
          'CR-E2001',
          'The audio-chain node has no video input.',
          'Connect a video asset to the video input of the audio-chain node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.audio === null) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no audio stream to chain: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no measurable timeline to chain audio on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but the shot spans are read
      // in timeline frames: a video probed at another rate would put
      // every fade at the wrong audio time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den
      ) {
        throw audioChainFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }

      // Measured spans win over declared tiling (finding 3): a wired
      // timeline recomputes the shots from measured edges; without
      // one, direct callers keep the params `shots` fallback.
      const timelineInput = ctx.inputs.timeline;
      const effectiveParams: AudioChainParams =
        timelineInput === undefined
          ? ctx.params
          : {
              ...ctx.params,
              shots: deriveAudioShotsFromTimeline(
                await readMeasuredTimeline(timelineInput.path),
                ctx.params.declaredShots ?? [],
                rate,
              ),
            };

      const outputPath = join(ctx.tmpDir, 'audio-chain.mov');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Pass one measures to the null muxer; the report is collected
        // from the stderr callback because the runner returns only a
        // tail of the log.
        const measurementLines: string[] = [];
        await run(
          'ffmpeg',
          buildAudioChainMeasureArgs({
            inputPath: video.path,
            params: effectiveParams,
            frameCount: probe.durationFrames,
            frameRate: rate,
          }),
          {
            memoryMb: AUDIO_CHAIN_MEMORY_MB,
            signal: ctx.signal,
            onStderrLine: (line) => {
              measurementLines.push(line);
            },
          },
        );
        const measurement = parseLoudnormMeasurement(measurementLines);
        await run(
          'ffmpeg',
          buildAudioChainArgs({
            inputPath: video.path,
            outputPath: tempPath,
            params: effectiveParams,
            frameCount: probe.durationFrames,
            frameRate: rate,
            hasVideo: probe.video !== null,
            measurement,
          }),
          { memoryMb: AUDIO_CHAIN_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertAudioChainOutput({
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
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the audio-chain output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished audio-chain output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Chained audio of ${video.path} to ${String(ctx.params.loudness.integratedLufs)} LUFS.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'audio-chain',
            kind: 'audio-chain',
            kindVersion: AUDIO_CHAIN_NODE_VERSION,
            inputs: timelineInput === undefined ? [video.key] : [video.key, timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `audio-chain` node kind: the shared instance planners and
 * executors register.
 */
export const audioChainNode: NodeKind<AudioChainParams, { video: 'video' }> =
  createAudioChainNode();
