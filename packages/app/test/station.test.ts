import { describe, expect, it } from 'vitest';
import type { Note, NoteInput } from '@cutwright/schema';

import { ApiError, CLIENT_FAILURE_CODE } from '../src/api/client.js';
import type { ApiFinding } from '../src/api/findings.js';
import {
  approveNeedsConfirmation,
  applyStationStreamEvent,
  buildStationScopeNoteInput,
  canApproveStation,
  canRedoStation,
  canRequestChangesStation,
  canTakeHold,
  createStationFrameState,
  deriveHold,
  frameRangeLabel,
  isNoteResolved,
  mergeFrameRanges,
  nextStationAfter,
  parseNoteInput,
  presenceForState,
  roundCountLabel,
  seekFrameForFinding,
  seekFrameForJudgeProblem,
  sortDraftFindings,
  sortJudgeProblems,
  sortNotesForPanel,
  stationFrameReducer,
  stationShortcutForKey,
  validateRedoReason,
} from '../src/station/frame.js';
import type { StationFrameAction } from '../src/station/frame.js';
import {
  stationEnglishMessages,
  stationPersianMessages,
  translateStation,
} from '../src/station/messages.js';
import { findMissingKeys } from '../src/i18n/messages.js';
import { parseStationStreamEvent, parseStationStreamText } from '../src/station/stream.js';
import type { StationStreamEventView } from '../src/station/stream.js';
import type {
  DraftFindingView,
  JudgeProblemView,
  StationHoldView,
  StationSummary,
} from '../src/station/types.js';
import {
  addStationNote,
  approveStation,
  redoStation,
  releaseStationHold,
  requestStationChanges,
  takeStationHold,
} from '../src/station/actions.js';
import type { ApproveResult, StationApi } from '../src/station/api.js';

/**
 * The shared station frame (task P10.03): holds and presence, the notes
 * panel, approve / request changes / redo, changed ranges after an
 * invalidation, draft findings and judge problems linked to frames, the
 * round count, and the keyboard shortcuts. The server is not built yet
 * (P9.09), so the stream and API shapes are the frozen contract shapes
 * (`packages/server/src/contracts/stations.ts`, `plan/architecture.md`
 * section 12).
 */

const STATION: StationSummary = {
  id: 'station-captions',
  editId: 'edit-1',
  name: 'captions',
  state: 'awaiting-approval',
  ordinal: 4,
  rounds: 2,
};

const FINAL_STATION: StationSummary = {
  ...STATION,
  id: 'station-final',
  name: 'final',
  state: 'queued',
  ordinal: 6,
  rounds: 0,
};

/**
 * Builds one stored note fixture.
 *
 * @param overrides - Fields to change from the open-note default.
 * @returns The note.
 */
function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    stationId: STATION.id,
    authorId: 'user-sara',
    scope: 'range',
    startFrame: 96,
    endFrame: 192,
    topic: 'captions',
    text: 'Tighten this line.',
    resolvedByVersionId: null,
    createdAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one hold fixture.
 *
 * @param overrides - Fields to change from Sara's live hold.
 * @returns The hold.
 */
function makeHold(overrides: Partial<StationHoldView> = {}): StationHoldView {
  return {
    stationId: STATION.id,
    userId: 'user-sara',
    userName: 'Sara',
    acquiredAt: '2026-12-14T10:00:00.000Z',
    renewedAt: '2026-12-14T10:05:00.000Z',
    expiresAt: '2026-12-14T10:15:00.000Z',
    ...overrides,
  };
}

describe('station message catalogues', () => {
  it('have the same keys in English and Persian, with no em or en dash', () => {
    expect(findMissingKeys(stationEnglishMessages, stationPersianMessages)).toEqual([]);
    for (const text of [
      ...Object.values(stationEnglishMessages),
      ...Object.values(stationPersianMessages),
    ]) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });

  it('fills slots and keeps the Persian presence sentence translated', () => {
    expect(translateStation('en', 'station.hold.theirs', { name: 'Sara' })).toBe(
      'Sara is reviewing this station.',
    );
    expect(translateStation('fa', 'station.hold.theirs', { name: 'سارا' })).toContain('سارا');
    expect(translateStation('fa', 'station.hold.take')).toBe('گرفتن قفل ایستگاه');
    expect(translateStation('fa', 'station.hold.expired', { name: 'سارا' })).toBe(
      'مهلت قفل سارا تمام شده است.',
    );
    expect(translateStation('fa', 'station.notice.holdExpired')).toBe('مهلت قفل تمام شد.');
  });
});

describe('hold derivation and presence', () => {
  it("shows no hold, my hold, and another person's live hold", () => {
    const free = createStationFrameState({ viewerId: 'user-omar', station: STATION });
    expect(deriveHold(free, new Date('2026-12-14T10:06:00.000Z'))).toEqual({ kind: 'none' });
    expect(canTakeHold(free, new Date('2026-12-14T10:06:00.000Z'))).toBe(true);

    const mine = createStationFrameState({
      viewerId: 'user-sara',
      station: STATION,
      hold: makeHold(),
    });
    expect(deriveHold(mine, new Date('2026-12-14T10:06:00.000Z')).kind).toBe('mine');
    expect(canTakeHold(mine, new Date('2026-12-14T10:06:00.000Z'))).toBe(false);

    const theirs = createStationFrameState({
      viewerId: 'user-omar',
      station: STATION,
      hold: makeHold(),
    });
    expect(deriveHold(theirs, new Date('2026-12-14T10:06:00.000Z'))).toMatchObject({
      kind: 'theirs',
      expired: false,
    });
    expect(canTakeHold(theirs, new Date('2026-12-14T10:06:00.000Z'))).toBe(false);
  });

  it('lets a second person take over only after the hold expires', () => {
    const theirs = createStationFrameState({
      viewerId: 'user-omar',
      station: STATION,
      hold: makeHold(),
    });
    const afterExpiry = new Date('2026-12-14T10:15:01.000Z');
    expect(deriveHold(theirs, afterExpiry)).toMatchObject({ kind: 'theirs', expired: true });
    expect(canTakeHold(theirs, afterExpiry)).toBe(true);
  });

  it('lists presence once, holder first, viewers after', () => {
    const state = createStationFrameState({
      viewerId: 'user-omar',
      station: STATION,
      hold: makeHold(),
    });
    expect(presenceForState(state, ['user-omar', 'user-sara', 'user-sara'])).toEqual([
      { userId: 'user-sara', isViewer: false, isHolder: true },
      { userId: 'user-omar', isViewer: true, isHolder: false },
    ]);
  });
});

describe('station frame reducer', () => {
  it('applies a takeover notice for the previous holder and for everyone else', () => {
    const before = createStationFrameState({
      viewerId: 'user-sara',
      station: STATION,
      hold: makeHold(),
    });
    const omarHold = makeHold({ userId: 'user-omar', userName: 'Omar' });
    const after = stationFrameReducer(before, {
      type: 'holdTakenOver',
      hold: omarHold,
      previousUserId: 'user-sara',
    });
    expect(after.hold).toEqual(omarHold);
    expect(after.notice).toEqual({
      kind: 'holdTakenOver',
      previousUserId: 'user-sara',
      userId: 'user-omar',
    });

    const omarView = stationFrameReducer(
      createStationFrameState({ viewerId: 'user-omar', station: STATION, hold: makeHold() }),
      { type: 'holdTakenOver', hold: omarHold, previousUserId: 'user-sara' },
    );
    expect(omarView.notice?.kind).toBe('holdTakenOver');
  });

  it('clears an expired hold with a notice for its holder', () => {
    const before = createStationFrameState({
      viewerId: 'user-sara',
      station: STATION,
      hold: makeHold(),
    });
    const after = stationFrameReducer(before, {
      type: 'holdExpired',
      stationId: STATION.id,
      userId: 'user-sara',
    });
    expect(after.hold).toBeNull();
    expect(after.notice).toEqual({ kind: 'holdExpired', userId: 'user-sara' });
  });

  it('ignores hold and note events for another station', () => {
    const before = createStationFrameState({ viewerId: 'user-sara', station: STATION });
    const after = stationFrameReducer(before, {
      type: 'holdAcquired',
      hold: makeHold({ stationId: 'station-other' }),
    });
    expect(after).toBe(before);
    const noted = stationFrameReducer(before, {
      type: 'noteAdded',
      note: makeNote({ stationId: 'station-other' }),
    });
    expect(noted).toBe(before);
  });

  it('adds a note once even when the stream replays it, and resolves it by version', () => {
    const before = createStationFrameState({ viewerId: 'user-sara', station: STATION });
    const once = stationFrameReducer(before, { type: 'noteAdded', note: makeNote() });
    const twice = stationFrameReducer(once, { type: 'noteAdded', note: makeNote() });
    expect(twice.notes).toHaveLength(1);
    const resolved = stationFrameReducer(twice, {
      type: 'noteResolved',
      noteId: 'note-1',
      versionId: 'version-2',
    });
    expect(resolved.notes[0]?.resolvedByVersionId).toBe('version-2');
    const resolvedNote: Note | undefined = resolved.notes[0];
    expect(resolvedNote).toBeDefined();
    if (resolvedNote !== undefined) {
      expect(isNoteResolved(resolvedNote)).toBe(true);
    }
    expect(isNoteResolved(makeNote())).toBe(false);
  });

  it('moves through approve, request changes and redo states from the frozen transitions', () => {
    let state = createStationFrameState({ viewerId: 'user-sara', station: STATION });
    expect(canApproveStation(state)).toBe(true);
    expect(canRequestChangesStation(state)).toBe(true);
    expect(canRedoStation(state)).toBe(true);

    state = stationFrameReducer(state, { type: 'approveSucceeded', stationState: 'approved' });
    expect(state.stationState).toBe('approved');
    expect(canApproveStation(state)).toBe(false);

    let awaiting = createStationFrameState({ viewerId: 'user-sara', station: STATION });
    awaiting = stationFrameReducer(awaiting, { type: 'changesRequestedSucceeded' });
    expect(awaiting.stationState).toBe('changes-requested');

    awaiting = stationFrameReducer(awaiting, { type: 'redoSucceeded' });
    expect(awaiting.stationState).toBe('drafting');
    expect(awaiting.rounds).toBe(STATION.rounds + 1);
  });

  it('records action findings and clears them on the next success', () => {
    const finding: ApiFinding = {
      code: CLIENT_FAILURE_CODE,
      severity: 'error',
      message: 'Refused.',
      hint: 'Try again.',
    };
    let state = createStationFrameState({ viewerId: 'user-sara', station: STATION });
    state = stationFrameReducer(state, { type: 'actionFailed', findings: [finding] });
    expect(state.actionFindings).toEqual([finding]);
    state = stationFrameReducer(state, { type: 'actionSucceeded' });
    expect(state.actionFindings).toEqual([]);
  });
});

describe('changed ranges after an invalidation', () => {
  it('merges overlapping and adjacent ranges and drops empty ones', () => {
    expect(
      mergeFrameRanges([
        { start: 96, end: 192 },
        { start: 192, end: 240 },
        { start: 300, end: 300 },
        { start: 120, end: 130 },
        { start: -5, end: 10 },
      ]),
    ).toEqual([
      { start: 0, end: 10 },
      { start: 96, end: 240 },
    ]);
  });

  it('labels a range in the language digits', () => {
    expect(frameRangeLabel({ start: 96, end: 192 }, 'en')).toBe('Frames 96 to 192');
    expect(frameRangeLabel({ start: 96, end: 192 }, 'fa')).toContain('۹۶');
  });

  it('clears changed ranges when local approve succeeds after invalidation', () => {
    const invalidated = applyStationStreamEvent(
      createStationFrameState({ viewerId: 'user-sara', station: STATION }),
      {
        type: 'station.invalidated',
        edit: 'edit-1',
        station: STATION.id,
        name: 'captions',
        changedKeys: ['captions.json'],
        changedRanges: [{ start: 96, end: 192 }],
      },
    );
    expect(invalidated.invalidated).toBe(true);
    expect(invalidated.changedRanges).toEqual([{ start: 96, end: 192 }]);

    const approved = stationFrameReducer(invalidated, {
      type: 'approveSucceeded',
      stationState: 'approved',
    });
    expect(approved.stationState).toBe('approved');
    expect(approved.changedRanges).toEqual([]);
    expect(approved.invalidated).toBe(false);
  });

  it('clears changed ranges when a stream approve follows invalidation', () => {
    const invalidated = applyStationStreamEvent(
      createStationFrameState({ viewerId: 'user-omar', station: STATION }),
      {
        type: 'station.invalidated',
        edit: 'edit-1',
        station: STATION.id,
        name: 'captions',
        changedKeys: ['captions.json'],
        changedRanges: [{ start: 96, end: 192 }],
      },
    );
    expect(invalidated.invalidated).toBe(true);

    const approved = applyStationStreamEvent(invalidated, {
      type: 'station.changed',
      edit: 'edit-1',
      event: {
        id: 'event-approve',
        stationId: STATION.id,
        fromState: 'awaiting-approval',
        toState: 'approved',
        event: 'approve',
        actor: 'user:user-sara',
        reason: '',
        changedRanges: null,
        at: '2026-12-14T10:20:00.000Z',
      },
    });
    expect(approved.stationState).toBe('approved');
    expect(approved.changedRanges).toEqual([]);
    expect(approved.invalidated).toBe(false);
  });

  it('clears changed ranges and advances rounds on a stream redo (audit #5b m4)', () => {
    const invalidated = applyStationStreamEvent(
      createStationFrameState({ viewerId: 'user-omar', station: STATION }),
      {
        type: 'station.invalidated',
        edit: 'edit-1',
        station: STATION.id,
        name: 'captions',
        changedKeys: ['captions.json'],
        changedRanges: [{ start: 96, end: 192 }],
      },
    );
    expect(invalidated.rounds).toBe(STATION.rounds);

    const redone = applyStationStreamEvent(invalidated, {
      type: 'station.changed',
      edit: 'edit-1',
      event: {
        id: 'event-redo',
        stationId: STATION.id,
        fromState: 'awaiting-approval',
        toState: 'drafting',
        event: 'redo',
        actor: 'user:user-sara',
        reason: 'try again',
        changedRanges: null,
        at: '2026-12-14T10:25:00.000Z',
      },
    });
    expect(redone.stationState).toBe('drafting');
    expect(redone.changedRanges).toEqual([]);
    expect(redone.invalidated).toBe(false);
    expect(redone.rounds).toBe(STATION.rounds + 1);
  });
});

describe('stream events applied live', () => {
  it('applies hold, note, approval and invalidation events in arrival order', () => {
    let state = createStationFrameState({ viewerId: 'user-omar', station: STATION });
    const events: StationStreamEventView[] = [
      { type: 'hold.acquired', edit: 'edit-1', hold: makeHold() },
      { type: 'note.added', edit: 'edit-1', station: STATION.id, note: makeNote() },
      {
        type: 'station.changed',
        edit: 'edit-1',
        event: {
          id: 'event-1',
          stationId: STATION.id,
          fromState: 'awaiting-approval',
          toState: 'approved',
          event: 'approve',
          actor: 'user:user-sara',
          reason: '',
          changedRanges: null,
          at: '2026-12-14T10:20:00.000Z',
        },
      },
    ];
    for (const event of events) {
      state = applyStationStreamEvent(state, event);
    }
    expect(state.hold?.userId).toBe('user-sara');
    expect(state.notes).toHaveLength(1);
    expect(state.stationState).toBe('approved');

    const invalidated = applyStationStreamEvent(state, {
      type: 'station.invalidated',
      edit: 'edit-1',
      station: STATION.id,
      name: 'captions',
      changedKeys: ['captions.json'],
      changedRanges: [{ start: 96, end: 192 }],
    });
    expect(invalidated.stationState).toBe('awaiting-approval');
    expect(invalidated.changedRanges).toEqual([{ start: 96, end: 192 }]);
    expect(invalidated.invalidated).toBe(true);
  });

  it('parses stream JSON at the boundary and drops malformed events', () => {
    const good =
      '{"type":"hold.released","edit":"edit-1","station":"station-captions","userId":"user-sara"}';
    expect(parseStationStreamText(good)).toEqual({
      type: 'hold.released',
      edit: 'edit-1',
      station: 'station-captions',
      userId: 'user-sara',
    });
    expect(parseStationStreamText('not json')).toBeUndefined();
    expect(parseStationStreamEvent({ type: 'something.else', edit: 'edit-1' })).toBeUndefined();
    expect(
      parseStationStreamEvent({
        type: 'station.invalidated',
        edit: 'edit-1',
        station: STATION.id,
        name: 'not-a-station',
        changedKeys: [],
        changedRanges: [],
      }),
    ).toBeUndefined();
  });
});

describe('notes, findings, judge problems and rounds', () => {
  it('orders notes by creation time and validates a new note through the schema', () => {
    const later = makeNote({ id: 'note-2', createdAt: '2026-12-14T11:00:00.000Z' });
    const earlier = makeNote({ id: 'note-1', createdAt: '2026-12-14T10:00:00.000Z' });
    expect(sortNotesForPanel([later, earlier]).map((note) => note.id)).toEqual([
      'note-1',
      'note-2',
    ]);

    expect(buildStationScopeNoteInput('  Whole station note. ')).toEqual({
      scope: 'station',
      text: 'Whole station note.',
    });
    expect(parseNoteInput(buildStationScopeNoteInput('Fine'))).toMatchObject({ ok: true });
    expect(parseNoteInput({ scope: 'range', text: 'Missing frames.' }).ok).toBe(false);
    const rangeInput: NoteInput = { scope: 'range', startFrame: 96, endFrame: 192, text: 'Here.' };
    expect(parseNoteInput(rangeInput)).toMatchObject({ ok: true });
  });

  it('sorts findings and judge problems by their first frame, frameless last', () => {
    const laterFinding: DraftFindingView = { code: 'CR-E0002', message: 'Later.', frame: 300 };
    const findings: DraftFindingView[] = [
      laterFinding,
      { code: 'CR-E0001', message: 'No frame.' },
      { code: 'CR-E0003', message: 'Range.', startFrame: 96, endFrame: 192 },
    ];
    expect(sortDraftFindings(findings).map((finding) => finding.code)).toEqual([
      'CR-E0003',
      'CR-E0002',
      'CR-E0001',
    ]);
    const firstProblem: JudgeProblemView = { message: 'First problem.', frame: 10 };
    const problems: JudgeProblemView[] = [
      { message: 'Later problem.', startFrame: 300 },
      firstProblem,
    ];
    expect(sortJudgeProblems(problems).map((problem) => problem.message)).toEqual([
      'First problem.',
      'Later problem.',
    ]);
    expect(seekFrameForFinding(laterFinding)).toBe(300);
    expect(seekFrameForJudgeProblem(firstProblem)).toBe(10);
  });

  it('formats the round count in the language digits', () => {
    expect(roundCountLabel(2, 'en')).toBe('Round 2');
    expect(roundCountLabel(2, 'fa')).toContain('۲');
  });

  it('finds the next station in ordinal order and none after the last', () => {
    expect(nextStationAfter([FINAL_STATION, STATION], STATION.id)?.id).toBe(FINAL_STATION.id);
    expect(nextStationAfter([STATION, FINAL_STATION], FINAL_STATION.id)).toBeUndefined();
  });
});

describe('approve confirmation and redo reason', () => {
  it('needs confirmation only at final', () => {
    expect(approveNeedsConfirmation('final')).toBe(true);
    expect(approveNeedsConfirmation('captions')).toBe(false);
  });

  it('trims a one line redo reason and rejects an empty or two line one', () => {
    expect(validateRedoReason('  Start over. ')).toEqual({ ok: true, reason: 'Start over.' });
    expect(validateRedoReason('   ').ok).toBe(false);
    expect(validateRedoReason('first\nsecond').ok).toBe(false);
  });
});

describe('keyboard shortcuts', () => {
  const awaiting = {
    stationName: 'captions' as const,
    stationState: 'awaiting-approval' as const,
    hasNextStation: true,
  };

  it('maps A to approve, R to request changes and N to a new note outside fields', () => {
    expect(stationShortcutForKey({ key: 'a' }, awaiting)).toBe('approve');
    expect(stationShortcutForKey({ key: 'r' }, awaiting)).toBe('requestChanges');
    expect(stationShortcutForKey({ key: 'n' }, awaiting)).toBe('newNote');
  });

  it('never fires a letter shortcut while a field has focus or a modifier is held', () => {
    expect(stationShortcutForKey({ key: 'a', targetIsField: true }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'a', repeat: true }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'a', ctrlKey: true }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'a', altKey: true }, awaiting)).toBeUndefined();
  });

  it('uses Ctrl Enter at final instead of A, and Alt ArrowRight for the next station after approval', () => {
    const atFinal = { ...awaiting, stationName: 'final' as const };
    expect(stationShortcutForKey({ key: 'a' }, atFinal)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'Enter', ctrlKey: true }, atFinal)).toBe('approveFinal');
    expect(stationShortcutForKey({ key: 'Enter', ctrlKey: true }, awaiting)).toBeUndefined();

    const approved = { ...awaiting, stationState: 'approved' as const };
    expect(stationShortcutForKey({ key: 'ArrowRight', altKey: true }, approved)).toBe(
      'nextStation',
    );
    expect(stationShortcutForKey({ key: 'ArrowRight', altKey: true }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'a' }, approved)).toBeUndefined();
  });

  it('fires no shortcut while a station action is in flight', () => {
    // A second A press while the first approve is still sending must
    // not send a duplicate approve.
    const busy = { ...awaiting, busy: true };
    expect(stationShortcutForKey({ key: 'a' }, busy)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'r' }, busy)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'n' }, busy)).toBeUndefined();
    const busyFinal = { ...busy, stationName: 'final' as const };
    expect(stationShortcutForKey({ key: 'Enter', ctrlKey: true }, busyFinal)).toBeUndefined();
    const busyApproved = { ...busy, stationState: 'approved' as const };
    expect(
      stationShortcutForKey({ key: 'ArrowRight', altKey: true }, busyApproved),
    ).toBeUndefined();
    expect(stationShortcutForKey({ key: 'a' }, { ...awaiting, busy: false })).toBe('approve');
  });

  it('maps the A, R and N keys on a Persian layout by their physical code', () => {
    expect(stationShortcutForKey({ key: 'ش', code: 'KeyA' }, awaiting)).toBe('approve');
    expect(stationShortcutForKey({ key: 'ق', code: 'KeyR' }, awaiting)).toBe('requestChanges');
    expect(stationShortcutForKey({ key: 'ى', code: 'KeyN' }, awaiting)).toBe('newNote');
    expect(stationShortcutForKey({ key: 'ش', code: 'KeyA', repeat: true }, awaiting)).toBe(
      undefined,
    );
    expect(stationShortcutForKey({ key: 'ش', code: 'KeyA', targetIsField: true }, awaiting)).toBe(
      undefined,
    );
    // A Persian letter on another physical key is not a shortcut.
    expect(stationShortcutForKey({ key: 'س', code: 'KeyS' }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'ش' }, awaiting)).toBeUndefined();
  });

  it('reads the Latin letter a layout types before the physical code', () => {
    // AZERTY: the key labelled A sits at the physical KeyQ position.
    expect(stationShortcutForKey({ key: 'a', code: 'KeyQ' }, awaiting)).toBe('approve');
    expect(stationShortcutForKey({ key: 'q', code: 'KeyA' }, awaiting)).toBeUndefined();
    expect(stationShortcutForKey({ key: 'A', code: 'KeyA' }, awaiting)).toBe('approve');
  });
});

/**
 * A fake station API that records calls, so the action helpers are
 * tested without a server.
 */
class FakeStationApi implements StationApi {
  calls: string[] = [];
  failNext = false;

  /** Records the call and fails when the failure switch is on. */
  record(name: string): void {
    this.calls.push(name);
    if (this.failNext) {
      throw new ApiError([
        {
          code: CLIENT_FAILURE_CODE,
          severity: 'error',
          message: 'Refused.',
          hint: 'Try again.',
        },
      ]);
    }
  }

  listStations(): Promise<StationSummary[]> {
    return Promise.resolve([STATION]);
  }

  notes(): Promise<Note[]> {
    return Promise.resolve([]);
  }

  addNote(stationId: string, input: NoteInput): Promise<Note> {
    this.record(`addNote:${stationId}:${input.scope}`);
    return Promise.resolve(makeNote({ scope: input.scope, text: input.text }));
  }

  hold(): Promise<StationHoldView> {
    this.record('hold');
    return Promise.resolve(makeHold());
  }

  release(): Promise<void> {
    this.record('release');
    return Promise.resolve();
  }

  approve(): Promise<ApproveResult> {
    this.record('approve');
    return Promise.resolve({
      stationId: STATION.id,
      state: 'approved',
      nextStationId: FINAL_STATION.id,
    });
  }

  requestChanges(): Promise<void> {
    this.record('requestChanges');
    return Promise.resolve();
  }

  redo(): Promise<void> {
    this.record('redo');
    return Promise.resolve();
  }
}

describe('station actions through the API', () => {
  it('takes and releases the hold and dispatches the new hold', async () => {
    const api = new FakeStationApi();
    const actions: StationFrameAction[] = [];
    const dispatch = (action: StationFrameAction): void => {
      actions.push(action);
    };
    await expect(takeStationHold(api, STATION.id, dispatch)).resolves.toBe(true);
    expect(actions).toContainEqual({ type: 'holdAcquired', hold: makeHold() });
    actions.length = 0;
    await expect(releaseStationHold(api, STATION.id, 'user-sara', dispatch)).resolves.toBe(true);
    expect(actions).toContainEqual({
      type: 'holdReleased',
      stationId: STATION.id,
      userId: 'user-sara',
    });
  });

  it('approves in one call and returns the next station the server names', async () => {
    const api = new FakeStationApi();
    const actions: StationFrameAction[] = [];
    const result = await approveStation(api, STATION.id, (action) => {
      actions.push(action);
    });
    expect(result?.nextStationId).toBe(FINAL_STATION.id);
    expect(api.calls).toEqual(['approve']);
    expect(actions).toContainEqual({ type: 'approveSucceeded', stationState: 'approved' });
  });

  it('sends request changes with its note and redo with its reason', async () => {
    const api = new FakeStationApi();
    const actions: StationFrameAction[] = [];
    const dispatch = (action: StationFrameAction): void => {
      actions.push(action);
    };
    await expect(
      requestStationChanges(api, STATION.id, dispatch, buildStationScopeNoteInput('Fix it.')),
    ).resolves.toBe(true);
    expect(api.calls).toEqual([`addNote:${STATION.id}:station`, 'requestChanges']);

    api.calls.length = 0;
    await expect(redoStation(api, STATION.id, 'Start over.', dispatch)).resolves.toBe(true);
    expect(api.calls).toEqual(['redo']);
  });

  it('refuses an empty redo reason without calling the API', async () => {
    const api = new FakeStationApi();
    await expect(redoStation(api, STATION.id, '  ', () => undefined)).resolves.toBe(false);
    expect(api.calls).toEqual([]);
  });

  it('adds a note through the API and dispatches it', async () => {
    const api = new FakeStationApi();
    const actions: StationFrameAction[] = [];
    await expect(
      addStationNote(api, STATION.id, buildStationScopeNoteInput('Hello.'), (action) => {
        actions.push(action);
      }),
    ).resolves.toBe(true);
    expect(actions.some((action) => action.type === 'noteAdded')).toBe(true);
  });

  it('dispatches the findings of a refused call instead of throwing', async () => {
    const api = new FakeStationApi();
    api.failNext = true;
    const actions: StationFrameAction[] = [];
    await expect(
      takeStationHold(api, STATION.id, (action) => {
        actions.push(action);
      }),
    ).resolves.toBe(false);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe('actionFailed');
  });
});
