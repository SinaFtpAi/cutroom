import { CutwrightError, finding } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { checkEdgeSilence, planChoiceEdges } from '@cutwright/media';
import type { EdgeCheckSegment, EdgeSourceMeasurement, EdgeViolation } from '@cutwright/media';
import { z } from 'zod';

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
export const CUT_REEL_VIDEO_CRF = 12;

/** Version of this node kind; bumped when its output can change. */
export const CUT_REEL_NODE_VERSION = '3' as const;

/** Audio sample rate every clip intermediate and the final share. */
export const CUT_REEL_AUDIO_SAMPLE_RATE = 48_000;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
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
export const SEGMENT_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Formats one segment time for `segments.yaml` at microsecond
 * precision without float noise or trailing zeros.
 *
 * @param seconds - Time in source seconds.
 * @returns The compact decimal spelling.
 */
export function segmentsYamlSeconds(seconds: number): string {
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
 * @throws {CutwrightError} `CR-E3003` for a token an id cannot spell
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
 * @throws {CutwrightError} `CR-E3003` when a kept choice has no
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
export function cutReelFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}
