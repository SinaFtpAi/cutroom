import { describe, expect, it } from 'vitest';

import { frameRange, toFrame } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

import {
  CSRF_HEADER_NAME,
  InMemorySyncEventStore,
  StationService,
  createServerApp,
} from '../src/index.js';
import type { InsertFeedbackEventInput } from '../src/index.js';
import {
  feedbackRangeForDirectChange,
  feedbackRangeForNote,
  feedbackTopicForDirectChange,
} from '../src/stations/index.js';
import { FeedbackEventTable } from '../../learn/src/feedback/index.js';
import type { FeedbackEventRow } from '../../learn/src/feedback/index.js';

/** Fixed edit id every seeded edit in this file uses. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed format id the seeded edit belongs to. */
const FORMAT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000f1';
/** Fixed project id every seeded edit belongs to. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';
/** Fixed clock used by the station service and feedback table. */
const FIXED_NOW = '2026-12-15T09:00:00.000Z';
/** Password shared by sync accounts in this file. */
const SYNC_PASSWORD = 'correct horse battery';
/** One client event id for the sync route test. */
const SYNC_EVENT_ID = '00000000-0000-4000-8000-0000000000aa';

/**
 * One story edit spec in the shape of `examples/story-min/edit.yaml`.
 *
 * @returns A fresh spec object each call, so tests never share mutation.
 */
function storySpec(): Record<string, unknown> {
  return {
    version: 1,
    kind: 'story',
    preset: 'demo2/story',
    title: 'Minimal story example',
    sources: [{ id: 'A', path: 'footage/story-min.mov' }],
    script: 'script.yaml',
    takes: { from: 'auto' },
    segments: [
      {
        id: 'L01',
        source: 'A',
        in: 0,
        out: 3.6,
        shots: [{ at: 0, layout: 'F', zoom: 1 }],
      },
      {
        id: 'L02',
        source: 'A',
        in: 4.4,
        out: 8.1,
        shots: [{ at: 4.4, layout: 'S', zoom: 1 }],
      },
    ],
    cues: [
      { block: 'card-intro', at: { seconds: 0 }, layer: 'front' },
      { block: 'card-outro', at: { seconds: 6 }, layer: 'front' },
    ],
  };
}

/**
 * Builds a station service and feedback table sharing one fixed clock.
 *
 * @returns The service and its feedback table.
 */
function makeFeedbackService(): {
  service: StationService;
  feedback: FeedbackEventTable;
} {
  let idCount = 0;
  const now = (): Date => new Date(FIXED_NOW);
  const feedback = new FeedbackEventTable({
    now,
    idFactory: () => `fb-${String(++idCount)}`,
  });
  const service = new StationService({ now, feedbackEvents: feedback });
  return { service, feedback };
}

/**
 * Seeds the story edit above and returns its stations in line order.
 *
 * @param service - The service under test.
 * @returns The created station records.
 */
async function seedStory(service: StationService) {
  return service.createEditStations({
    editId: EDIT_ID,
    projectId: PROJECT_ID,
    title: 'Minimal story example',
    kind: 'story',
    formatId: FORMAT_ID,
    spec: storySpec(),
    authorId: 'creator-1',
  });
}

/**
 * Finds one seeded station record by name.
 *
 * @param stations - Station records to search.
 * @param name - Station name to find.
 * @returns The matching record.
 */
function stationNamed(
  stations: Awaited<ReturnType<typeof seedStory>>,
  name: StationName,
): (typeof stations)[number] {
  const found = stations.find((station) => station.name === name);
  if (found === undefined) {
    throw new Error(`no station named ${name}`);
  }
  return found;
}

/**
 * Filters feedback rows to one station.
 *
 * @param rows - Feedback table rows.
 * @param station - Station name to keep.
 * @returns The matching rows in write order.
 */
function rowsAtStation(
  rows: readonly FeedbackEventRow[],
  station: StationName,
): FeedbackEventRow[] {
  return rows.filter((row) => row.station === station);
}

/**
 * Sync store that also ingests accepted feedback events into the shared
 * feedback table through the station service (the P13.01 wiring seam
 * for P9.12: the app owns one station service, so the sync accept path
 * delegates to its `ingestSyncedFeedbackEvent`).
 */
class SharedFeedbackSyncStore extends InMemorySyncEventStore {
  /** Station service whose feedback table accepted sync events land in. */
  readonly #stationService: StationService;

  /**
   * @param stationService - Service to ingest accepted events through.
   * @param now - Clock for server-stamped event times.
   */
  constructor(stationService: StationService, now: () => Date) {
    super(now);
    this.#stationService = stationService;
  }

  /**
   * Stores one feedback event through the P9.12 store and ingests it into
   * the shared feedback table by its event id.
   *
   * @param input - The validated event plus its session author.
   * @returns The stored event id.
   */
  override async insertFeedbackEvent(input: InsertFeedbackEventInput): Promise<string> {
    const id = await super.insertFeedbackEvent(input);
    const stored = this.listFeedbackEvents().find((event) => event.id === id);
    if (stored !== undefined) {
      await this.#stationService.ingestSyncedFeedbackEvent({
        id: stored.id,
        kind: stored.kind,
        authorId: stored.authorId,
        createdAt: stored.createdAt,
        text: stored.text,
        ...(stored.editId === undefined ? {} : { editId: stored.editId }),
        ...(stored.formatId === undefined ? {} : { formatId: stored.formatId }),
        ...(stored.station === undefined ? {} : { station: stored.station }),
        ...(stored.range === undefined ? {} : { range: stored.range }),
        ...(stored.topic === undefined ? {} : { topic: stored.topic }),
        ...(stored.responseDiff === undefined ? {} : { responseDiff: stored.responseDiff }),
        ...(stored.outcome === undefined ? {} : { outcome: stored.outcome }),
      });
    }
    return id;
  }
}

describe('feedback field mappers (P13.01)', () => {
  it('maps every note scope to the stored frame range', () => {
    expect(feedbackRangeForNote({ scope: 'range', startFrame: 30, endFrame: 60 })).toEqual({
      start: 30,
      end: 60,
    });
    expect(feedbackRangeForNote({ scope: 'frame', startFrame: 12 })).toEqual({
      start: 12,
      end: 13,
    });
    expect(feedbackRangeForNote({ scope: 'caption' })).toBeNull();
    expect(feedbackRangeForNote({ scope: 'take' })).toBeNull();
    expect(feedbackRangeForNote({ scope: 'station' })).toBeNull();
  });

  it('maps every direct change kind to a topic and keeps its first changed range', () => {
    expect(feedbackTopicForDirectChange({ kind: 'caption-text', caption: 'L01', text: 'x' })).toBe(
      'captions',
    );
    expect(feedbackTopicForDirectChange({ kind: 'cut-nudge', cut: 'L01.out', frames: 5 })).toBe(
      'cut',
    );
    expect(feedbackTopicForDirectChange({ kind: 'cue-toggle', cue: 'c1', enabled: false })).toBe(
      'graphics',
    );
    expect(feedbackTopicForDirectChange({ kind: 'take', line: 'L01', take: 't2' })).toBe('other');
    expect(feedbackRangeForDirectChange([frameRange(toFrame(0), toFrame(108))])).toEqual({
      start: 0,
      end: 108,
    });
    expect(feedbackRangeForDirectChange(null)).toBeNull();
  });
});

describe('station feedback events (P13.01)', () => {
  it('writes exactly the note and approval events of a full station round with outcomes', async () => {
    const { service, feedback } = makeFeedbackService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    const initialVersionId = (await service.latestVersion(EDIT_ID)).id;

    await service.addNote(script.id, 'approver-1', {
      scope: 'range',
      startFrame: 30,
      endFrame: 60,
      topic: 'cut',
      text: 'Trim the pause in the middle.',
    });
    await service.requestChangesStation(script.id, 'approver-1', 'tighten the cut');
    const revised = await service.reviseStation(script.id);
    await service.approveStation(script.id, 'approver-1', 'Ready for takes.');

    const events = await feedback.list();
    expect(events).toEqual([
      {
        id: 'fb-1',
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'script',
        kind: 'note',
        authorId: 'approver-1',
        range: { start: 30, end: 60 },
        topic: 'cut',
        text: 'Trim the pause in the middle.',
        responseDiff: {
          fromVersionId: initialVersionId,
          toVersionId: revised.draftVersionId,
          changes: [],
        },
        outcome: 'approved-next',
        createdAt: FIXED_NOW,
      },
      {
        id: 'fb-2',
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'script',
        kind: 'approve',
        authorId: 'approver-1',
        range: null,
        topic: null,
        text: 'Ready for takes.',
        responseDiff: null,
        outcome: 'pending',
        createdAt: FIXED_NOW,
      },
    ]);
  });

  it('marks a revision changed-again when another round follows, and the next one approved-next', async () => {
    const { service, feedback } = makeFeedbackService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    const initialVersionId = (await service.latestVersion(EDIT_ID)).id;

    await service.addNote(script.id, 'approver-1', {
      scope: 'frame',
      startFrame: 5,
      text: 'Brighten this frame.',
    });
    await service.requestChangesStation(script.id, 'approver-1', 'first pass');
    const firstRevision = await service.reviseStation(script.id);
    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      topic: 'sound',
      text: 'Lower the music bed.',
    });
    await service.requestChangesStation(script.id, 'approver-1', 'second pass');
    const secondRevision = await service.reviseStation(script.id);
    await service.approveStation(script.id, 'approver-1');

    const notes = (await feedback.list()).filter((row) => row.kind === 'note');
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({
      kind: 'note',
      range: { start: 5, end: 6 },
      topic: null,
      text: 'Brighten this frame.',
      responseDiff: {
        fromVersionId: initialVersionId,
        toVersionId: firstRevision.draftVersionId,
        changes: [],
      },
      outcome: 'changed-again',
    });
    expect(notes[1]).toMatchObject({
      kind: 'note',
      range: null,
      topic: 'sound',
      text: 'Lower the music bed.',
      responseDiff: {
        fromVersionId: firstRevision.draftVersionId,
        toVersionId: secondRevision.draftVersionId,
        changes: [],
      },
      outcome: 'approved-next',
    });
  });

  it('writes a direct-change event with its range, topic, text and spec diff, and resolves pending notes', async () => {
    const { service, feedback } = makeFeedbackService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');
    const beforeVersionId = (await service.latestVersion(EDIT_ID)).id;

    await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L01',
      text: 'Fix this word.',
    });
    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'fixed words',
    });
    const expectedDiff = {
      fromVersionId: beforeVersionId,
      toVersionId: result.versionId,
      changes: [
        {
          path: 'captions',
          kind: 'added',
          after: { overrides: { L01: [[2, 'fixed words']] } },
        },
      ],
    };
    await service.approveStation(captions.id, 'approver-1', 'good');

    const rows = rowsAtStation(await feedback.list(), 'captions');
    expect(rows).toEqual([
      {
        id: 'fb-3',
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'captions',
        kind: 'note',
        authorId: 'sara-1',
        range: null,
        topic: null,
        text: 'Fix this word.',
        responseDiff: expectedDiff,
        outcome: 'approved-next',
        createdAt: FIXED_NOW,
      },
      {
        id: 'fb-4',
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'captions',
        kind: 'direct-change',
        authorId: 'sara-1',
        range: { start: 0, end: 108 },
        topic: 'captions',
        text: 'caption-text L01: fixed words',
        responseDiff: expectedDiff,
        outcome: 'approved-next',
        createdAt: FIXED_NOW,
      },
      {
        id: 'fb-5',
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'captions',
        kind: 'approve',
        authorId: 'approver-1',
        range: null,
        topic: null,
        text: 'good',
        responseDiff: null,
        outcome: 'pending',
        createdAt: FIXED_NOW,
      },
    ]);
  });

  it('writes a redo event with its reason and marks the earlier pending note changed-again', async () => {
    const { service, feedback } = makeFeedbackService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'The opening take feels slow.',
    });
    await service.redoStation(script.id, 'approver-1', 'wrong opening take');

    await service.approveStation(script.id, 'approver-1');

    const rows = rowsAtStation(await feedback.list(), 'script');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      kind: 'note',
      text: 'The opening take feels slow.',
      responseDiff: null,
      outcome: 'changed-again',
    });
    expect(rows[1]).toEqual({
      id: 'fb-2',
      editId: EDIT_ID,
      formatId: FORMAT_ID,
      station: 'script',
      kind: 'redo',
      authorId: 'approver-1',
      range: null,
      topic: null,
      text: 'wrong opening take',
      responseDiff: null,
      outcome: 'approved-next',
      createdAt: FIXED_NOW,
    });
    expect(rows[2]).toMatchObject({ kind: 'approve', outcome: 'pending' });
  });

  it('marks an earlier approval changed-again when a note reopens the station', async () => {
    const { service, feedback } = makeFeedbackService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    await service.approveStation(script.id, 'approver-1');

    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'This line came back wrong.',
    });

    const rows = rowsAtStation(await feedback.list(), 'script');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'approve', outcome: 'changed-again' });
    expect(rows[1]).toMatchObject({
      kind: 'note',
      text: 'This line came back wrong.',
      outcome: 'pending',
    });
  });

  it('exposes a default service feedback table through listFeedbackEvents', async () => {
    const service = new StationService({ now: () => new Date(FIXED_NOW) });
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'A note on the default table.',
    });
    await service.approveStation(script.id, 'approver-1');

    const rows = await service.listFeedbackEvents();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      editId: EDIT_ID,
      formatId: FORMAT_ID,
      station: 'script',
      kind: 'note',
      authorId: 'approver-1',
      text: 'A note on the default table.',
      outcome: 'approved-next',
    });
    expect(rows[1]).toMatchObject({ kind: 'approve', authorId: 'approver-1' });
  });
});

describe('synced standalone feedback events (P13.01 with P9.12)', () => {
  it('accepts a synced event through POST /api/feedback-events into the same table as station events', async () => {
    let idCount = 0;
    const now = (): Date => new Date(FIXED_NOW);
    const feedback = new FeedbackEventTable({
      now,
      idFactory: () => `fb-${String(++idCount)}`,
    });
    const stationService = new StationService({ now, feedbackEvents: feedback });
    const syncEventStore = new SharedFeedbackSyncStore(stationService, now);
    const app = createServerApp({ now, stationService, syncEventStore });
    try {
      await app.serverService.createUser({
        name: 'sync-operator',
        displayName: 'Sync Operator',
        password: SYNC_PASSWORD,
        role: 'operator',
        isAdmin: false,
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'sync-operator', password: SYNC_PASSWORD },
      });
      expect(login.statusCode, login.body).toBe(200);
      const loginBody = JSON.parse(login.body) as {
        result: { csrfToken: string; user: { id: string } };
      };
      const setCookie = login.headers['set-cookie'];
      const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
      const cookie = cookieLine.split(';')[0] ?? '';
      const userId = loginBody.result.user.id;

      const payload = {
        id: SYNC_EVENT_ID,
        kind: 'note',
        text: 'From the laptop.',
        station: 'captions',
        topic: 'colour-grade-again',
        editId: '/workspace/edits/one',
        authorId: 'claimed-laptop',
      };
      const first = await app.inject({
        method: 'POST',
        url: '/api/feedback-events',
        headers: { cookie, [CSRF_HEADER_NAME]: loginBody.result.csrfToken },
        payload,
      });
      expect(first.statusCode, first.body).toBe(200);
      const resent = await app.inject({
        method: 'POST',
        url: '/api/feedback-events',
        headers: { cookie, [CSRF_HEADER_NAME]: loginBody.result.csrfToken },
        payload,
      });
      expect(resent.statusCode, resent.body).toBe(200);

      const stations = await stationService.createEditStations({
        editId: EDIT_ID,
        projectId: PROJECT_ID,
        title: 'Minimal story example',
        kind: 'story',
        formatId: FORMAT_ID,
        spec: storySpec(),
        authorId: 'creator-1',
      });
      await stationService.addNote(stationNamed(stations, 'script').id, 'approver-1', {
        scope: 'station',
        text: 'Station note.',
      });

      const rows = await stationService.listFeedbackEvents();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        id: SYNC_EVENT_ID,
        editId: '/workspace/edits/one',
        formatId: null,
        station: 'captions',
        kind: 'note',
        authorId: userId,
        range: null,
        topic: 'other',
        text: 'From the laptop.',
        responseDiff: null,
        outcome: 'pending',
      });
      expect(rows[1]).toMatchObject({
        editId: EDIT_ID,
        formatId: FORMAT_ID,
        station: 'script',
        kind: 'note',
        authorId: 'approver-1',
        text: 'Station note.',
      });
    } finally {
      await app.close();
    }
  });
});
