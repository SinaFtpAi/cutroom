import { CutwrightError, frameRange, secondsToFrame } from '@cutwright/core';
import type { FrameRange } from '@cutwright/core';
import type { Note } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  OUT_OF_RANGE_ISSUE_THRESHOLD,
  assessRevisionScope,
  changedOutputRanges,
} from '../src/drafter/scope.js';
import type { RangeOutputHash, RevisionScopeInput } from '../src/drafter/scope.js';

/** Timeline rate the tests convert seconds at (30 fps). */
const TEST_RATE = { num: 30, den: 1 };

/**
 * Builds a frame range from two times in seconds at the test rate.
 *
 * @param startSeconds - Inclusive start time in seconds.
 * @param endSeconds - Exclusive end time in seconds.
 * @returns The end-exclusive frame range.
 */
function rangeOfSeconds(startSeconds: number, endSeconds: number): FrameRange {
  return frameRange(
    secondsToFrame(startSeconds, TEST_RATE, 'floor'),
    secondsToFrame(endSeconds, TEST_RATE, 'floor'),
  );
}

/**
 * Builds one stored station note for the scope tests.
 *
 * @param overrides - Field overrides for the note under test.
 * @returns An open range note on 4 to 8 s by default.
 */
function sampleNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-range',
    stationId: 'station-1',
    authorId: 'user-approver',
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    text: 'Tighten this section.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * The old draft's per-range output hashes: 0 to 4 s, 4 to 8 s, 8 to
 * 10 s and 20 to 22 s.
 *
 * @returns The old draft hashes.
 */
function baseHashes(): RangeOutputHash[] {
  return [
    { range: rangeOfSeconds(0, 4), hash: 'hash-0-4' },
    { range: rangeOfSeconds(4, 8), hash: 'hash-4-8' },
    { range: rangeOfSeconds(8, 10), hash: 'hash-8-10' },
    { range: rangeOfSeconds(20, 22), hash: 'hash-20-22' },
  ];
}

/**
 * Models a scripted revision: copies the old per-range hashes and
 * replaces the hash of the listed range indexes as the agent changed
 * their output.
 *
 * @param oldHashes - Old draft hashes.
 * @param changedIndexes - Indexes into `oldHashes` the scripted agent changed.
 * @returns The new draft hashes.
 */
function scriptedRevision(
  oldHashes: readonly RangeOutputHash[],
  changedIndexes: readonly number[],
): RangeOutputHash[] {
  const changed = new Set(changedIndexes);
  return oldHashes.map((entry, index) => ({
    range: entry.range,
    hash: changed.has(index) ? `${entry.hash}-revised` : entry.hash,
  }));
}

/**
 * Builds a scope assessment input with the old hashes as both drafts.
 *
 * @param overrides - Field overrides for the case under test.
 * @returns A complete assessment input.
 */
function scopeInput(overrides: Partial<RevisionScopeInput> = {}): RevisionScopeInput {
  return {
    stationId: 'station-1',
    notes: [sampleNote()],
    before: baseHashes(),
    after: baseHashes(),
    ...overrides,
  };
}

describe('changedOutputRanges', () => {
  it('reports nothing when the hashes are unchanged across a re-partition', () => {
    const before: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
    ];
    const after: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 2), hash: 'a' },
      { range: rangeOfSeconds(2, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
    ];
    expect(changedOutputRanges(before, after)).toEqual([]);
  });

  it('merges changed pieces and reports added and removed ranges', () => {
    const before: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
      { range: rangeOfSeconds(11, 12), hash: 'old' },
    ];
    const after: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 2), hash: 'a' },
      { range: rangeOfSeconds(2, 4), hash: 'changed' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
      { range: rangeOfSeconds(8, 10), hash: 'new' },
    ];
    expect(changedOutputRanges(before, after)).toEqual([
      rangeOfSeconds(2, 4),
      rangeOfSeconds(8, 10),
      rangeOfSeconds(11, 12),
    ]);
  });

  it('accepts unsorted hash entries', () => {
    const before: RangeOutputHash[] = [
      { range: rangeOfSeconds(4, 8), hash: 'b' },
      { range: rangeOfSeconds(0, 4), hash: 'a' },
    ];
    const after: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
    ];
    expect(changedOutputRanges(before, after)).toEqual([]);
  });

  it('rejects overlapping output hashes with CR-E1104', () => {
    const before: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
    ];
    const after: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 6), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
    ];
    let thrown: unknown;
    try {
      changedOutputRanges(before, after);
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E1104');
    }
  });
});

describe('assessRevisionScope (P12.06)', () => {
  it('shows no also changed when a 4 to 8 s note changes only that range', () => {
    const report = assessRevisionScope(scopeInput({ after: scriptedRevision(baseHashes(), [1]) }));
    expect(report.scoped).toBe(true);
    expect(report.notedRanges).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.changed).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.inScope).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.ripple).toEqual([]);
    expect(report.alsoChanged).toEqual([]);
    expect(report.flagged).toBe(false);
    expect(report.outOfRangeRevisions).toBe(0);
    expect(report.issueEvent).toBeUndefined();
  });

  it('flags a scripted agent that also changes 20 s as also changed', () => {
    const report = assessRevisionScope(
      scopeInput({ after: scriptedRevision(baseHashes(), [1, 3]) }),
    );
    expect(report.scoped).toBe(true);
    expect(report.inScope).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.alsoChanged).toEqual([rangeOfSeconds(20, 22)]);
    expect(report.flagged).toBe(true);
    expect(report.changed).toEqual([rangeOfSeconds(4, 8), rangeOfSeconds(20, 22)]);
    expect(report.outOfRangeRevisions).toBe(1);
    expect(report.issueEvent).toBeUndefined();
  });

  it('allows and reports the cut ripple without flagging it as also changed', () => {
    const report = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1, 2]),
        cutRipple: [rangeOfSeconds(8, 22)],
      }),
    );
    expect(report.inScope).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.ripple).toEqual([rangeOfSeconds(8, 10)]);
    expect(report.alsoChanged).toEqual([]);
    expect(report.flagged).toBe(false);
    expect(report.outOfRangeRevisions).toBe(0);
  });

  it('still flags a change outside both the noted range and the cut ripple', () => {
    const report = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1, 2, 3]),
        cutRipple: [rangeOfSeconds(8, 10)],
      }),
    );
    expect(report.ripple).toEqual([rangeOfSeconds(8, 10)]);
    expect(report.alsoChanged).toEqual([rangeOfSeconds(20, 22)]);
    expect(report.flagged).toBe(true);
    expect(report.outOfRangeRevisions).toBe(1);
  });

  it('splits a changed range that crosses the edge of a note', () => {
    const before: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 8), hash: 'b' },
      { range: rangeOfSeconds(8, 10), hash: 'c' },
    ];
    const after: RangeOutputHash[] = [
      { range: rangeOfSeconds(0, 4), hash: 'a' },
      { range: rangeOfSeconds(4, 7), hash: 'changed-1' },
      { range: rangeOfSeconds(7, 8), hash: 'changed-2' },
      { range: rangeOfSeconds(8, 10), hash: 'changed-3' },
    ];
    const report = assessRevisionScope(scopeInput({ before, after }));
    expect(report.changed).toEqual([rangeOfSeconds(4, 10)]);
    expect(report.inScope).toEqual([rangeOfSeconds(4, 8)]);
    expect(report.alsoChanged).toEqual([rangeOfSeconds(8, 10)]);
    expect(report.flagged).toBe(true);
  });

  it('merges touching notes and keeps a gap between separate notes scoped out', () => {
    const touching = assessRevisionScope(
      scopeInput({
        notes: [
          sampleNote({ id: 'note-a', startFrame: 120, endFrame: 180 }),
          sampleNote({ id: 'note-b', startFrame: 180, endFrame: 240 }),
        ],
        after: scriptedRevision(baseHashes(), [1]),
      }),
    );
    expect(touching.notedRanges).toEqual([rangeOfSeconds(4, 8)]);
    expect(touching.flagged).toBe(false);

    const gapped = assessRevisionScope(
      scopeInput({
        notes: [
          sampleNote({ id: 'note-a', startFrame: 120, endFrame: 150 }),
          sampleNote({ id: 'note-b', startFrame: 180, endFrame: 240 }),
        ],
        before: [
          { range: rangeOfSeconds(0, 4), hash: 'a' },
          { range: rangeOfSeconds(4, 5), hash: 'b' },
          { range: rangeOfSeconds(5, 6), hash: 'gap' },
          { range: rangeOfSeconds(6, 8), hash: 'c' },
        ],
        after: [
          { range: rangeOfSeconds(0, 4), hash: 'a' },
          { range: rangeOfSeconds(4, 5), hash: 'b-revised' },
          { range: rangeOfSeconds(5, 6), hash: 'gap-revised' },
          { range: rangeOfSeconds(6, 8), hash: 'c-revised' },
        ],
      }),
    );
    expect(gapped.notedRanges).toEqual([rangeOfSeconds(4, 5), rangeOfSeconds(6, 8)]);
    expect(gapped.inScope).toEqual([rangeOfSeconds(4, 5), rangeOfSeconds(6, 8)]);
    expect(gapped.alsoChanged).toEqual([rangeOfSeconds(5, 6)]);
    expect(gapped.flagged).toBe(true);
  });

  it('ignores resolved notes and disables range scoping for a non-range note', () => {
    const resolvedStationNote = sampleNote({
      id: 'note-old',
      scope: 'station',
      startFrame: undefined,
      endFrame: undefined,
      resolvedByVersionId: 'version-1',
    });
    const withRangeNote = assessRevisionScope(
      scopeInput({
        notes: [resolvedStationNote, sampleNote()],
        after: scriptedRevision(baseHashes(), [1]),
      }),
    );
    expect(withRangeNote.scoped).toBe(true);
    expect(withRangeNote.notedRanges).toEqual([rangeOfSeconds(4, 8)]);

    const wholeStation = assessRevisionScope(
      scopeInput({
        notes: [
          sampleNote({
            id: 'note-station',
            scope: 'station',
            startFrame: undefined,
            endFrame: undefined,
          }),
        ],
        after: scriptedRevision(baseHashes(), [1, 3]),
        priorOutOfRangeRevisions: 1,
      }),
    );
    expect(wholeStation.scoped).toBe(false);
    expect(wholeStation.notedRanges).toEqual([]);
    expect(wholeStation.inScope).toEqual([]);
    expect(wholeStation.ripple).toEqual([]);
    expect(wholeStation.alsoChanged).toEqual([]);
    expect(wholeStation.flagged).toBe(false);
    expect(wholeStation.outOfRangeRevisions).toBe(1);
    expect(wholeStation.issueEvent).toBeUndefined();
  });

  it('writes a wrong issue event when out-of-range changes repeat on one station', () => {
    const first = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1, 3]),
        priorOutOfRangeRevisions: 0,
      }),
    );
    expect(first.outOfRangeRevisions).toBe(1);
    expect(first.issueEvent).toBeUndefined();

    const second = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1, 3]),
        priorOutOfRangeRevisions: first.outOfRangeRevisions,
      }),
    );
    expect(second.outOfRangeRevisions).toBe(OUT_OF_RANGE_ISSUE_THRESHOLD);
    expect(second.issueEvent?.kind).toBe('wrong');
    expect(second.issueEvent?.text).toContain('frames 600 to 660');
    expect(second.issueEvent?.data).toEqual({
      stationId: 'station-1',
      outOfRangeRevisions: 2,
      alsoChanged: [{ start: 600, end: 660 }],
    });

    const third = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1, 3]),
        priorOutOfRangeRevisions: second.outOfRangeRevisions,
      }),
    );
    expect(third.outOfRangeRevisions).toBe(3);
    expect(third.issueEvent?.kind).toBe('wrong');
    expect(third.issueEvent?.data).toMatchObject({ outOfRangeRevisions: 3 });
  });

  it('rejects a negative or fractional prior out-of-range count with CR-E1104', () => {
    for (const priorOutOfRangeRevisions of [-1, 1.5]) {
      let thrown: unknown;
      try {
        assessRevisionScope(scopeInput({ priorOutOfRangeRevisions }));
      } catch (error: unknown) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CutwrightError);
      if (thrown instanceof CutwrightError) {
        expect(thrown.finding.code).toBe('CR-E1104');
      }
    }
  });

  it('does not count a clean revision or another station against the station', () => {
    const clean = assessRevisionScope(
      scopeInput({
        after: scriptedRevision(baseHashes(), [1]),
        priorOutOfRangeRevisions: 1,
      }),
    );
    expect(clean.outOfRangeRevisions).toBe(1);
    expect(clean.issueEvent).toBeUndefined();

    const otherStation = assessRevisionScope(
      scopeInput({
        stationId: 'station-2',
        after: scriptedRevision(baseHashes(), [1, 3]),
        priorOutOfRangeRevisions: 0,
      }),
    );
    expect(otherStation.outOfRangeRevisions).toBe(1);
    expect(otherStation.issueEvent).toBeUndefined();
  });
});
