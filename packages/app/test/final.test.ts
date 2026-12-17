import type { NoteInput } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  buildFinalReopenNoteInput,
  finalQaStatus,
  finalStillsAtCuts,
  formatLoudness,
  normalizeFinalStills,
  reopenStationTargets,
} from '../src/stations/final/final.js';
import {
  finalCatalogues,
  finalEnglishMessages,
  finalPersianMessages,
  findMissingFinalKeys,
  translateFinal,
} from '../src/stations/final/messages.js';
import { createFinalStationApiClient } from '../src/stations/final/api.js';

/**
 * Pure final station logic and API client (task P10.09): stills
 * at cuts, QA status and loudness, station targets for a reopen
 * note, catalogue parity, and the final approval result that
 * reads back the edit state and its final version.
 */

const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 240 },
  { id: 'shot-close', label: 'Close-up', startFrame: 240, endFrame: 360 },
  { id: 'shot-end', label: 'End card', startFrame: 360, endFrame: 480 },
];

const NOTE: NoteInput = {
  scope: 'station',
  text: 'Fix the caption on line 2.',
};

const BASE_VERSIONS = [
  {
    id: 'version-1',
    editId: 'edit-1',
    parentId: null,
    specSha256: 'a'.repeat(64),
    author: 'server',
    reason: 'Draft.',
    createdAt: '2026-12-14T10:00:00.000Z',
  },
  {
    id: 'version-final',
    editId: 'edit-1',
    parentId: 'version-1',
    specSha256: 'b'.repeat(64),
    author: 'user:user-sara',
    reason: 'Final approval.',
    createdAt: '2026-12-14T11:00:00.000Z',
  },
];

/**
 * One successful envelope reply body.
 *
 * @param result - The envelope result value.
 * @returns The envelope object.
 */
function successEnvelope(result: unknown): Record<string, unknown> {
  return {
    ok: true,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  };
}

/**
 * Builds a fake JSON response for the API tests.
 *
 * @param value - The raw JSON body.
 * @returns A response-like object.
 */
function jsonResponse(value: unknown): {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
} {
  return { ok: true, status: 200, json: () => Promise.resolve(value) };
}

describe('final station stills', () => {
  it('derives one still per cut from the shots', () => {
    expect(finalStillsAtCuts(SHOTS, 480)).toEqual([
      { id: 'still-shot-wide', frame: 0 },
      { id: 'still-shot-close', frame: 240 },
      { id: 'still-shot-end', frame: 360 },
    ]);
    expect(finalStillsAtCuts([], 480)).toEqual([]);
    expect(finalStillsAtCuts(SHOTS, 0)).toEqual([]);
  });

  it('normalizes stills into the timeline, sorted and deduplicated by frame', () => {
    const normalized = normalizeFinalStills(
      [
        { id: 'late', frame: 600, src: '/late.png' },
        { id: 'first', frame: 0, label: 'Open', src: '/first.png' },
        { id: 'dup', frame: 0, src: '/dup.png' },
        { id: 'gone', frame: 480 },
        { id: 'negative', frame: -5, src: '/negative.png' },
      ],
      480,
    );
    expect(normalized).toEqual([
      { id: 'first', frame: 0, label: 'Open', src: '/first.png' },
      { id: 'late', frame: 479, src: '/late.png' },
    ]);
    expect(normalizeFinalStills([{ id: 'x', frame: 0 }], 0)).toEqual([]);
  });
});

describe('final station QA and loudness', () => {
  it('uses the explicit QA status, else derives it from error findings', () => {
    expect(finalQaStatus({})).toBe('pass');
    expect(finalQaStatus({ findings: [] })).toBe('pass');
    expect(
      finalQaStatus({
        findings: [{ code: 'CR-E7001', message: 'Warning.', severity: 'warning' }],
      }),
    ).toBe('pass');
    expect(finalQaStatus({ findings: [{ code: 'CR-E7001', message: 'Failed.' }] })).toBe('fail');
    expect(
      finalQaStatus({
        status: 'pass',
        findings: [{ code: 'CR-E7001', message: 'Ignored.', severity: 'error' }],
      }),
    ).toBe('pass');
    expect(finalQaStatus({ status: 'fail' })).toBe('fail');
  });

  it('formats loudness as a one-decimal Latin reading', () => {
    expect(formatLoudness(-14)).toBe('-14.0 LUFS');
    expect(formatLoudness(-9.36)).toBe('-9.4 LUFS');
    expect(formatLoudness(0)).toBe('0.0 LUFS');
  });
});

describe('final station reopen note', () => {
  it('lists every earlier station in line order and drops final', () => {
    const stations = [
      { id: 'station-final', name: 'final' as const, ordinal: 6 },
      { id: 'station-captions', name: 'captions' as const, ordinal: 4 },
      { id: 'station-script', name: 'script' as const, ordinal: 0 },
      { id: 'station-look', name: 'look' as const, ordinal: 3 },
    ];
    expect(reopenStationTargets(stations).map((station) => station.id)).toEqual([
      'station-script',
      'station-look',
      'station-captions',
    ]);
    // Without ordinals the server order is kept as given.
    expect(
      reopenStationTargets([
        { id: 'station-look', name: 'look' },
        { id: 'station-captions', name: 'captions' },
      ]).map((station) => station.id),
    ).toEqual(['station-look', 'station-captions']);
  });

  it('builds a whole-station note input and refuses blank text', () => {
    expect(buildFinalReopenNoteInput('  Fix the caption on line 2.  ')).toEqual(NOTE);
    expect(buildFinalReopenNoteInput('   ')).toBeUndefined();
    expect(buildFinalReopenNoteInput('')).toBeUndefined();
  });
});

describe('final station message catalogues', () => {
  it('has the same keys in English and Persian, with no dashes', () => {
    expect(findMissingFinalKeys(finalEnglishMessages, finalPersianMessages)).toEqual([]);
    expect(findMissingFinalKeys(finalPersianMessages, finalEnglishMessages)).toEqual([]);
    expect(finalCatalogues.en).toBe(finalEnglishMessages);
    expect(finalCatalogues.fa).toBe(finalPersianMessages);
    for (const text of [
      ...Object.values(finalEnglishMessages),
      ...Object.values(finalPersianMessages),
    ]) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
    expect(
      findMissingFinalKeys({ 'final.title': 'Final', extra: 'Extra' }, finalEnglishMessages),
    ).toContain('extra');
  });

  it('fills slots and leaves unknown slots visible', () => {
    expect(translateFinal('en', 'final.stillFrame', { frame: '240' })).toBe('Frame 240');
    expect(translateFinal('fa', 'final.stillFrame', { frame: '۲۴۰' })).toBe('فریم ۲۴۰');
    expect(translateFinal('en', 'final.stillFrame')).toBe('Frame {frame}');
    expect(translateFinal('en', 'final.note.added', {})).toBe('Note added to {station}.');
    expect(translateFinal('en', 'final.title')).toBe('Final');
  });
});

describe('final station API client', () => {
  it('adds a reopen note to the chosen station through the frozen notes route', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: (url, init) => {
        calls.push({
          url,
          ...(init?.method === undefined ? {} : { method: init.method }),
          ...(init?.body === undefined ? {} : { body: JSON.parse(init.body) }),
        });
        return Promise.resolve(
          jsonResponse(
            successEnvelope({
              id: 'note-1',
              stationId: 'station-captions',
              authorId: 'user-sara',
              scope: 'station',
              text: 'Fix the caption on line 2.',
              resolvedByVersionId: null,
              createdAt: '2026-12-14T10:00:00.000Z',
            }),
          ),
        );
      },
    });
    const note = await client.addNote('station-captions', NOTE);
    expect(note).toMatchObject({ id: 'note-1', stationId: 'station-captions' });
    expect(calls).toEqual([
      {
        url: '/api/stations/station-captions/notes',
        method: 'POST',
        body: NOTE,
      },
    ]);
  });

  it('approves final and reads the edit done and its final version', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: (url, init) => {
        calls.push({
          url,
          ...(init?.method === undefined ? {} : { method: init.method }),
          ...(init?.body === undefined ? {} : { body: JSON.parse(init.body) }),
        });
        if (url === '/api/stations/station-final/approve') {
          return Promise.resolve(
            jsonResponse(
              successEnvelope({
                id: 'station-final',
                editId: 'edit-1',
                name: 'final',
                state: 'approved',
                assigneeId: null,
                rounds: 1,
              }),
            ),
          );
        }
        if (url === '/api/edits/edit-1') {
          return Promise.resolve(
            jsonResponse(
              successEnvelope({
                id: 'edit-1',
                projectId: 'project-1',
                formatId: 'format-1',
                title: 'Reel',
                state: 'done',
                deadline: null,
                createdBy: 'user-sara',
              }),
            ),
          );
        }
        if (url === '/api/edits/edit-1/versions') {
          return Promise.resolve(jsonResponse(successEnvelope({ versions: BASE_VERSIONS })));
        }
        return Promise.reject(new Error(`Unexpected route ${url}`));
      },
    });

    const outcome = await client.approveFinal('station-final', 'edit-1');
    expect(calls.map((call) => call.url)).toEqual([
      '/api/stations/station-final/approve',
      '/api/edits/edit-1',
      '/api/edits/edit-1/versions',
    ]);
    expect(outcome).toEqual({
      stationId: 'station-final',
      state: 'approved',
      editState: 'done',
      finalVersion: BASE_VERSIONS[1],
    });
  });

  it('reads a wrapped edit and a bare version list', async () => {
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: (url) => {
        if (url.endsWith('/approve')) {
          return Promise.resolve(jsonResponse(successEnvelope({ id: 's', state: 'approved' })));
        }
        if (url === '/api/edits/edit-1') {
          return Promise.resolve(
            jsonResponse(
              successEnvelope({
                edit: { id: 'edit-1', state: 'done' },
              }),
            ),
          );
        }
        if (url === '/api/edits/edit-1/versions') {
          return Promise.resolve(jsonResponse(successEnvelope([BASE_VERSIONS[0]])));
        }
        return Promise.reject(new Error(`Unexpected route ${url}`));
      },
    });
    const outcome = await client.approveFinal('station-final', 'edit-1');
    expect(outcome).toMatchObject({
      stationId: 'station-final',
      state: 'approved',
      editState: 'done',
      finalVersion: BASE_VERSIONS[0],
    });
  });

  it('returns the approval without a version when the versions list is empty', async () => {
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: (url) => {
        if (url.endsWith('/approve')) {
          return Promise.resolve(jsonResponse(successEnvelope({ state: 'approved' })));
        }
        if (url === '/api/edits/edit-1') {
          return Promise.resolve(jsonResponse(successEnvelope({ id: 'edit-1', state: 'in-line' })));
        }
        if (url === '/api/edits/edit-1/versions') {
          return Promise.resolve(jsonResponse(successEnvelope({ versions: [] })));
        }
        return Promise.reject(new Error(`Unexpected route ${url}`));
      },
    });
    const outcome = await client.approveFinal('station-final', 'edit-1');
    expect(outcome).toEqual({
      stationId: 'station-final',
      state: 'approved',
      editState: 'in-line',
    });
  });

  it('keeps approval success when the edit read-back fails and reports its findings', async () => {
    const makeClient = (
      editReply:
        (() => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>) | undefined,
    ): ReturnType<typeof createFinalStationApiClient> =>
      createFinalStationApiClient({
        baseUrl: '',
        fetchFn: (url) => {
          if (url.endsWith('/approve')) {
            return Promise.resolve(jsonResponse(successEnvelope({ id: 's', state: 'approved' })));
          }
          if (url === '/api/edits/edit-1') {
            return editReply === undefined ? Promise.reject(new Error('offline')) : editReply();
          }
          return Promise.resolve(jsonResponse(successEnvelope({ versions: BASE_VERSIONS })));
        },
      });

    const network = await makeClient(undefined).approveFinal('station-final', 'edit-1');
    expect(network).toMatchObject({
      stationId: 'station-final',
      state: 'approved',
      finalVersion: BASE_VERSIONS[1],
      readBackFindings: [
        {
          code: 'CR-E9701',
          severity: 'error',
          data: { failureKind: 'network' },
        },
      ],
    });
    expect(network.editState).toBeUndefined();
    expect(network.readBackFindings?.[0]?.message).toBeTruthy();
    expect(network.readBackFindings?.[0]?.hint).toBeTruthy();
    await expect(
      makeClient(() => Promise.resolve({ ok: true, status: 200 })).approveFinal(
        'station-final',
        'edit-1',
      ),
    ).resolves.toMatchObject({
      readBackFindings: [{ data: { failureKind: 'unreadable' } }],
    });
    await expect(
      makeClient(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ nope: true }),
        }),
      ).approveFinal('station-final', 'edit-1'),
    ).resolves.toMatchObject({
      readBackFindings: [{ data: { failureKind: 'malformed' } }],
    });
    await expect(
      makeClient(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              ok: true,
              command: 'test',
              version: '0.1.0',
              durationMs: 1,
              findings: [],
            }),
        }),
      ).approveFinal('station-final', 'edit-1'),
    ).resolves.toMatchObject({
      readBackFindings: [{ data: { failureKind: 'noResult' } }],
    });
    await expect(
      makeClient(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              ok: true,
              command: 'test',
              version: '0.1.0',
              durationMs: 1,
              result: { id: 'edit-1' },
              findings: [],
            }),
        }),
      ).approveFinal('station-final', 'edit-1'),
    ).resolves.toMatchObject({
      readBackFindings: [{ data: { failureKind: 'malformed' } }],
    });
    await expect(
      makeClient(() =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              ok: false,
              command: 'test',
              version: '0.1.0',
              durationMs: 1,
              findings: [
                { code: 'CR-E9621', severity: 'error', message: 'Not allowed.', hint: 'Retry.' },
              ],
            }),
        }),
      ).approveFinal('station-final', 'edit-1'),
    ).resolves.toMatchObject({
      readBackFindings: [
        { code: 'CR-E9621', severity: 'error', message: 'Not allowed.', hint: 'Retry.' },
      ],
    });
  });

  it('keeps approval success when the versions read-back fails', async () => {
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: (url) => {
        if (url.endsWith('/approve')) {
          return Promise.resolve(jsonResponse(successEnvelope({ state: 'approved' })));
        }
        if (url === '/api/edits/edit-1') {
          return Promise.resolve(jsonResponse(successEnvelope({ id: 'edit-1', state: 'done' })));
        }
        if (url === '/api/edits/edit-1/versions') {
          return Promise.reject(new Error('offline'));
        }
        return Promise.reject(new Error(`Unexpected route ${url}`));
      },
    });
    const outcome = await client.approveFinal('station-final', 'edit-1');
    expect(outcome).toMatchObject({
      stationId: 'station-final',
      state: 'approved',
      editState: 'done',
      readBackFindings: [{ code: 'CR-E9701', data: { failureKind: 'network' } }],
    });
    expect(outcome.finalVersion).toBeUndefined();
  });

  it('still rejects when the approval itself fails', async () => {
    const client = createFinalStationApiClient({
      baseUrl: '',
      fetchFn: () => Promise.reject(new Error('offline')),
    });
    await expect(client.approveFinal('station-final', 'edit-1')).rejects.toMatchObject({
      findings: [{ code: 'CR-E9701', data: { failureKind: 'network' } }],
    });
  });
});
