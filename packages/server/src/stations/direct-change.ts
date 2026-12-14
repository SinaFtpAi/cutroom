import { CutroomError, finding, toFrame } from '@cutroom/core';
import type { FrameRange } from '@cutroom/core';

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
 * @throws {CutroomError} `CR-E9625`.
 */
function invalidDirectChange(message: string, hint: string): never {
  throw new CutroomError(finding(DIRECT_CHANGE_INVALID_CODE, { message, hint }));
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
 * @throws {CutroomError} `CR-E9625` when the target is missing or the
 *   nudge would invert its segment.
 */
export function applyDirectChangeToSpec(
  spec: Readonly<Record<string, unknown>>,
  change: DirectChange,
  fps: number,
): AppliedDirectChange {
  const next = structuredClone(spec) as Record<string, unknown>;

  if (change.kind === 'take') {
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
    return { spec: next, changedRanges: null };
  }

  if (change.kind === 'caption-text') {
    const text = change.text.trim();
    if (text === '') {
      invalidDirectChange(
        `Caption ${change.caption} would become empty text.`,
        'Send the fixed caption text, or remove the direct change.',
      );
    }
    const wordCount = text.split(/\s+/u).length;
    const captions = asRecord(next.captions) ?? {};
    const overrides = asRecord(captions.overrides) ?? {};
    overrides[change.caption] = [[wordCount, change.text]];
    next.captions = { ...captions, overrides };
    return { spec: next, changedRanges: null };
  }

  if (change.kind === 'cut-nudge') {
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
    return {
      spec: next,
      changedRanges: [
        {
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
  const cue = (cues as unknown[])
    .map((entry) => asRecord(entry))
    .find((entry) => entry?.block === change.cue || entry?.id === change.cue);
  if (cue === undefined) {
    invalidDirectChange(
      `No cue named ${change.cue} exists in the spec.`,
      'Name a cue by its block or id as written in the spec cues list.',
    );
  }
  cue.enabled = change.enabled;
  return { spec: next, changedRanges: null };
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
