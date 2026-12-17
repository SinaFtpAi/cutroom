import { describe, expect, it, vi } from 'vitest';

import { CutwrightError } from '@cutwright/core';
import { EditSchema } from '@cutwright/schema';

import {
  DIRECT_CHANGE_CONFLICT_CODE,
  DIRECT_CHANGE_INVALID_CODE,
  EDIT_NOT_FOUND_CODE,
  HOLD_IDLE_TIMEOUT_SECONDS,
  InMemoryStationStore,
  STATION_NOT_FOUND_CODE,
  STATION_TRANSITION_CODE,
  StationService,
  applyDirectChangeToSpec,
  canonicalJson,
  changedOutputKeys,
  computeStationOutputHashes,
} from '../src/index.js';
import type { StationName, StationStreamEvent } from '../src/index.js';

/** Fixed edit id every seeded edit in this file uses. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed project id every seeded edit belongs to. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/**
 * One story edit spec in the shape of `examples/story-min/edit.yaml`:
 * two inline segments, auto takes, one graphics cue.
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
 * Builds a station service on a controllable clock.
 *
 * @returns The service plus a way to move its clock forward.
 */
function makeService(): { service: StationService; advanceSeconds: (seconds: number) => void } {
  let now = new Date('2026-12-14T10:00:00.000Z');
  const service = new StationService({
    now: () => now,
  });
  return {
    service,
    advanceSeconds: (seconds: number): void => {
      now = new Date(now.getTime() + seconds * 1000);
    },
  };
}

/**
 * Builds a station service on a controllable clock with a fake event
 * hub that captures every published station event.
 *
 * @returns The service, the captured events and a clock advancer.
 */
function makeServiceWithHub(): {
  service: StationService;
  captured: StationStreamEvent[];
  advanceSeconds: (seconds: number) => void;
} {
  let now = new Date('2026-12-14T10:00:00.000Z');
  const captured: StationStreamEvent[] = [];
  const service = new StationService({
    now: () => now,
    eventHub: {
      publishStation: (projectId: string, event: StationStreamEvent) => {
        captured.push(event);
        return Promise.resolve({
          seq: captured.length,
          at: '2026-12-14T10:00:00.000Z',
          projectId,
          editId: event.edit,
          userId: null,
          event,
        });
      },
    },
  });
  return {
    service,
    captured,
    advanceSeconds: (seconds: number): void => {
      now = new Date(now.getTime() + seconds * 1000);
    },
  };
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
 * Extracts the finding code of a rejected promise, failing otherwise.
 *
 * @param promise - The promise expected to reject with a finding.
 * @returns The finding code.
 */
async function findingCodeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the promise to reject');
}

describe('stations per format (P9.09a)', () => {
  it('creates the five story stations from the format default, skipping takes and look', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    expect(stations.map((station) => station.name)).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
    expect(stations.map((station) => station.ordinal)).toEqual([0, 1, 2, 3, 4]);
    expect(stations.every((station) => station.state === 'queued')).toBe(true);
  });

  it('lets a preset stations list override the format default', async () => {
    const { service } = makeService();
    const stations = await service.createEditStations({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Custom line',
      kind: 'reel',
      presetStations: ['takes', 'final'],
      spec: storySpec(),
      authorId: 'creator-1',
    });
    expect(stations.map((station) => station.name)).toEqual(['takes', 'final']);
  });

  it('records the creation event with a null from-state and event', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const events = await service.listEvents(stationNamed(stations, 'script').id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ fromState: null, event: null, toState: 'queued' });
  });

  it('refuses to seed the same edit twice', async () => {
    const { service } = makeService();
    await seedStory(service);
    await expect(seedStory(service)).rejects.toMatchObject({
      finding: { code: DIRECT_CHANGE_INVALID_CODE },
    });
  });
});

describe('manual drafter and approval chain (P9.09a)', () => {
  it('drafts the current spec to awaiting-approval with every transition recorded', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');

    const drafted = await service.runManualDraft(script.id);
    expect(drafted.state).toBe('awaiting-approval');
    expect(drafted.draftVersionId).not.toBeNull();

    const events = await service.listEvents(script.id);
    expect(events.map((event) => [event.fromState, event.event, event.toState])).toEqual([
      [null, null, 'queued'],
      ['queued', 'start-draft', 'drafting'],
      ['drafting', 'drafted', 'rendering'],
      ['rendering', 'rendered', 'checking'],
      ['checking', 'checks-passed', 'awaiting-approval'],
    ]);
  });

  it('approves, stores the approved version and output hashes, and starts the next station', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    const roughCut = stationNamed(stations, 'rough-cut');
    await service.runManualDraft(script.id);

    const approved = await service.approveStation(script.id, 'approver-1', 'looks right');
    expect(approved.state).toBe('approved');
    expect(approved.approvedVersionId).toBe(approved.draftVersionId);
    expect(Object.keys(approved.outputHashes).length).toBeGreaterThan(0);
    for (const hash of Object.values(approved.outputHashes)) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }

    // Approval starts the next station at once (factory section 3.1).
    const next = await service.getStation(roughCut.id);
    expect(next.state).toBe('awaiting-approval');
  });

  it('refuses approval outside awaiting-approval', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    expect(await findingCodeOf(service.approveStation(script.id, 'approver-1'))).toBe(
      STATION_TRANSITION_CODE,
    );
  });

  it('answers an unknown station with the not-found code', async () => {
    const { service } = makeService();
    expect(await findingCodeOf(service.getStation('no-such-station'))).toBe(STATION_NOT_FOUND_CODE);
  });

  it('answers a missing head version with CR-E9624, not a plain error (fix round)', async () => {
    const store = new InMemoryStationStore();
    const service = new StationService({ store });
    await seedStory(service);
    const edit = await store.getEdit(EDIT_ID);
    if (edit === undefined) {
      throw new Error('seeded edit missing');
    }
    // Point the head at a version the store never wrote.
    await store.saveEdit({ ...edit, latestVersionId: 'no-such-version' });
    expect(await findingCodeOf(service.latestVersion(EDIT_ID))).toBe(EDIT_NOT_FOUND_CODE);
  });

  it('runs a story through every station by approvals alone', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    for (const station of stations) {
      const current = await service.getStation(station.id);
      expect(current.state, station.name).toBe('awaiting-approval');
      await service.approveStation(station.id, 'approver-1');
    }
    const after = await service.listStationsForEdit(EDIT_ID);
    expect(after.every((station) => station.state === 'approved')).toBe(true);
  });
});

describe('change requests, revision, redo and check rounds (P9.09a)', () => {
  it('revises after a change request and resolves its notes on the revision version', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'Line 4 says too much.',
    });

    const requested = await service.requestChangesStation(script.id, 'approver-1', 'shorten');
    expect(requested.state).toBe('changes-requested');

    const revised = await service.reviseStation(script.id);
    expect(revised.state).toBe('awaiting-approval');
    expect(revised.draftVersionId).not.toBe(requested.draftVersionId);

    const notes = await service.listNotes(script.id);
    expect(notes[0]?.resolvedByVersionId).toBe(revised.draftVersionId);
    const events = await service.listEvents(script.id);
    expect(events.map((event) => event.event)).toContain('start-revision');
    expect(events.map((event) => event.event)).toContain('revised');
  });

  it('a refused revision writes no version and keeps the draft pointer (fix round)', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    const roughCut = stationNamed(stations, 'rough-cut');
    await service.runManualDraft(script.id);
    const before = await service.listVersions(EDIT_ID);
    const headId = (await service.latestVersion(EDIT_ID)).id;

    // From awaiting-approval and from queued, revise cannot proceed:
    // neither the appended version nor the draft pointer may move.
    expect(await findingCodeOf(service.reviseStation(script.id))).toBe(STATION_TRANSITION_CODE);
    expect(await findingCodeOf(service.reviseStation(roughCut.id))).toBe(STATION_TRANSITION_CODE);
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length);
    expect((await service.latestVersion(EDIT_ID)).id).toBe(headId);
    expect((await service.getStation(script.id)).draftVersionId).toBe(before.at(-1)?.id);
    expect((await service.getStation(roughCut.id)).state).toBe('queued');
  });

  it('redoes only with a reason and lands back awaiting approval', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);

    expect(await findingCodeOf(service.redoStation(script.id, 'approver-1', '  '))).toBe(
      DIRECT_CHANGE_INVALID_CODE,
    );
    const redone = await service.redoStation(script.id, 'approver-1', 'wrong opening take');
    expect(redone.state).toBe('awaiting-approval');
    expect(redone.rounds).toBe(0);
    const events = await service.listEvents(script.id);
    expect(events.at(-4)?.event).toBe('redo');
    expect(events.at(-4)?.reason).toContain('wrong opening take');
  });

  it('sends a failed draft back at most twice, then shows it with its rounds', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    // Pause the manual draft at checking so the check rounds can run.
    await service.runManualDraft(script.id, 'server', { pauseAtChecking: true });

    const first = await service.recordChecksFailed(script.id);
    expect(first.state).toBe('revising');
    expect(first.rounds).toBe(1);

    await service.reviseStation(script.id, 'server', { pauseAtChecking: true });
    const second = await service.recordChecksFailed(script.id);
    expect(second.state).toBe('revising');
    expect(second.rounds).toBe(2);

    await service.reviseStation(script.id, 'server', { pauseAtChecking: true });
    // The fix rounds ran out: the draft is shown, never hidden (factory 3.2).
    const shown = await service.recordChecksFailed(script.id);
    expect(shown.state).toBe('awaiting-approval');
    expect(shown.rounds).toBe(2);
  });

  it('resets fix rounds on a requested-changes revision, keeping them on revising (fix round)', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id, 'server', { pauseAtChecking: true });

    // Spend both fix rounds through the revising path (rounds accumulate).
    await service.recordChecksFailed(script.id);
    await service.reviseStation(script.id, 'server', { pauseAtChecking: true });
    const secondFail = await service.recordChecksFailed(script.id);
    expect(secondFail.rounds).toBe(2);
    await service.reviseStation(script.id, 'server', { pauseAtChecking: true });
    const shown = await service.recordChecksFailed(script.id);
    expect(shown.state).toBe('awaiting-approval');
    expect(shown.rounds).toBe(2);

    // A person sends it back: the next revision is a new draft cycle.
    await service.requestChangesStation(script.id, 'approver-1', 'start over');
    const revising = await service.reviseStation(script.id, 'server', {
      pauseAtChecking: true,
    });
    expect(revising.rounds).toBe(0);

    // One failure now goes back to revising instead of showing at once.
    const failedAgain = await service.recordChecksFailed(script.id);
    expect(failedAgain.state).toBe('revising');
    expect(failedAgain.rounds).toBe(1);
  });
});

describe('holds with presence and expiry (P9.09b)', () => {
  it('acquires, renews and releases a hold, expiring after 10 idle minutes', async () => {
    const { service, advanceSeconds } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');

    const hold = await service.acquireHold(script.id, 'sara-1');
    expect(hold.userId).toBe('sara-1');
    expect((new Date(hold.expiresAt).getTime() - new Date(hold.renewedAt).getTime()) / 1000).toBe(
      HOLD_IDLE_TIMEOUT_SECONDS,
    );

    advanceSeconds(300);
    const renewed = await service.acquireHold(script.id, 'sara-1');
    expect(renewed.acquiredAt).toBe(hold.acquiredAt);
    expect(new Date(renewed.expiresAt).getTime()).toBeGreaterThan(
      new Date(hold.expiresAt).getTime(),
    );

    advanceSeconds(HOLD_IDLE_TIMEOUT_SECONDS + 1);
    expect(await service.getHold(script.id)).toBeUndefined();
    const released = await service.expireStaleHolds();
    expect(released.map((entry) => entry.userId)).toEqual(['sara-1']);
  });

  it('refuses a second holder while the hold is live, naming the holder', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.acquireHold(script.id, 'sara-1');

    let holderId: unknown;
    try {
      await service.acquireHold(script.id, 'omid-2');
    } catch (error) {
      if (error instanceof CutwrightError) {
        holderId = error.finding.data?.holderId;
        expect(error.finding.code).toBe('CR-E9622');
      }
    }
    expect(holderId).toBe('sara-1');
    expect(await findingCodeOf(service.releaseHold(script.id, 'omid-2'))).toBe('CR-E9622');

    await service.releaseHold(script.id, 'sara-1');
    expect(await service.getHold(script.id)).toBeUndefined();
  });

  it('takes over an expired hold with a visible notice naming the previous holder', async () => {
    const { service, advanceSeconds } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.acquireHold(script.id, 'sara-1');

    advanceSeconds(HOLD_IDLE_TIMEOUT_SECONDS + 60);
    const hold = await service.acquireHold(script.id, 'omid-2');
    expect(hold.userId).toBe('omid-2');

    const taken = await service.takeOverHold(script.id, 'nadia-3');
    expect(taken.userId).toBe('nadia-3');
    const versions = await service.listVersions(EDIT_ID);
    expect(versions).toHaveLength(1);
  });

  it('gives one station to only one of two concurrent holders (fix round)', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');

    const results = await Promise.allSettled([
      service.acquireHold(script.id, 'sara-1'),
      service.acquireHold(script.id, 'omid-2'),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason: unknown = rejected[0]?.status === 'rejected' ? rejected[0].reason : undefined;
    expect(reason).toBeInstanceOf(CutwrightError);
    if (reason instanceof CutwrightError) {
      expect(reason.finding.code).toBe('CR-E9622');
    }
    const winner = fulfilled[0]?.status === 'fulfilled' ? fulfilled[0].value.userId : undefined;
    expect((await service.getHold(script.id))?.userId).toBe(winner);
  });

  it('publishes hold.expired from the sweep alone, with no further call (fix round)', async () => {
    const { service, captured, advanceSeconds } = makeServiceWithHub();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.acquireHold(script.id, 'sara-1');
    advanceSeconds(HOLD_IDLE_TIMEOUT_SECONDS + 60);

    const stopSweep = service.startHoldSweep(5);
    try {
      await vi.waitFor(() => {
        expect(
          captured.some(
            (event) =>
              event.type === 'hold.expired' &&
              event.station === script.id &&
              event.userId === 'sara-1',
          ),
        ).toBe(true);
      });
    } finally {
      stopSweep();
    }
    expect(await service.getHold(script.id)).toBeUndefined();
  });
});

describe('notes with scopes and frames (P9.09c)', () => {
  it('stores range, frame, caption, take and station notes', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const captions = stationNamed(stations, 'captions');
    await service.addNote(captions.id, 'sara-1', {
      scope: 'range',
      startFrame: 120,
      endFrame: 240,
      topic: 'cut',
      text: '4 to 8 s drags, tighten',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'frame',
      startFrame: 90,
      text: 'highlight the number',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L02',
      text: 'fix this word',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'take',
      ref: 'take-2',
      text: 'more energy here',
    });
    const notes = await service.listNotes(captions.id);
    expect(notes.map((note) => note.scope)).toEqual(['range', 'frame', 'caption', 'take']);
    expect(notes[0]).toMatchObject({ startFrame: 120, endFrame: 240, topic: 'cut' });
  });

  it('refuses a note missing the field its scope needs', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const captions = stationNamed(stations, 'captions');
    expect(
      await findingCodeOf(
        service.addNote(captions.id, 'sara-1', { scope: 'range', text: 'no frames' }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
  });

  it('reopens an approved station when a note lands on it', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    await service.approveStation(script.id, 'approver-1');

    await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'this line came back wrong',
    });
    const reopened = await service.getStation(script.id);
    expect(reopened.state).toBe('changes-requested');
    const events = await service.listEvents(script.id);
    expect(events.at(-1)?.event).toBe('reopen');
  });
});

describe('direct changes (P9.09c)', () => {
  /**
   * Seeds the story edit and drafts the captions station to awaiting.
   *
   * @param service - The service under test.
   * @returns The captions station record.
   */
  async function awaitingCaptions(service: StationService) {
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    return stationNamed(stations, 'captions');
  }

  it('applies a take pick to a new edit version', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'take',
      line: 'L01',
      take: 'take-2',
    });
    expect(result.station.state).toBe('awaiting-approval');
    const versions = await service.listVersions(EDIT_ID);
    const latest = versions.at(-1);
    expect(latest?.parentId).not.toBeNull();
    expect(latest?.author).toBe('user:sara-1');
    expect(latest?.spec.takes).toEqual({ from: [{ line: 'L01', take: 'take-2' }] });
    expect(result.versionId).toBe(latest?.id);
  });

  it('applies caption text as a caption override', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'سلام دنیا',
    });
    const versions = await service.listVersions(EDIT_ID);
    expect(versions.at(-1)?.spec.captions).toEqual({
      overrides: { L01: [[2, 'سلام دنیا']] },
    });
  });

  it('nudges a cut by frames and reports the changed range', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L01.out',
      frames: 15,
    });
    expect(result.changedRanges).toEqual([{ start: 0, end: 123 }]);
    const versions = await service.listVersions(EDIT_ID);
    const segments = versions.at(-1)?.spec.segments as { id: string; out: number }[];
    expect(segments[0]?.out).toBe(4.1);
    const events = await service.listEvents(captions.id);
    expect(events.at(-3)?.event).toBe('direct-change');
    expect(events.at(-3)?.changedRanges).toEqual([{ start: 0, end: 123 }]);
  });

  it('toggles a cue by its block name', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'cue-toggle',
      cue: 'card-intro',
      enabled: false,
    });
    const versions = await service.listVersions(EDIT_ID);
    const cues = versions.at(-1)?.spec.cues as { block: string; enabled?: boolean }[];
    expect(cues[0]).toMatchObject({ block: 'card-intro', enabled: false });
    expect(cues[1]?.enabled).toBeUndefined();
  });

  it('refuses a direct change to a target the spec does not have', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const before = await service.listVersions(EDIT_ID);
    expect(
      await findingCodeOf(
        service.applyDirectChange(captions.id, 'sara-1', {
          kind: 'cut-nudge',
          cut: 'L99.out',
          frames: 3,
        }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
    expect(
      await findingCodeOf(
        service.applyDirectChange(captions.id, 'sara-1', {
          kind: 'cue-toggle',
          cue: 'card-missing',
          enabled: true,
        }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length);
  });

  it('refuses caption-text and take changes to missing segments, writing no version (fix round)', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const before = await service.listVersions(EDIT_ID);

    expect(
      await findingCodeOf(
        service.applyDirectChange(captions.id, 'sara-1', {
          kind: 'caption-text',
          caption: 'L99',
          text: 'words for a segment that is not there',
        }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
    expect(
      await findingCodeOf(
        service.applyDirectChange(captions.id, 'sara-1', {
          kind: 'take',
          line: 'L99',
          take: 'take-2',
        }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length);
  });

  it('a refused direct change leaves the version count and edit head unchanged (fix round)', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');
    const final = stationNamed(stations, 'final');
    const before = await service.listVersions(EDIT_ID);
    const headId = (await service.latestVersion(EDIT_ID)).id;
    const finalDraftId = (await service.getStation(final.id)).draftVersionId;

    // Approved and queued stations refuse a direct change; the refused
    // spec must not become the head the next draft renders.
    expect(
      await findingCodeOf(
        service.applyDirectChange(stationNamed(stations, 'script').id, 'sara-1', {
          kind: 'caption-text',
          caption: 'L01',
          text: 'refused wording',
        }),
      ),
    ).toBe(STATION_TRANSITION_CODE);
    expect(
      await findingCodeOf(
        service.applyDirectChange(final.id, 'sara-1', {
          kind: 'caption-text',
          caption: 'L01',
          text: 'refused wording',
        }),
      ),
    ).toBe(STATION_TRANSITION_CODE);
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length);
    expect((await service.latestVersion(EDIT_ID)).id).toBe(headId);
    expect((await service.getStation(final.id)).draftVersionId).toBe(finalDraftId);
    expect((await service.getStation(captions.id)).state).toBe('awaiting-approval');
  });

  it('reports timeline ranges for a second-segment nudge and caption (fix round)', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);

    // L01 occupies timeline frames 0-108, so L02 starts at frame 108.
    const nudged = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L02.out',
      frames: 15,
    });
    expect(nudged.changedRanges).toEqual([{ start: 108, end: 234 }]);
    const events = await service.listEvents(captions.id);
    const directChangeEvent = events.find((event) => event.event === 'direct-change');
    expect(directChangeEvent?.changedRanges).toEqual([{ start: 108, end: 234 }]);
  });

  it('derives the caption range from its segment timeline span (fix round)', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L02',
      text: 'second line words',
    });
    expect(result.changedRanges).toEqual([{ start: 108, end: 219 }]);
  });

  it('resolves only the caption note naming its caption, leaving other notes open (fix round)', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L01',
      text: 'fix this caption word',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L02',
      text: 'wording on the second line',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'station',
      topic: 'sound',
      text: 'the bed is too loud',
    });

    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'fixed caption words',
    });

    const notes = await service.listNotes(captions.id);
    expect(notes.map((note) => note.resolvedByVersionId)).toEqual([result.versionId, null, null]);
  });

  it('rejects a 0-frame cut nudge and writes no version (fix round)', async () => {
    const { service } = makeService();
    const captions = await awaitingCaptions(service);
    const before = await service.listVersions(EDIT_ID);
    expect(
      await findingCodeOf(
        service.applyDirectChange(captions.id, 'sara-1', {
          kind: 'cut-nudge',
          cut: 'L01.out',
          frames: 0,
        }),
      ),
    ).toBe(DIRECT_CHANGE_INVALID_CODE);
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length);
  });
});

describe('direct-change conflict on one target (P9.09c)', () => {
  it('shows the second person the first change and asks for confirmation', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');

    await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'first wording',
    });

    let conflict: CutwrightError | undefined;
    try {
      await service.applyDirectChange(captions.id, 'omid-2', {
        kind: 'caption-text',
        caption: 'L01',
        text: 'second wording',
      });
    } catch (error) {
      if (error instanceof CutwrightError) {
        conflict = error;
      }
    }
    expect(conflict?.finding.code).toBe(DIRECT_CHANGE_CONFLICT_CODE);
    expect(conflict?.finding.data?.target).toBe('caption-text:L01');
    expect(conflict?.finding.data?.previousAuthorId).toBe('sara-1');
    expect(conflict?.finding.data?.previousText).toBe('first wording');

    const confirmed = await service.applyDirectChange(
      captions.id,
      'omid-2',
      { kind: 'caption-text', caption: 'L01', text: 'second wording' },
      { confirm: true },
    );
    expect(confirmed.station.state).toBe('awaiting-approval');
    const versions = await service.listVersions(EDIT_ID);
    expect(versions.at(-1)?.spec.captions).toEqual({
      overrides: { L01: [[2, 'second wording']] },
    });
  });

  it('lets the same person change the same target again without asking', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');
    await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L01.out',
      frames: 3,
    });
    const again = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L01.out',
      frames: 3,
    });
    expect(again.station.state).toBe('awaiting-approval');
  });

  it('serializes two concurrent changes to one target: one wins, one sees CR-E9623 (fix round)', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');
    const before = await service.listVersions(EDIT_ID);

    const results = await Promise.allSettled([
      service.applyDirectChange(captions.id, 'sara-1', {
        kind: 'caption-text',
        caption: 'L01',
        text: 'first wording',
      }),
      service.applyDirectChange(captions.id, 'omid-2', {
        kind: 'caption-text',
        caption: 'L01',
        text: 'second wording',
      }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    const reason: unknown = rejected?.status === 'rejected' ? rejected.reason : undefined;
    expect(reason).toBeInstanceOf(CutwrightError);
    if (reason instanceof CutwrightError) {
      expect(reason.finding.code).toBe(DIRECT_CHANGE_CONFLICT_CODE);
    }
    expect(await service.listVersions(EDIT_ID)).toHaveLength(before.length + 1);
  });
});

describe('invalidation by output hashes (P9.09d, F-123)', () => {
  it('reopens only the approved stations whose output hashes changed, with ranges', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'captions').id, 'approver-1');

    // A cut change at graphics-sound re-plans the edit.
    const graphics = stationNamed(stations, 'graphics-sound');
    await service.applyDirectChange(graphics.id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L01.out',
      frames: 15,
    });

    const after = await service.listStationsForEdit(EDIT_ID);
    const byName = new Map(after.map((station) => [station.name, station]));
    expect(byName.get('script')?.state).toBe('approved');
    expect(byName.get('rough-cut')?.state).toBe('awaiting-approval');
    expect(byName.get('captions')?.state).toBe('awaiting-approval');
    expect(byName.get('graphics-sound')?.state).toBe('awaiting-approval');
    expect(byName.get('final')?.state).toBe('queued');

    const captionsEvents = await service.listEvents(stationNamed(stations, 'captions').id);
    const invalidate = captionsEvents.find((event) => event.event === 'invalidate');
    expect(invalidate?.fromState).toBe('approved');
    expect(invalidate?.toState).toBe('awaiting-approval');
    expect(invalidate?.changedRanges).toEqual([{ start: 0, end: 123 }]);

    // Re-approving the reopened captions stores hashes of the new spec.
    const reapproved = await service.approveStation(
      stationNamed(stations, 'captions').id,
      'approver-1',
    );
    const versions = await service.listVersions(EDIT_ID);
    const fresh = computeStationOutputHashes(versions.at(-1)?.spec ?? {}, 'captions');
    expect(changedOutputKeys(reapproved.outputHashes, fresh)).toEqual([]);
  });

  it('keeps an approved station approved when a later change does not touch its output', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');

    const invalidated = await service.invalidateApprovedStations(
      EDIT_ID,
      'server',
      'no-op re-plan',
      null,
    );
    expect(invalidated).toEqual([]);
    expect((await service.getStation(stationNamed(stations, 'script').id)).state).toBe('approved');
  });
});

describe('applyDirectChangeToSpec (pure)', () => {
  it('upserts an explicit take assignment over auto matching', () => {
    const applied = applyDirectChangeToSpec(
      storySpec(),
      { kind: 'take', line: 'L02', take: 'take-9' },
      30,
    );
    expect(applied.spec.takes).toEqual({ from: [{ line: 'L02', take: 'take-9' }] });
    // The second segment starts after L01's 108 timeline frames.
    expect(applied.changedRanges).toEqual([{ start: 108, end: 219 }]);
  });

  it('cue-toggle writes an enabled flag the edit schema accepts (fix round)', () => {
    const applied = applyDirectChangeToSpec(
      storySpec(),
      { kind: 'cue-toggle', cue: 'card-intro', enabled: false },
      30,
    );
    const parsed = EditSchema.parse(applied.spec);
    expect(parsed.cues?.[0]?.enabled).toBe(false);
    expect(parsed.cues?.[1]?.enabled).toBeUndefined();
  });

  it('refuses a cue-toggle when the block name is used twice (fix round)', () => {
    const spec = storySpec();
    spec.cues = [
      { block: 'card-intro', at: { seconds: 0 }, layer: 'front' },
      { block: 'card-intro', at: { seconds: 3 }, layer: 'front' },
    ];
    let thrown: unknown;
    try {
      applyDirectChangeToSpec(spec, { kind: 'cue-toggle', cue: 'card-intro', enabled: false }, 30);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe(DIRECT_CHANGE_INVALID_CODE);
    }
  });

  it('refuses caption and take changes when segments are a file path (fix round)', () => {
    const spec = storySpec();
    spec.segments = 'segments.yaml';
    for (const change of [
      { kind: 'caption-text', caption: 'L01', text: 'words' },
      { kind: 'take', line: 'L01', take: 'take-2' },
    ] as const) {
      let thrown: unknown;
      try {
        applyDirectChangeToSpec(spec, change, 30);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CutwrightError);
      if (thrown instanceof CutwrightError) {
        expect(thrown.finding.code).toBe(DIRECT_CHANGE_INVALID_CODE);
      }
    }
  });

  it('refuses a nudge that would invert the segment', () => {
    let thrown: unknown;
    try {
      applyDirectChangeToSpec(
        storySpec(),
        { kind: 'cut-nudge', cut: 'L01.out', frames: -1000 },
        30,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe(DIRECT_CHANGE_INVALID_CODE);
    }
  });
});

describe('station output hashes use the core canonical JSON (fix round)', () => {
  it('refuses NaN instead of letting it collide with null', () => {
    expect(canonicalJson({ value: null })).toBe('{"value":null}');
    let thrown: unknown;
    try {
      canonicalJson({ value: Number.NaN });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E4501');
    }
    // The same refusal reaches a station hash over a NaN-bearing spec.
    let hashThrown: unknown;
    try {
      computeStationOutputHashes({ cues: [{ enabled: Number.NaN }] }, 'final');
    } catch (error) {
      hashThrown = error;
    }
    expect(hashThrown).toBeInstanceOf(CutwrightError);
    if (hashThrown instanceof CutwrightError) {
      expect(hashThrown.finding.code).toBe('CR-E4501');
    }
  });

  it('refuses a circular spec with CR-E4501 instead of recursing forever', () => {
    // The cycle must sit inside a hashed key (`segments` for `final`):
    // keys outside the station slice never reach the serialiser.
    const spec: Record<string, unknown> = {};
    spec.segments = spec;
    let thrown: unknown;
    try {
      computeStationOutputHashes(spec, 'final');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E4501');
    }
  });
});

describe('station events publish to the hub (fix round)', () => {
  it('publishes station.changed and hold.taken-over with the previous holder named', async () => {
    const { service, captured, advanceSeconds } = makeServiceWithHub();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');

    await service.runManualDraft(script.id);
    const changed = captured.filter((event) => event.type === 'station.changed');
    expect(changed.length).toBeGreaterThan(0);
    expect(
      changed.some(
        (event) =>
          event.event.stationId === script.id && event.event.toState === 'awaiting-approval',
      ),
    ).toBe(true);

    await service.acquireHold(script.id, 'sara-1');
    advanceSeconds(HOLD_IDLE_TIMEOUT_SECONDS + 60);
    await service.acquireHold(script.id, 'omid-2');
    const expiryTakeovers = captured.filter((event) => event.type === 'hold.taken-over');
    expect(expiryTakeovers).toHaveLength(1);
    expect(expiryTakeovers[0]).toMatchObject({
      hold: { userId: 'omid-2' },
      previousUserId: 'sara-1',
    });

    await service.takeOverHold(script.id, 'nadia-3');
    const takeovers = captured.filter((event) => event.type === 'hold.taken-over');
    expect(takeovers).toHaveLength(2);
    expect(takeovers[1]).toMatchObject({
      hold: { userId: 'nadia-3' },
      previousUserId: 'omid-2',
    });
  });

  it('publishes station.invalidated with changed ranges for a reopened station', async () => {
    const { service, captured } = makeServiceWithHub();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'captions').id, 'approver-1');
    await service.applyDirectChange(stationNamed(stations, 'graphics-sound').id, 'sara-1', {
      kind: 'cut-nudge',
      cut: 'L01.out',
      frames: 15,
    });

    const invalidated = captured.filter((event) => event.type === 'station.invalidated');
    const captionsInvalidation = invalidated.find((event) => event.name === 'captions');
    expect(captionsInvalidation).toBeDefined();
    if (captionsInvalidation !== undefined) {
      expect(captionsInvalidation.changedRanges).toEqual([{ start: 0, end: 123 }]);
      expect(captionsInvalidation.changedKeys.length).toBeGreaterThan(0);
    }
  });

  it('publishes note.resolved for the one note a direct change resolves (fix round)', async () => {
    const { service, captured } = makeServiceWithHub();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);
    await service.approveStation(stationNamed(stations, 'script').id, 'approver-1');
    await service.approveStation(stationNamed(stations, 'rough-cut').id, 'approver-1');
    const captions = stationNamed(stations, 'captions');
    const matching = await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L01',
      text: 'fix this caption word',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'caption',
      ref: 'L02',
      text: 'wording on the second line',
    });
    await service.addNote(captions.id, 'sara-1', {
      scope: 'station',
      topic: 'sound',
      text: 'the bed is too loud',
    });

    const result = await service.applyDirectChange(captions.id, 'sara-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'fixed caption words',
    });

    const notes = await service.listNotes(captions.id);
    expect(notes.map((note) => note.resolvedByVersionId)).toEqual([result.versionId, null, null]);
    const resolved = captured.filter((event) => event.type === 'note.resolved');
    expect(resolved).toEqual([
      {
        type: 'note.resolved',
        edit: EDIT_ID,
        station: captions.id,
        noteId: matching.id,
        versionId: result.versionId,
      },
    ]);
  });

  it('publishes note.resolved per newly resolved note on revise, never republishing old ones (fix round)', async () => {
    const { service, captured } = makeServiceWithHub();
    const stations = await seedStory(service);
    const script = stationNamed(stations, 'script');
    await service.runManualDraft(script.id);
    const first = await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'first open note',
    });
    const second = await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'second open note',
    });
    await service.requestChangesStation(script.id, 'approver-1', 'shorten');

    const revised = await service.reviseStation(script.id);
    const resolvedAfterFirst = captured.filter((event) => event.type === 'note.resolved');
    expect(resolvedAfterFirst).toEqual([
      {
        type: 'note.resolved',
        edit: EDIT_ID,
        station: script.id,
        noteId: first.id,
        versionId: revised.draftVersionId,
      },
      {
        type: 'note.resolved',
        edit: EDIT_ID,
        station: script.id,
        noteId: second.id,
        versionId: revised.draftVersionId,
      },
    ]);

    // A second revision resolves only the note opened since the first:
    // the frame reducer clears a note per event, so republishing the
    // already-resolved notes would be noise at best.
    const third = await service.addNote(script.id, 'approver-1', {
      scope: 'station',
      text: 'third open note',
    });
    await service.requestChangesStation(script.id, 'approver-1', 'again');
    const revisedAgain = await service.reviseStation(script.id);

    const resolvedAfterSecond = captured.filter((event) => event.type === 'note.resolved');
    expect(resolvedAfterSecond).toHaveLength(3);
    expect(resolvedAfterSecond[2]).toEqual({
      type: 'note.resolved',
      edit: EDIT_ID,
      station: script.id,
      noteId: third.id,
      versionId: revisedAgain.draftVersionId,
    });
    expect(resolvedAfterSecond[0]?.versionId).toBe(revised.draftVersionId);
    expect(resolvedAfterSecond[1]?.versionId).toBe(revised.draftVersionId);
  });
});

describe('state machine property walk (seeded random)', () => {
  it('keeps every invariant over 300 random service operations', async () => {
    const { service } = makeService();
    const stations = await seedStory(service);
    await service.runManualDraft(stationNamed(stations, 'script').id);

    // Deterministic PRNG (mulberry32): the walk is reproducible per seed.
    let seed = 42;
    const nextRandom = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };

    const validStates = new Set([
      'queued',
      'drafting',
      'rendering',
      'checking',
      'awaiting-approval',
      'approved',
      'changes-requested',
      'revising',
    ]);

    for (let step = 0; step < 300; step += 1) {
      const station = stations[Math.floor(nextRandom() * stations.length)] ?? stations[0];
      if (station === undefined) {
        throw new Error('seeded stations vanished');
      }
      const current = await service.getStation(station.id);
      const pick = nextRandom();
      try {
        if (current.state === 'awaiting-approval') {
          if (pick < 0.4) {
            await service.approveStation(station.id, 'walker-1');
          } else if (pick < 0.6) {
            await service.requestChangesStation(station.id, 'walker-1', 'walk note');
          } else if (pick < 0.8) {
            await service.redoStation(station.id, 'walker-1', 'walk redo');
          } else {
            await service.applyDirectChange(station.id, 'walker-1', {
              kind: 'cue-toggle',
              cue: 'card-intro',
              enabled: pick < 0.9,
            });
          }
        } else if (current.state === 'changes-requested') {
          await service.reviseStation(station.id);
        } else if (current.state === 'approved') {
          await service.addNote(station.id, 'walker-1', {
            scope: 'station',
            text: 'walk reopen',
          });
        }
      } catch (error) {
        // Refusals are legal outcomes of the walk; a finding must carry a code.
        expect(error).toBeInstanceOf(CutwrightError);
      }

      const after = await service.getStation(station.id);
      expect(validStates.has(after.state), `step ${String(step)}`).toBe(true);
      if (after.state === 'approved') {
        expect(after.approvedVersionId, `step ${String(step)}`).not.toBeNull();
        expect(Object.keys(after.outputHashes).length).toBeGreaterThan(0);
      }
      const events = await service.listEvents(station.id);
      for (let index = 1; index < events.length; index += 1) {
        expect(events[index]?.fromState).toBe(events[index - 1]?.toState);
      }
      expect(events.at(-1)?.toState).toBe(after.state);
    }
  });
});
