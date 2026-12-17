import { CutwrightError } from '../findings.js';
import type { Finding } from '../findings.js';
import { frameRange, toFrame } from '../time.js';
import type { FrameRange, Rate } from '../time.js';

/**
 * Finding code for a transition that does not fit its neighbouring children
 * (task P1.07, `CR-E4101` range): the transition overlaps past a neighbour,
 * sits at a track edge, or follows another transition. Registered by P1.03.
 */
export const TIMELINE_TRANSITION_FIT_CODE = 'CR-E4101' as const;

/**
 * Finding code for a structurally invalid timeline value (task P1.07):
 * an invalid rate, clip range, gap or transition offset, clip kind, or a
 * node of an unknown kind. Registered by P1.03.
 */
export const TIMELINE_INVALID_CODE = 'CR-E4102' as const;

/**
 * Finding code for a timeline operation that cannot be applied (task
 * P1.07): an insert index, trim or split bound outside the child, a child
 * that is not in the track, or splitting or trimming a node directly.
 * Registered by P1.03.
 */
export const TIMELINE_OPERATION_CODE = 'CR-E4103' as const;

/**
 * Every finding code this module throws or reports. P1.03 registers each
 * one in the findings registry and generates its docs page.
 */
export type TimelineFindingCode =
  | typeof TIMELINE_TRANSITION_FIT_CODE
  | typeof TIMELINE_INVALID_CODE
  | typeof TIMELINE_OPERATION_CODE;

/**
 * Builds a timeline finding (constitution C4): what is wrong, the exact
 * fix, and optional machine-readable context in `data`.
 *
 * @param code - One of the `CR-E41xx` timeline codes above.
 * @param message - One sentence, what is wrong, no jargon.
 * @param hint - One sentence, what to do about it.
 * @param data - Optional structured context for tooling.
 * @returns The finding.
 */
export function timelineFinding(
  code: TimelineFindingCode,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  const finding: Finding = { code, severity: 'error', message, hint };
  if (data !== undefined) {
    finding.data = data;
  }
  return finding;
}

/**
 * Builds the throwable form of {@link timelineFinding}: every timeline
 * error path throws only `CutwrightError` carrying a `CR-E41xx` finding.
 *
 * @param code - One of the `CR-E41xx` timeline codes above.
 * @param message - One sentence, what is wrong, no jargon.
 * @param hint - One sentence, what to do about it.
 * @param data - Optional structured context for tooling.
 * @returns The error to throw.
 */
export function timelineError(
  code: TimelineFindingCode,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(timelineFinding(code, message, hint, data));
}

/**
 * What a clip is in Cutwright: a normal `media` clip referencing source
 * footage, or an `adjustment` clip that carries effects over the clips
 * below it and has no media of its own (task P1.07). Adjustment clips are
 * plain clips with `kind: 'adjustment'`.
 */
export type ClipKind = 'media' | 'adjustment';

/**
 * Which kind of media a track carries, using OpenTimelineIO track kind
 * names so the `.otio` writer passes them through unchanged.
 */
export type TrackKind = 'Video' | 'Audio';

/**
 * One clip on a track, OTIO-shaped: a named span of source media. All
 * times are integer frames on the timeline rate (constitution C3):
 * `sourceRange` is the span of the source file the clip uses, end
 * exclusive, and its length is the clip's duration on the timeline.
 */
export interface Clip {
  readonly type: 'Clip';
  readonly name: string;
  readonly kind: ClipKind;
  readonly sourceRange: FrameRange;
  /** Path of the source media relative to the workspace, when the clip has media. */
  readonly sourcePath?: string;
  readonly enabled: boolean;
}

/** Options accepted by {@link createClip} beyond the name and source range. */
export interface CreateClipOptions {
  /** Clip kind; defaults to `'media'`. */
  kind?: ClipKind;
  /** Source media path; omitted clips reference missing media in OTIO. */
  sourcePath?: string;
  /** Whether the clip is enabled; defaults to true. */
  enabled?: boolean;
}

/**
 * One empty span on a track: silence or blank picture for
 * `durationFrames` frames. OTIO gaps carry no media and no source offset.
 */
export interface Gap {
  readonly type: 'Gap';
  readonly name: string;
  readonly durationFrames: number;
  readonly enabled: boolean;
}

/** Options accepted by {@link createGap} beyond the duration. */
export interface CreateGapOptions {
  /** Gap name; defaults to the empty name OTIO uses for gaps. */
  name?: string;
  /** Whether the gap is enabled; defaults to true. */
  enabled?: boolean;
}

/**
 * A transition between two neighbouring track children, OTIO-shaped. It
 * overlaps the previous child by `inOffsetFrames` and the next child by
 * `outOffsetFrames`, so its trimmed range straddles the cut and the track
 * duration subtracts that overlap (see `ops.ts`). `transitionType` is an
 * OTIO transition type name such as `SMPTE_Dissolve`.
 */
export interface Transition {
  readonly type: 'Transition';
  readonly name: string;
  readonly transitionType: string;
  readonly inOffsetFrames: number;
  readonly outOffsetFrames: number;
}

/** A child that can sit on a track, in timeline order. */
export type TrackChild = Clip | Gap | Transition | Stack;

/** A child that can sit in a stack: tracks run in parallel inside a stack. */
export type StackChild = Track | Stack;

/**
 * A named stack of parallel tracks, OTIO-shaped. A stack's duration is
 * the longest child, because its children play at the same time. A stack
 * nested inside a track or another stack is a nested sequence.
 */
export interface Stack {
  readonly type: 'Stack';
  readonly name: string;
  readonly enabled: boolean;
  readonly children: readonly StackChild[];
}

/** Options accepted by {@link createTrack} beyond the name and children. */
export interface CreateTrackOptions {
  /** Track kind; defaults to `'Video'`. */
  kind?: TrackKind;
  /** Whether the track is enabled; defaults to true. */
  enabled?: boolean;
}

/**
 * One track: a sequential list of clips, gaps, transitions and nested
 * stacks. Children play one after another, so track children never
 * overlap except where a transition straddles the cut between neighbours.
 */
export interface Track {
  readonly type: 'Track';
  readonly name: string;
  readonly kind: TrackKind;
  readonly enabled: boolean;
  readonly children: readonly TrackChild[];
}

/**
 * A whole timeline: a named stack of tracks at one rational frame rate.
 * Every frame count inside the timeline is in frames at `rate`.
 */
export interface Timeline {
  readonly type: 'Timeline';
  readonly name: string;
  readonly rate: Rate;
  readonly tracks: Stack;
}

/** Any node of the timeline tree, for helpers such as `duration`. */
export type TimelineNode = Clip | Gap | Transition | Stack | Track | Timeline;

/**
 * Mints a frozen clip, copying the source range so later changes to the
 * caller's range cannot move the clip. Scalar validity (a positive range)
 * is a validation question answered by `validateTimeline`, so an empty
 * range can be minted and then reported, never silently accepted.
 *
 * @param name - Clip name.
 * @param sourceRange - Span of the source file the clip uses, end exclusive.
 * @param options - Kind, source path and enabled flag.
 * @returns The frozen clip.
 * @throws {CutwrightError} CR-E1001 when the range frames are invalid.
 */
export function createClip(
  name: string,
  sourceRange: FrameRange,
  options?: CreateClipOptions,
): Clip {
  const clipWithoutPath: Omit<Clip, 'sourcePath'> = {
    type: 'Clip',
    name,
    kind: options?.kind ?? 'media',
    sourceRange: frameRange(sourceRange.start, sourceRange.end),
    enabled: options?.enabled ?? true,
  };
  if (options?.sourcePath === undefined) {
    return Object.freeze(clipWithoutPath);
  }
  return Object.freeze({ ...clipWithoutPath, sourcePath: options.sourcePath });
}

/**
 * Mints a frozen gap of the given length in frames.
 *
 * @param durationFrames - Gap length in frames; zero is mintable so
 *   validation can report it, negative and fractional values throw.
 * @param options - Gap name and enabled flag.
 * @returns The frozen gap.
 * @throws {CutwrightError} CR-E1001 when `durationFrames` is not a whole
 *   frame count greater than or equal to 0.
 */
export function createGap(durationFrames: number, options?: CreateGapOptions): Gap {
  return Object.freeze({
    type: 'Gap' as const,
    name: options?.name ?? '',
    durationFrames: toFrame(durationFrames),
    enabled: options?.enabled ?? true,
  });
}

/**
 * Mints a frozen transition overlapping its neighbours by the given
 * offsets in frames.
 *
 * @param name - Transition name.
 * @param transitionType - OTIO transition type name, for example
 *   `SMPTE_Dissolve`.
 * @param inOffsetFrames - Overlap into the previous child, in frames;
 *   zero is mintable so validation can report it.
 * @param outOffsetFrames - Overlap into the next child, in frames; zero
 *   is mintable so validation can report it.
 * @returns The frozen transition.
 * @throws {CutwrightError} CR-E1001 when an offset is not a whole frame
 *   count greater than or equal to 0.
 */
export function createTransition(
  name: string,
  transitionType: string,
  inOffsetFrames: number,
  outOffsetFrames: number,
): Transition {
  return Object.freeze({
    type: 'Transition' as const,
    name,
    transitionType,
    inOffsetFrames: toFrame(inOffsetFrames),
    outOffsetFrames: toFrame(outOffsetFrames),
  });
}

/**
 * Mints a frozen track, copying the children array so later changes to
 * the caller's array cannot change the track.
 *
 * @param name - Track name.
 * @param children - Children in timeline order.
 * @param options - Track kind and enabled flag.
 * @returns The frozen track.
 */
export function createTrack(
  name: string,
  children: readonly TrackChild[] = [],
  options?: CreateTrackOptions,
): Track {
  return Object.freeze({
    type: 'Track' as const,
    name,
    kind: options?.kind ?? 'Video',
    enabled: options?.enabled ?? true,
    children: Object.freeze([...children]),
  });
}

/**
 * Mints a frozen stack, copying the children array like
 * {@link createTrack} does.
 *
 * @param name - Stack name.
 * @param children - Parallel children (tracks or nested stacks).
 * @returns The frozen stack.
 */
export function createStack(name: string, children: readonly StackChild[] = []): Stack {
  return Object.freeze({
    type: 'Stack' as const,
    name,
    enabled: true,
    children: Object.freeze([...children]),
  });
}

/**
 * Mints a frozen timeline, copying the rate so the timeline rate cannot
 * change under it. Passing a bare track list wraps it in the stack OTIO
 * calls `tracks`, which is the shape `Timeline.tracks` has in `.otio`
 * files.
 *
 * @param name - Timeline name.
 * @param rate - Rational frame rate every frame count is measured at.
 * @param tracks - The tracks stack, or a bare list of tracks to wrap.
 * @returns The frozen timeline.
 */
export function createTimeline(
  name: string,
  rate: Rate,
  tracks: Stack | readonly Track[],
): Timeline {
  const copiedTracks: Stack = Array.isArray(tracks)
    ? createStack('tracks', tracks)
    : (tracks as Stack);
  return Object.freeze({
    type: 'Timeline' as const,
    name,
    rate: Object.freeze({ num: rate.num, den: rate.den }),
    tracks: copiedTracks,
  });
}
