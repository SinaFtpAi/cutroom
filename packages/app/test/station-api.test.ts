import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import { createStationApiClient } from '../src/station/api.js';

/**
 * The station API client (task P10.03): the frozen station routes of
 * `plan/architecture.md` section 12, parsed at the boundary. The P9
 * server routes are not built yet, so replies here follow the frozen
 * station contract shapes.
 */

/**
 * Builds one envelope JSON body as the server returns it.
 *
 * @param result - The envelope result value.
 * @returns The JSON text.
 */
function envelopeJson(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * A fake fetch that records url, method and body and answers per route.
 *
 * @param handler - Builds the result value for one url.
 * @returns The fake fetch and its calls.
 */
function fakeFetch(handler: (url: string) => unknown): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: string | undefined }[];
} {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(envelopeJson(handler(url))) as unknown),
    });
  };
  return { fetchFn, calls };
}

const STATION_ROW = {
  id: 'station-captions',
  editId: 'edit-1',
  name: 'captions',
  state: 'awaiting-approval',
  ordinal: 4,
  rounds: 2,
};

const HOLD_ROW = {
  stationId: 'station-captions',
  userId: 'user-sara',
  userName: 'Sara',
  acquiredAt: '2026-12-14T10:00:00.000Z',
  renewedAt: '2026-12-14T10:05:00.000Z',
  expiresAt: '2026-12-14T10:15:00.000Z',
};

const NOTE_ROW = {
  id: 'note-1',
  stationId: 'station-captions',
  authorId: 'user-sara',
  scope: 'station',
  text: 'Whole station note.',
  resolvedByVersionId: null,
  createdAt: '2026-12-14T10:00:00.000Z',
};

describe('station API client', () => {
  it('lists an edit stations from GET /api/edits/:id/stations', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ stations: [STATION_ROW] }));
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await expect(client.listStations('edit-1')).resolves.toEqual([
      {
        id: 'station-captions',
        editId: 'edit-1',
        name: 'captions',
        state: 'awaiting-approval',
        ordinal: 4,
        rounds: 2,
      },
    ]);
    expect(calls[0]).toMatchObject({
      url: '/api/edits/edit-1/stations',
      method: 'GET',
    });
  });

  it('reads and adds notes on the frozen notes routes', async () => {
    const { fetchFn, calls } = fakeFetch((url) =>
      url.endsWith('/notes') && calls.length === 1 ? { notes: [NOTE_ROW] } : { note: NOTE_ROW },
    );
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await expect(client.notes('station-captions')).resolves.toHaveLength(1);
    await expect(
      client.addNote('station-captions', { scope: 'station', text: 'Whole station note.' }),
    ).resolves.toMatchObject({ id: 'note-1', scope: 'station' });
    expect(calls[1]).toMatchObject({ url: '/api/stations/station-captions/notes', method: 'POST' });
    expect(JSON.parse(calls[1]?.body ?? '{}') as unknown).toEqual({
      scope: 'station',
      text: 'Whole station note.',
    });
  });

  it('takes and releases the hold on the frozen hold routes', async () => {
    const { fetchFn, calls } = fakeFetch((url) =>
      url.endsWith('/hold') ? { hold: HOLD_ROW } : { released: true },
    );
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await expect(client.hold('station-captions')).resolves.toMatchObject({
      userId: 'user-sara',
      expiresAt: '2026-12-14T10:15:00.000Z',
    });
    await expect(client.release('station-captions')).resolves.toBeUndefined();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/stations/station-captions/hold',
      'POST /api/stations/station-captions/release',
    ]);
  });

  it('approves and reads the next station from the reply', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({
      stationId: 'station-captions',
      state: 'approved',
      nextStationId: 'station-final',
    }));
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await expect(client.approve('station-captions')).resolves.toEqual({
      stationId: 'station-captions',
      state: 'approved',
      nextStationId: 'station-final',
    });
    expect(calls[0]?.url).toBe('/api/stations/station-captions/approve');
  });

  it('sends redo with its reason and request changes with an optional reason', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ state: 'drafting' }));
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await client.redo('station-captions', 'Start over.');
    await client.requestChanges('station-captions', 'Fix the captions.');
    expect(calls[0]?.url).toBe('/api/stations/station-captions/redo');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({ reason: 'Start over.' });
    expect(calls[1]?.url).toBe('/api/stations/station-captions/request-changes');
    expect(JSON.parse(calls[1]?.body ?? '{}') as unknown).toEqual({ reason: 'Fix the captions.' });
  });

  it('rejects a station row with an unknown name at the boundary', async () => {
    const { fetchFn } = fakeFetch(() => ({ stations: [{ ...STATION_ROW, name: 'bogus' }] }));
    const client = createStationApiClient({ baseUrl: '', fetchFn });
    await expect(client.listStations('edit-1')).rejects.toBeInstanceOf(ApiError);
  });

  it('turns a network failure into an ApiError with a finding, never a stack', async () => {
    const failingFetch: FetchLike = () => Promise.reject(new Error('socket closed'));
    const client = createStationApiClient({ baseUrl: '', fetchFn: failingFetch });
    const failure: unknown = await client.approve('station-captions').then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
    if (failure instanceof ApiError) {
      expect(failure.findings[0]?.message).toContain('could not be reached');
      expect(failure.message).not.toContain('socket');
    }
  });
});
