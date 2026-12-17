import { CutwrightError, finding, frameRange, intersectRanges, toFrame } from '@cutwright/core';
import type { Frame, FrameRange, IssueEventInput } from '@cutwright/core';
import type { Note } from '@cutwright/schema';

/**
 * Range-scoped revisions (P12.06; `plan/factory.md` sections 3.1 and
 * 3.2, feature F-122): after a revision answers a person's range notes,
 * compare the old and new drafts' per-range output hashes. Changes
 * outside the noted ranges are flagged to the approver as "also
 * changed" with their ranges; the cut's ripple is allowed and reported
 * separately; and repeated out-of-range revisions on one station yield
 * an issue event (kind `wrong`).
 *
 * The module is pure so the revision loop and the composition root can
 * call it without owning state: the caller passes the station's stored
 * out-of-range revision count back on the next revision.
 */

/**
 * The number of out-of-range revisions on one station that produces an
 * issue event (kind `wrong`): the second one, because a single slip is
 * only flagged to the approver while repeated slips are a pattern.
 */
export const OUT_OF_RANGE_ISSUE_THRESHOLD = 2;

/**
 * The output hash of one end-exclusive frame range of a rendered draft.
 */
export interface RangeOutputHash {
  /** End-exclusive frame range the hash covers. */
  range: FrameRange;
  /** Stable hash of the rendered output for that range. */
  hash: string;
}

/**
 * Inputs for {@link assessRevisionScope}: the notes the revision
 * answers, the old and new per-range hashes, the cut's allowed ripple
 * and the station's prior out-of-range revision count.
 */
export interface RevisionScopeInput {
  /** Station row id the revision belongs to, recorded on repeat issue events. */
  stationId: string;
  /**
   * Station notes; only open (unresolved) notes are the ones this
   * revision answers, as in the bundle builder. Range scoping applies
   * only when every open note is a range note.
   */
  notes: readonly Note[];
  /** Per-range output hashes of the draft before the revision. */
  before: readonly RangeOutputHash[];
  /** Per-range output hashes of the revised draft. */
  after: readonly RangeOutputHash[];
  /**
   * Frame ranges the cut's ripple may have shifted, computed by the
   * caller from the cut change. Output changes inside them outside the
   * noted ranges are allowed and reported as ripple, never flagged.
   */
  cutRipple?: readonly FrameRange[];
  /**
   * Out-of-range revisions already recorded on this station. Omit on
   * the first revision; pass back {@link RevisionScopeReport.outOfRangeRevisions}
   * on the station's next revision.
   */
  priorOutOfRangeRevisions?: number;
}

/**
 * What one revision's scope assessment found, ready for the approver
 * and the station store.
 */
export interface RevisionScopeReport {
  /** Whether range scoping applied: all open notes were range notes. */
  scoped: boolean;
  /** Frame ranges of the open range notes, merged and sorted. */
  notedRanges: FrameRange[];
  /** Every output range whose hash changed, merged and sorted. */
  changed: FrameRange[];
  /** Changed output ranges inside the noted ranges. */
  inScope: FrameRange[];
  /** Changed output ranges outside the notes explained by the cut's ripple; allowed and reported. */
  ripple: FrameRange[];
  /** Changed output ranges outside the notes and ripple: flagged to the approver as "also changed". */
  alsoChanged: FrameRange[];
  /** Whether the approver must see an "also changed" flag. */
  flagged: boolean;
  /** Out-of-range revisions recorded on this station after this one. */
  outOfRangeRevisions: number;
  /** Issue event (kind `wrong`) when out-of-range changes repeat on this station. */
  issueEvent?: IssueEventInput;
}

/**
 * Builds a typed scope error in the one shape callers here throw.
 *
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
function scopeError(message: string, hint: string): CutwrightError {
  return new CutwrightError(finding('CR-E1104', { message, hint }));
}

/**
 * Sorts per-range hash entries and refuses overlapping ranges, because
 * an ambiguous overlap would compare two outputs for one frame and
 * silently misreport the "also changed" ranges.
 *
 * @param entries - Hash entries of one draft.
 * @param draftLabel - Human-readable draft name for the message.
 * @returns The entries sorted by range start.
 * @throws {CutwrightError} `CR-E1104` when two entries overlap.
 */
function sortedHashEntries(
  entries: readonly RangeOutputHash[],
  draftLabel: string,
): RangeOutputHash[] {
  const sorted = [...entries].sort(
    (first, second) => first.range.start - second.range.start || first.range.end - second.range.end,
  );
  let previous: RangeOutputHash | undefined;
  for (const entry of sorted) {
    if (previous !== undefined && entry.range.start < previous.range.end) {
      throw scopeError(
        `The ${draftLabel} draft has overlapping output hash ranges at frames ${String(previous.range.start)} to ${String(previous.range.end)} and ${String(entry.range.start)} to ${String(entry.range.end)}.`,
        'Give each rendered range one hash with no overlapping ranges.',
      );
    }
    previous = entry;
  }
  return sorted;
}

/**
 * Looks up the hash covering one atomic range in sorted, disjoint
 * entries. A missing covering entry means the draft had no output
 * there, so the range counts as changed against one that does.
 *
 * @param entries - Sorted, disjoint hash entries.
 * @param start - Atomic range start.
 * @param end - Atomic range end (exclusive).
 * @returns The covering hash, or undefined when no entry covers it.
 */
function hashCovering(
  entries: readonly RangeOutputHash[],
  start: Frame,
  end: Frame,
): string | undefined {
  for (const entry of entries) {
    if (entry.range.start > start) {
      break;
    }
    if (entry.range.end >= end) {
      return entry.hash;
    }
  }
  return undefined;
}

/**
 * Sorts and merges ranges that overlap or touch, dropping empty ones.
 *
 * @param ranges - Ranges in any order.
 * @returns Sorted, disjoint ranges.
 */
function mergeRanges(ranges: readonly FrameRange[]): FrameRange[] {
  const sorted = ranges
    .filter((range) => range.end > range.start)
    .map((range) => frameRange(range.start, range.end))
    .sort((first, second) => first.start - second.start || first.end - second.end);
  const merged: FrameRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = frameRange(last.start, range.end);
      }
      continue;
    }
    merged.push(range);
  }
  return merged;
}

/**
 * Removes sorted, disjoint holes from one range, returning the pieces
 * that remain.
 *
 * @param range - Range to subtract from.
 * @param holes - Sorted, disjoint ranges to remove.
 * @returns The remaining pieces, sorted.
 */
function subtractRanges(range: FrameRange, holes: readonly FrameRange[]): FrameRange[] {
  const pieces: FrameRange[] = [];
  let cursor = range.start;
  for (const hole of holes) {
    if (hole.end <= cursor) {
      continue;
    }
    if (hole.start >= range.end) {
      break;
    }
    if (hole.start > cursor) {
      pieces.push(frameRange(cursor, hole.start < range.end ? hole.start : range.end));
    }
    if (hole.end > cursor) {
      cursor = hole.end;
    }
    if (cursor >= range.end) {
      break;
    }
  }
  if (cursor < range.end) {
    pieces.push(frameRange(cursor, range.end));
  }
  return pieces;
}

/**
 * Subtracts a mask from a set of ranges and merges the result.
 *
 * @param ranges - Ranges to subtract from.
 * @param mask - Ranges to remove.
 * @returns The remaining ranges, sorted and merged.
 */
function subtractAllRanges(
  ranges: readonly FrameRange[],
  mask: readonly FrameRange[],
): FrameRange[] {
  const mergedMask = mergeRanges(mask);
  const pieces = ranges.flatMap((range) => subtractRanges(range, mergedMask));
  return mergeRanges(pieces);
}

/**
 * Intersects a set of ranges with a mask and merges the result.
 *
 * @param ranges - Ranges to intersect.
 * @param mask - Ranges to intersect with.
 * @returns The shared ranges, sorted and merged.
 */
function intersectAllRanges(
  ranges: readonly FrameRange[],
  mask: readonly FrameRange[],
): FrameRange[] {
  const intersections: FrameRange[] = [];
  for (const range of ranges) {
    for (const maskRange of mask) {
      const intersection = intersectRanges(range, maskRange);
      if (intersection !== null) {
        intersections.push(intersection);
      }
    }
  }
  return mergeRanges(intersections);
}

/**
 * Derives the merged frame ranges of open range notes, or undefined
 * when range scoping does not apply: no open note, or any open note
 * that is not a frame range (a station, caption, take or frame note
 * cannot bound the revision to a span of frames).
 *
 * @param notes - Station notes.
 * @returns The merged noted ranges, or undefined when unscoped.
 */
function notedRangeCoverage(notes: readonly Note[]): FrameRange[] | undefined {
  const openNotes = notes.filter((note) => note.resolvedByVersionId === null);
  if (openNotes.length === 0) {
    return undefined;
  }
  const ranges: FrameRange[] = [];
  for (const note of openNotes) {
    if (
      note.scope !== 'range' ||
      note.startFrame === undefined ||
      note.endFrame === undefined ||
      note.endFrame <= note.startFrame
    ) {
      return undefined;
    }
    ranges.push(frameRange(toFrame(note.startFrame), toFrame(note.endFrame)));
  }
  return mergeRanges(ranges);
}

/**
 * Formats frame ranges for the issue-event text: `frames 600 to 660`.
 *
 * @param ranges - Ranges to format.
 * @returns The joined range labels.
 */
function formatFrameRanges(ranges: readonly FrameRange[]): string {
  return ranges.map((range) => `frames ${String(range.start)} to ${String(range.end)}`).join(', ');
}

/**
 * Compares two drafts' per-range output hashes and returns the output
 * ranges whose hash changed, including ranges added or removed on one
 * side. Range boundaries are overlaid into atomic spans first, so a
 * re-partition with the same hashes is not a change while any real
 * sub-range difference is caught.
 *
 * @param before - Per-range output hashes of the old draft.
 * @param after - Per-range output hashes of the new draft.
 * @returns Changed ranges, sorted and merged.
 * @throws {CutwrightError} `CR-E1104` when either draft has overlapping
 *   output hash ranges.
 */
export function changedOutputRanges(
  before: readonly RangeOutputHash[],
  after: readonly RangeOutputHash[],
): FrameRange[] {
  const sortedBefore = sortedHashEntries(before, 'old');
  const sortedAfter = sortedHashEntries(after, 'new');
  const boundaryValues = new Set<number>();
  for (const entry of [...sortedBefore, ...sortedAfter]) {
    boundaryValues.add(entry.range.start);
    boundaryValues.add(entry.range.end);
  }
  const boundaries = [...boundaryValues].sort((first, second) => first - second);
  const changed: FrameRange[] = [];
  for (let index = 1; index < boundaries.length; index += 1) {
    const startValue = boundaries[index - 1];
    const endValue = boundaries[index];
    if (startValue === undefined || endValue === undefined || startValue === endValue) {
      continue;
    }
    const start = toFrame(startValue);
    const end = toFrame(endValue);
    if (hashCovering(sortedBefore, start, end) !== hashCovering(sortedAfter, start, end)) {
      changed.push(frameRange(start, end));
    }
  }
  return mergeRanges(changed);
}

/**
 * Assesses one revision's range scope: compares the old and new
 * per-range hashes, splits changed output into noted ranges, the cut's
 * allowed ripple and the "also changed" ranges the approver must see,
 * and counts repeated out-of-range revisions on the station to build a
 * kind `wrong` issue event when out-of-range changes repeat.
 *
 * @param input - Notes, old and new hashes, cut ripple and prior count.
 * @returns The scope report for the approver and station store.
 * @throws {CutwrightError} `CR-E1104` for overlapping output hashes or a
 *   negative or fractional prior out-of-range revision count.
 */
export function assessRevisionScope(input: RevisionScopeInput): RevisionScopeReport {
  const priorOutOfRangeRevisions = input.priorOutOfRangeRevisions ?? 0;
  if (!Number.isInteger(priorOutOfRangeRevisions) || priorOutOfRangeRevisions < 0) {
    throw scopeError(
      `The station's prior out-of-range revision count must be a whole number at or above 0; got ${String(priorOutOfRangeRevisions)}.`,
      'Pass the count returned by the previous scope assessment, or omit it on the first revision.',
    );
  }
  const changed = changedOutputRanges(input.before, input.after);
  const notedRanges = notedRangeCoverage(input.notes);
  if (notedRanges === undefined) {
    return {
      scoped: false,
      notedRanges: [],
      changed,
      inScope: [],
      ripple: [],
      alsoChanged: [],
      flagged: false,
      outOfRangeRevisions: priorOutOfRangeRevisions,
    };
  }
  const cutRipple = mergeRanges(input.cutRipple ?? []);
  const inScope = intersectAllRanges(changed, notedRanges);
  const outsideNotes = subtractAllRanges(changed, notedRanges);
  const ripple = intersectAllRanges(outsideNotes, cutRipple);
  const alsoChanged = subtractAllRanges(outsideNotes, cutRipple);
  const flagged = alsoChanged.length > 0;
  const outOfRangeRevisions = flagged ? priorOutOfRangeRevisions + 1 : priorOutOfRangeRevisions;
  const report: RevisionScopeReport = {
    scoped: true,
    notedRanges,
    changed,
    inScope,
    ripple,
    alsoChanged,
    flagged,
    outOfRangeRevisions,
  };
  if (!flagged || outOfRangeRevisions < OUT_OF_RANGE_ISSUE_THRESHOLD) {
    return report;
  }
  return {
    ...report,
    issueEvent: {
      kind: 'wrong',
      text: `The station agent changed output outside the noted ranges again (${String(outOfRangeRevisions)} out-of-range revisions): ${formatFrameRanges(alsoChanged)}.`,
      data: {
        stationId: input.stationId,
        outOfRangeRevisions,
        alsoChanged: alsoChanged.map((range) => ({ start: range.start, end: range.end })),
      },
    },
  };
}
