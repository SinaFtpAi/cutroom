import { CutwrightError, finding, secondsToFrame, toFrame } from '@cutwright/core';
import type { FrameRange } from '@cutwright/core';

import { DIRECT_CHANGE_INVALID_CODE } from './codes.js';
import type { DirectChange } from '../contracts/stations.js';

/**
 * One applied direct change: the rewritten spec plus the frame ranges it
 * touched, which the station event records and invalidation reports.
 */
export interface AppliedDirectChange {
  /** The new spec (a copy; the input spec is never mutated). */
  spec: Record<string, unknown>;
  /** Changed frame ranges, or null when the change names no range. */
  changedRanges: FrameRange[] | null;
}

/**
 * Throws the invalid-direct-change finding for one bad target.
 *
 * @param message - What is wrong, in plain words.
 * @param hint - The exact fix.
 * @returns Never; always throws.
 * @throws {CutwrightError} `CR-E9625`.
 */
function invalidDirectChange(message: string, hint: string): never {
  throw new CutwrightError(finding(DIRECT_CHANGE_INVALID_CODE, { message, hint }));
}

/**
 * Narrows one unknown value to a plain record.
 *
 * @param value - The value to narrow.
 * @returns The record, or undefined when the value is not one.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads one required segment field as a number for a cut nudge.
 *
 * @param segment - The segment record.
 * @param key - The field name (`in` or `out`).
 * @param segmentId - The segment id, for the message.
 * @returns The numeric field.
 */
function segmentTime(
  segment: Record<string, unknown>,
  key: 'in' | 'out',
  segmentId: string,
): number {
  const value = segment[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalidDirectChange(
      `Segment ${segmentId} has no numeric ${key} time to nudge.`,
      'Give the segment numeric in and out seconds in the spec, then send the nudge again.',
    );
  }
  return value;
}

/**
 * Reads the inline segment records of a spec.
 *
 * @param spec - The spec to read.
 * @returns The segment records, or undefined when `segments` is not an
 *   inline list (a file path, or absent), which no direct change can
 *   address by segment id.
 */
function inlineSegments(
  spec: Readonly<Record<string, unknown>>,
): Record<string, unknown>[] | undefined {
  if (!Array.isArray(spec.segments)) {
    return undefined;
  }
  return spec.segments
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

/**
 * Refuses a direct change whose segment target is not an inline segment.
 * The compiler rejects a caption override for an unknown segment, so a
 * change to a missing caption or line must fail here with `CR-E9625`
 * (like a cut nudge) instead of writing an override nothing renders.
 *
 * @param spec - The spec to check (the copy being rewritten).
 * @param segmentId - The segment id the change names.
 * @param kindLabel - What names it, such as `caption` or `take line`.
 * @returns The named segment record.
 * @throws {CutwrightError} `CR-E9625` when segments are not inline or the
 *   id is not one of them.
 */
function requireInlineSegment(
  spec: Readonly<Record<string, unknown>>,
  segmentId: string,
  kindLabel: string,
): Record<string, unknown> {
  const segments = inlineSegments(spec);
  if (segments === undefined) {
    invalidDirectChange(
      `Edit has no inline segments for ${kindLabel} ${segmentId}.`,
      'Put the segments inline in the spec, then send the change again.',
    );
  }
  const segment = segments.find((entry) => entry.id === segmentId);
  if (segment === undefined) {
    invalidDirectChange(
      `No segment named ${segmentId} exists for ${kindLabel} ${segmentId}.`,
      `Name a segment id from the inline segments list, such as L01.`,
    );
  }
  return segment;
}

/**
 * Reads one optional segment time in seconds for timeline math.
 *
 * @param segment - The segment record.
 * @param key - The field name (`in`, `out`, `skip_before_s` or `skip_after_s`).
 * @returns The finite number, or undefined when absent or not a number.
 */
function optionalSegmentTime(
  segment: Record<string, unknown>,
  key: 'in' | 'out' | 'skip_before_s' | 'skip_after_s',
): number | undefined {
  const value = segment[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The timeline frame range of one inline segment (P9.09 fix): the edit
 * timeline concatenates segment spans, so a segment after the first
 * starts after every earlier segment's effective duration (its source
 * span minus its head and tail skips), never at its source `in` time.
 * This mirrors the compiler's declared tiling (`compile.ts`
 * `declaredAudioShots`) in rounded frame durations.
 *
 * @param segments - The inline segment records, in edit order.
 * @param segmentId - The segment whose timeline range is wanted.
 * @param fps - Frame rate of the edit.
 * @returns The end-exclusive timeline range, or undefined when the id
 *   is absent or an earlier segment has no numeric span to measure.
 */
function timelineRangeForSegment(
  segments: readonly Record<string, unknown>[],
  segmentId: string,
  fps: number,
): FrameRange | undefined {
  let timelineFrame = 0;
  for (const segment of segments) {
    const startSeconds = optionalSegmentTime(segment, 'in');
    const endSeconds = optionalSegmentTime(segment, 'out');
    if (startSeconds === undefined || endSeconds === undefined) {
      return undefined;
    }
    const skipBefore = optionalSegmentTime(segment, 'skip_before_s') ?? 0;
    const skipAfter = optionalSegmentTime(segment, 'skip_after_s') ?? 0;
    if (startSeconds < 0 || endSeconds < 0 || skipBefore < 0 || skipAfter < 0) {
      return undefined;
    }
    // Mirror the compiler's per-term rounding (`compileSegment`): `in`
    // ceils, `out` floors, each skip rounds nearest — rounding the whole
    // span once could be a frame out from the compiled timeline. Integer
    // rates go through the compiler's own guarded converter; fractional
    // rates (NTSC spelled as a float) keep the same 1e-9 s float guard
    // by hand, so an exact frame time never drops a frame to float dust.
    const guardFrames = fps * 1e-9;
    const startFrames = Number.isInteger(fps)
      ? secondsToFrame(startSeconds, { num: fps, den: 1 }, 'ceil')
      : Math.ceil(startSeconds * fps - guardFrames);
    const endFrames = Number.isInteger(fps)
      ? secondsToFrame(endSeconds, { num: fps, den: 1 }, 'floor')
      : Math.floor(endSeconds * fps + guardFrames);
    const skipBeforeFrames = Number.isInteger(fps)
      ? secondsToFrame(skipBefore, { num: fps, den: 1 }, 'nearest')
      : Math.round(skipBefore * fps + guardFrames);
    const skipAfterFrames = Number.isInteger(fps)
      ? secondsToFrame(skipAfter, { num: fps, den: 1 }, 'nearest')
      : Math.round(skipAfter * fps + guardFrames);
    const effectiveFrames = endFrames - startFrames - skipBeforeFrames - skipAfterFrames;
    if (segment.id === segmentId) {
      // The trimmed segment starts on the timeline where the earlier
      // spans ended; its head skip is already excluded from the span.
      return {
        start: toFrame(timelineFrame),
        end: toFrame(timelineFrame + effectiveFrames),
      };
    }
    timelineFrame += effectiveFrames;
  }
  return undefined;
}

/**
 * Applies one direct change to a copy of the spec (P9.09c, factory
 * section 3.1): a take pick becomes an explicit assignment, caption text
 * becomes a caption override group, a cut nudge moves one segment edge
 * by whole frames at the edit frame rate, and a cue toggle sets the
 * `enabled` flag of the cue named by block (or by an `id` field when the
 * cue carries one). A target the spec does not have is refused, never
 * silently dropped.
 *
 * @param spec - The current edit spec.
 * @param change - The direct change to apply.
 * @param fps - Frame rate of the edit, for frame-to-second math.
 * @returns The new spec and its changed ranges.
 * @throws {CutwrightError} `CR-E9625` when the target is missing or the
 *   nudge would invert its segment.
 */
export function applyDirectChangeToSpec(
  spec: Readonly<Record<string, unknown>>,
  change: DirectChange,
  fps: number,
): AppliedDirectChange {
  const next = structuredClone(spec) as Record<string, unknown>;

  if (change.kind === 'take') {
    // A take change names a line, which is a segment id in the spec: an
    // unknown line can never match a take, so refuse it like a caption.
    requireInlineSegment(next, change.line, 'take line');
    const takes = asRecord(next.takes) ?? {};
    const existing = Array.isArray(takes.from) ? takes.from : [];
    const assignments = existing
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== undefined);
    const index = assignments.findIndex((entry) => entry.line === change.line);
    const assignment = { line: change.line, take: change.take };
    if (index >= 0) {
      assignments[index] = { ...assignments[index], ...assignment };
    } else {
      assignments.push(assignment);
    }
    next.takes = { ...takes, from: assignments };
    const range = timelineRangeForSegment(inlineSegments(next) ?? [], change.line, fps);
    return { spec: next, changedRanges: range === undefined ? null : [range] };
  }

  if (change.kind === 'caption-text') {
    const text = change.text.trim();
    if (text === '') {
      invalidDirectChange(
        `Caption ${change.caption} would become empty text.`,
        'Send the fixed caption text, or remove the direct change.',
      );
    }
    // The caption id is a segment id: without that segment the compiler
    // rejects the override as unknown, so refuse here instead.
    requireInlineSegment(next, change.caption, 'caption');
    const wordCount = text.split(/\s+/u).length;
    const captions = asRecord(next.captions) ?? {};
    const overrides = asRecord(captions.overrides) ?? {};
    overrides[change.caption] = [[wordCount, change.text]];
    next.captions = { ...captions, overrides };
    const range = timelineRangeForSegment(inlineSegments(next) ?? [], change.caption, fps);
    return { spec: next, changedRanges: range === undefined ? null : [range] };
  }

  if (change.kind === 'cut-nudge') {
    // A 0-frame nudge changes nothing, so it must not write a version,
    // resolve notes or record a conflict-blocking direct change.
    if (change.frames === 0) {
      invalidDirectChange(
        `Cut nudge for ${change.cut} moves by 0 frames.`,
        'Send a nudge of at least one frame in either direction, such as frames 15 or -15.',
      );
    }
    const dot = change.cut.lastIndexOf('.');
    const suffix = dot >= 0 ? change.cut.slice(dot + 1) : '';
    const edge = suffix === 'out' ? 'out' : 'in';
    const segmentId = suffix === 'in' || suffix === 'out' ? change.cut.slice(0, dot) : change.cut;
    const segments = Array.isArray(next.segments) ? next.segments : undefined;
    if (segments === undefined) {
      invalidDirectChange(
        `Edit has no inline segments to nudge cut ${change.cut}.`,
        'Put the segments inline in the spec, then send the nudge again.',
      );
    }
    const segment = (segments as unknown[])
      .map((entry) => asRecord(entry))
      .find((entry) => entry?.id === segmentId);
    if (segment === undefined) {
      invalidDirectChange(
        `No segment named ${segmentId} exists for cut ${change.cut}.`,
        `Name a segment id with an .in or .out edge, such as ${segmentId}.out on an existing segment.`,
      );
    }
    const current = segmentTime(segment, edge, segmentId);
    const nudged = Math.round((current + change.frames / fps) * 1_000_000) / 1_000_000;
    segment[edge] = nudged;
    const startSeconds = segmentTime(segment, 'in', segmentId);
    const endSeconds = segmentTime(segment, 'out', segmentId);
    if (nudged < 0 || startSeconds >= endSeconds) {
      invalidDirectChange(
        `Nudging cut ${change.cut} by ${String(change.frames)} frames would invert segment ${segmentId}.`,
        'Nudge by fewer frames, or fix the segment in and out times first.',
      );
    }
    // The changed range is a timeline range: every earlier segment
    // contributes its effective duration before this segment starts, so
    // source seconds alone would miss by all earlier durations/skips.
    const timelineRange = timelineRangeForSegment(inlineSegments(next) ?? [], segmentId, fps);
    return {
      spec: next,
      changedRanges: [
        timelineRange ?? {
          start: toFrame(Math.round(startSeconds * fps)),
          end: toFrame(Math.round(endSeconds * fps)),
        },
      ],
    };
  }

  // cue-toggle
  const cues = Array.isArray(next.cues) ? next.cues : undefined;
  if (cues === undefined) {
    invalidDirectChange(
      `Edit has no cues to toggle cue ${change.cue}.`,
      'Add the cue to the spec cues list, then send the toggle again.',
    );
  }
  const matches = (cues as unknown[])
    .map((entry) => asRecord(entry))
    .filter(
      (entry): entry is Record<string, unknown> =>
        entry !== undefined && (entry.block === change.cue || entry.id === change.cue),
    );
  if (matches.length === 0) {
    invalidDirectChange(
      `No cue named ${change.cue} exists in the spec.`,
      'Name a cue by its block or id as written in the spec cues list.',
    );
  }
  if (matches.length > 1) {
    // Toggling only the first match would silently leave the others on:
    // a name used twice is ambiguous, so refuse instead of guessing.
    invalidDirectChange(
      `${String(matches.length)} cues are named ${change.cue} in the spec.`,
      'Give each cue a distinct block name, then send the toggle again.',
    );
  }
  const cue = matches[0];
  if (cue === undefined) {
    invalidDirectChange(
      `No cue named ${change.cue} exists in the spec.`,
      'Name a cue by its block or id as written in the spec cues list.',
    );
  }
  cue.enabled = change.enabled;
  // The range the cue touches: its segment when anchored to one, else
  // the single frame its frame/seconds anchor lands on, else no range.
  const anchor = asRecord(cue.at);
  let changedRanges: FrameRange[] | null = null;
  if (typeof anchor?.segment === 'string') {
    const range = timelineRangeForSegment(inlineSegments(next) ?? [], anchor.segment, fps);
    changedRanges = range === undefined ? null : [range];
  } else if (typeof anchor?.frame === 'number' && Number.isFinite(anchor.frame)) {
    const frame = Math.round(anchor.frame);
    changedRanges = [{ start: toFrame(frame), end: toFrame(frame + 1) }];
  } else if (typeof anchor?.seconds === 'number' && Number.isFinite(anchor.seconds)) {
    const frame = Math.round(anchor.seconds * fps);
    changedRanges = [{ start: toFrame(frame), end: toFrame(frame + 1) }];
  }
  return { spec: next, changedRanges };
}

/**
 * One-line summary of a direct change, for reasons and conflict reports.
 *
 * @param change - The direct change to summarise.
 * @returns A short plain summary such as `caption-text L01: salaam`.
 */
export function directChangeSummary(change: DirectChange): string {
  switch (change.kind) {
    case 'take':
      return `take ${change.take} for line ${change.line}`;
    case 'caption-text':
      return `caption-text ${change.caption}: ${change.text}`;
    case 'cut-nudge':
      return `cut-nudge ${change.cut} by ${String(change.frames)} frames`;
    case 'cue-toggle':
      return `cue-toggle ${change.cue} ${change.enabled ? 'on' : 'off'}`;
  }
}
