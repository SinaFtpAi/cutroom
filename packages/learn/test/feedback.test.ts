import { describe, expect, it } from 'vitest';

import {
  FEEDBACK_EVENT_KINDS,
  FEEDBACK_EVENT_OUTCOMES,
  FEEDBACK_STATIONS,
  FEEDBACK_TOPICS,
  FeedbackEventTable,
  buildResponseDiff,
} from '../src/feedback/index.js';
import type { RecordFeedbackInput } from '../src/feedback/index.js';

/** Fixed clock start for deterministic feedback-event stamps. */
const BASE_TIME = '2026-12-15T09:00:00.000Z';

/**
 * Builds a feedback event table with deterministic ids and a moving clock.
 *
 * @returns The table.
 */
function makeTable(): { table: FeedbackEventTable } {
  let tick = 0;
  let idCount = 0;
  const table = new FeedbackEventTable({
    now: () => new Date(Date.parse(BASE_TIME) + tick++ * 1000),
    idFactory: () => `fb-${String(++idCount)}`,
  });
  return { table };
}

/**
 * Builds one valid station feedback input for table tests.
 *
 * @param overrides - Fields to replace on the default note.
 * @returns The input passed to {@link FeedbackEventTable.record}.
 */
function noteInput(overrides: Partial<RecordFeedbackInput> = {}): RecordFeedbackInput {
  return {
    editId: 'edit-1',
    formatId: 'format-1',
    station: 'captions',
    kind: 'note',
    authorId: 'approver-1',
    range: { start: 30, end: 60 },
    topic: 'captions',
    text: 'Highlight the number in red.',
    createdAt: BASE_TIME,
    ...overrides,
  };
}

describe('feedback event vocabulary (P13.01)', () => {
  it('mirrors the section 11 column vocabularies', () => {
    expect(FEEDBACK_EVENT_KINDS).toEqual(['note', 'direct-change', 'redo', 'approve']);
    expect(FEEDBACK_EVENT_OUTCOMES).toEqual(['approved-next', 'changed-again', 'pending']);
    expect(FEEDBACK_TOPICS).toEqual(['cut', 'look', 'captions', 'graphics', 'sound', 'other']);
    expect(FEEDBACK_STATIONS).toEqual([
      'script',
      'takes',
      'rough-cut',
      'look',
      'captions',
      'graphics-sound',
      'final',
    ]);
  });
});

describe('FeedbackEventTable recording (P13.01)', () => {
  it('records a note with format, station, range, topic, text, author and pending default', async () => {
    const { table } = makeTable();
    const recorded = await table.record(noteInput());
    expect(recorded).toEqual({
      id: 'fb-1',
      editId: 'edit-1',
      formatId: 'format-1',
      station: 'captions',
      kind: 'note',
      authorId: 'approver-1',
      range: { start: 30, end: 60 },
      topic: 'captions',
      text: 'Highlight the number in red.',
      responseDiff: null,
      outcome: 'pending',
      createdAt: BASE_TIME,
    });
    await expect(table.list()).resolves.toEqual([recorded]);
  });

  it('fills optional defaults for approve and redo rows', async () => {
    const { table } = makeTable();
    const approve = await table.record({
      editId: 'edit-1',
      station: 'final',
      kind: 'approve',
      authorId: 'owner-1',
    });
    const redo = await table.record({
      editId: 'edit-1',
      formatId: 'format-1',
      station: 'look',
      kind: 'redo',
      authorId: 'approver-2',
      text: 'Wrong grade.',
    });
    expect(approve).toEqual({
      id: 'fb-1',
      editId: 'edit-1',
      formatId: null,
      station: 'final',
      kind: 'approve',
      authorId: 'owner-1',
      range: null,
      topic: null,
      text: '',
      responseDiff: null,
      outcome: 'pending',
      createdAt: BASE_TIME,
    });
    expect(redo).toMatchObject({
      id: 'fb-2',
      kind: 'redo',
      station: 'look',
      authorId: 'approver-2',
      text: 'Wrong grade.',
      outcome: 'pending',
      createdAt: '2026-12-15T09:00:01.000Z',
    });
    expect(await table.list()).toHaveLength(2);
  });
});

describe('FeedbackEventTable response diffs and outcomes (P13.01)', () => {
  it('attaches a revision diff only to pending station events awaiting a response', async () => {
    const { table } = makeTable();
    const awaiting = await table.record(noteInput());
    const answered = await table.record(
      noteInput({
        kind: 'direct-change',
        responseDiff: { fromVersionId: 'v0', toVersionId: 'v1', changes: [] },
      }),
    );
    const approval = await table.record(
      noteInput({ kind: 'approve', range: null, topic: null, text: 'Approved.' }),
    );
    const otherStation = await table.record(noteInput({ station: 'final' }));
    const settled = await table.record(noteInput({ outcome: 'changed-again' }));

    const changes = [
      {
        path: 'captions.overrides.L01',
        kind: 'added' as const,
        after: [[4, 'highlight 1400']],
      },
    ];
    const updated = await table.attachRevisionResponse({
      editId: 'edit-1',
      station: 'captions',
      fromVersionId: 'v1',
      toVersionId: 'v2',
      changes,
    });
    expect(updated).toBe(1);

    const rows = await table.list();
    const expectedDiff = buildResponseDiff('v1', 'v2', changes);
    expect(rows.find((row) => row.id === awaiting.id)).toMatchObject({
      responseDiff: expectedDiff,
      outcome: 'pending',
    });
    expect(rows.find((row) => row.id === answered.id)?.responseDiff).toEqual({
      fromVersionId: 'v0',
      toVersionId: 'v1',
      changes: [],
    });
    expect(rows.find((row) => row.id === approval.id)?.responseDiff).toBeNull();
    expect(rows.find((row) => row.id === otherStation.id)?.responseDiff).toBeNull();
    expect(rows.find((row) => row.id === settled.id)?.responseDiff).toBeNull();
  });

  it('settles every pending event on the station to approved-next on approval', async () => {
    const { table } = makeTable();
    const note = await table.record(noteInput());
    const change = await table.record(noteInput({ kind: 'direct-change' }));
    const other = await table.record(noteInput({ station: 'look' }));
    await table.record(noteInput({ outcome: 'changed-again' }));

    const updated = await table.settleDecision({
      editId: 'edit-1',
      station: 'captions',
      decision: 'approve',
    });
    expect(updated).toBe(2);
    const rows = await table.list();
    expect(rows.find((row) => row.id === note.id)?.outcome).toBe('approved-next');
    expect(rows.find((row) => row.id === change.id)?.outcome).toBe('approved-next');
    expect(rows.find((row) => row.id === other.id)?.outcome).toBe('pending');
    expect(rows.filter((row) => row.outcome === 'changed-again')).toHaveLength(1);
  });

  it('marks responded feedback changed-again on request-changes and direct-change, keeping notes pending', async () => {
    const { table } = makeTable();
    const awaitingRevision = await table.record(noteInput());
    const responded = await table.record(
      noteInput({ responseDiff: { fromVersionId: 'v1', toVersionId: 'v2', changes: [] } }),
    );

    expect(
      await table.settleDecision({
        editId: 'edit-1',
        station: 'captions',
        decision: 'request-changes',
      }),
    ).toBe(1);
    let rows = await table.list();
    expect(rows.find((row) => row.id === awaitingRevision.id)?.outcome).toBe('pending');
    expect(rows.find((row) => row.id === responded.id)?.outcome).toBe('changed-again');

    const awaitingDirect = await table.record(noteInput({ text: 'Fix this too.' }));
    const respondedDirect = await table.record(
      noteInput({ responseDiff: { fromVersionId: 'v2', toVersionId: 'v3', changes: [] } }),
    );
    expect(
      await table.settleDecision({
        editId: 'edit-1',
        station: 'captions',
        decision: 'direct-change',
      }),
    ).toBe(1);
    rows = await table.list();
    expect(rows.find((row) => row.id === awaitingDirect.id)?.outcome).toBe('pending');
    expect(rows.find((row) => row.id === respondedDirect.id)?.outcome).toBe('changed-again');
  });

  it('marks all pending feedback changed-again on redo, reopen and invalidate', async () => {
    for (const decision of ['redo', 'reopen', 'invalidate'] as const) {
      const { table } = makeTable();
      const first = await table.record(noteInput());
      const second = await table.record(noteInput({ text: 'Second note.' }));
      const updated = await table.settleDecision({
        editId: 'edit-1',
        station: 'captions',
        decision,
      });
      expect(updated, decision).toBe(2);
      const rows = await table.list();
      expect(rows.find((row) => row.id === first.id)?.outcome, decision).toBe('changed-again');
      expect(rows.find((row) => row.id === second.id)?.outcome, decision).toBe('changed-again');
    }
  });

  it('ignores pending feedback on another edit when settling', async () => {
    const { table } = makeTable();
    const otherEdit = await table.record(noteInput({ editId: 'edit-2' }));
    await table.record(noteInput());
    expect(
      await table.settleDecision({
        editId: 'edit-1',
        station: 'captions',
        decision: 'approve',
      }),
    ).toBe(1);
    const rows = await table.list();
    expect(rows.find((row) => row.id === otherEdit.id)?.outcome).toBe('pending');
  });
});

describe('FeedbackEventTable synced standalone events (P13.01)', () => {
  it('ingests a P9.12 event into the same table idempotently by id', async () => {
    const { table } = makeTable();
    const stationEvent = await table.record(noteInput());
    const synced = await table.ingestSynced({
      id: '00000000-0000-4000-8000-0000000000aa',
      kind: 'note',
      editId: '/workspace/edits/one',
      formatId: 'format-standalone',
      station: 'captions',
      authorId: 'user-sync',
      range: { start: 10, end: 20 },
      topic: 'captions',
      text: 'From the laptop.',
      responseDiff: { line: 'L01', take: 'take-2' },
      outcome: 'approved-next',
      createdAt: '2026-12-14T00:00:00.000Z',
    });
    expect(synced).toEqual({ id: '00000000-0000-4000-8000-0000000000aa', inserted: true });

    const duplicate = await table.ingestSynced({
      id: '00000000-0000-4000-8000-0000000000aa',
      kind: 'note',
      authorId: 'user-sync',
      text: 'Changed text must not overwrite the first event.',
    });
    expect(duplicate.inserted).toBe(false);

    const rows = await table.list();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(stationEvent);
    expect(rows[1]).toEqual({
      id: '00000000-0000-4000-8000-0000000000aa',
      editId: '/workspace/edits/one',
      formatId: 'format-standalone',
      station: 'captions',
      kind: 'note',
      authorId: 'user-sync',
      range: { start: 10, end: 20 },
      topic: 'captions',
      text: 'From the laptop.',
      responseDiff: { line: 'L01', take: 'take-2' },
      outcome: 'approved-next',
      createdAt: '2026-12-14T00:00:00.000Z',
    });
  });

  it('normalizes free standalone topics and unknown stations to the table vocabulary', async () => {
    const { table } = makeTable();
    await table.ingestSynced({
      id: '00000000-0000-4000-8000-0000000000bb',
      kind: 'redo',
      authorId: 'user-sync',
      topic: 'colour-grade-again',
      station: 'sound-mix',
      text: '   ',
    });
    await table.ingestSynced({
      id: '00000000-0000-4000-8000-0000000000cc',
      kind: 'approve',
      authorId: 'user-sync',
    });
    const rows = await table.list();
    expect(rows[0]).toMatchObject({
      editId: null,
      formatId: null,
      station: null,
      kind: 'redo',
      topic: 'other',
      text: '   ',
      range: null,
      responseDiff: null,
      outcome: 'pending',
      createdAt: BASE_TIME,
    });
    expect(rows[1]).toMatchObject({
      station: null,
      topic: null,
      text: '',
      outcome: 'pending',
    });
  });
});
