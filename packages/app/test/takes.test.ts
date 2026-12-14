import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import { findMissingKeys } from '../src/i18n/messages.js';
import { createTakesStationApiClient } from '../src/stations/takes/api.js';
import {
  takesEnglishMessages,
  takesPersianMessages,
  translateTakes,
} from '../src/stations/takes/messages.js';
import {
  agentPickForLine,
  applyTakeSelection,
  buildTakeLineNoteInput,
  changedRangesForTakeChange,
  selectedTakeForLine,
  takeDirectChange,
} from '../src/stations/takes/takes.js';
import type { TakeLineView } from '../src/stations/takes/types.js';

/**
 * Takes station pure rules and API client (task P10.06): each line
 * holds candidate takes as clips with the agent pick and its reason,
 * choosing another take is one direct change in the frozen station
 * contract, and the changed frames of that change are what the
 * rough-cut station shows as changed. Nobody answers questions in a
 * headless run, so the frame based draft shape below is the smallest
 * contract the port needs: the app may import only
 * `@cutroom/schema`, and frames (never float seconds) ride inside
 * the app per constitution C3, the way the player stores frames.
 */

// Line 3a: take 1 is the agent pick, take 2 was already chosen in the
// draft, take 3 has no clip. Frames at 30 fps: 4.0-6.0 s, 7.0-9.5 s,
// 10.0-11.0 s.
const LINE_3A: TakeLineView = {
  id: '3a',
  script: 'Say the next line clearly.',
  optional: false,
  selectedTakeId: 'take-2',
  takes: [
    {
      id: 'take-1',
      number: 1,
      startFrame: 120,
      endFrame: 180,
      agentPick: true,
      reason: 'Cleanest wording, no false start.',
      transcript: 'Say the next line clearly.',
      clipSrc: '/clips/3a-01-120-180.mp4',
    },
    {
      id: 'take-2',
      number: 2,
      startFrame: 210,
      endFrame: 285,
      agentPick: false,
      reason: 'Slightly rushed ending.',
      transcript: 'Say the next line clearly now.',
      clipSrc: '/clips/3a-02-210-285.mp4',
    },
    {
      id: 'take-3',
      number: 3,
      startFrame: 300,
      endFrame: 330,
      agentPick: false,
      reason: '',
      transcript: '',
    },
  ],
};

const EMPTY_LINE: TakeLineView = {
  id: '4',
  script: 'A line nobody matched.',
  optional: true,
  takes: [],
};

describe('agent pick and current selection', () => {
  it('names the take the agent marked as its pick, with its reason kept on the take', () => {
    expect(agentPickForLine(LINE_3A)?.id).toBe('take-1');
    expect(agentPickForLine(LINE_3A)?.reason).toBe('Cleanest wording, no false start.');
    expect(agentPickForLine(EMPTY_LINE)).toBeUndefined();
  });

  it('reads the draft choice first, then the agent pick, then the first take', () => {
    expect(selectedTakeForLine(LINE_3A)?.id).toBe('take-2');
    const unchosen: TakeLineView = { ...LINE_3A, selectedTakeId: undefined };
    expect(selectedTakeForLine(unchosen)?.id).toBe('take-1');
    const noPick: TakeLineView = {
      ...unchosen,
      takes: LINE_3A.takes.map((take) => ({ ...take, agentPick: false })),
    };
    expect(selectedTakeForLine(noPick)?.id).toBe('take-1');
    const stale: TakeLineView = { ...LINE_3A, selectedTakeId: 'take-99' };
    expect(selectedTakeForLine(stale)?.id).toBe('take-1');
    expect(selectedTakeForLine(EMPTY_LINE)).toBeUndefined();
  });
});

describe('take direct change', () => {
  it('builds the frozen direct change for another take of the line', () => {
    const takeOne = LINE_3A.takes[0];
    expect(takeOne).toBeDefined();
    expect(takeDirectChange(LINE_3A, takeOne?.id ?? '')).toEqual({
      kind: 'take',
      line: '3a',
      take: 'take-1',
    });
  });

  it('refuses the take already in the cut and takes the line does not hold', () => {
    expect(takeDirectChange(LINE_3A, 'take-2')).toBeUndefined();
    expect(takeDirectChange(LINE_3A, 'take-99')).toBeUndefined();
    expect(takeDirectChange(EMPTY_LINE, 'take-1')).toBeUndefined();
  });
});

describe('changed ranges of a take change', () => {
  it('spans from the old take start to the new take end when the cut moves', () => {
    const [oldTake, newTake] = LINE_3A.takes;
    expect(oldTake).toBeDefined();
    expect(newTake).toBeDefined();
    if (oldTake === undefined || newTake === undefined) {
      throw new Error('fixture');
    }
    expect(changedRangesForTakeChange(oldTake, newTake)).toEqual([{ start: 120, end: 285 }]);
    expect(changedRangesForTakeChange(newTake, oldTake)).toEqual([{ start: 120, end: 285 }]);
  });

  it('is empty when the take keeps the same frames, and when a side is missing', () => {
    const takeOne = LINE_3A.takes[0];
    expect(takeOne).toBeDefined();
    if (takeOne === undefined) {
      throw new Error('fixture');
    }
    expect(
      changedRangesForTakeChange(
        {
          id: 'a',
          number: 1,
          startFrame: 120,
          endFrame: 180,
          agentPick: false,
          reason: '',
          transcript: '',
        },
        {
          id: 'b',
          number: 2,
          startFrame: 120,
          endFrame: 180,
          agentPick: false,
          reason: '',
          transcript: '',
        },
      ),
    ).toEqual([]);
    expect(changedRangesForTakeChange(undefined, takeOne)).toEqual([]);
    expect(changedRangesForTakeChange(takeOne, undefined)).toEqual([]);
  });
});

describe('applying a take selection', () => {
  it('points only that line at the new take and leaves the other lines as they were', () => {
    const lines = [LINE_3A, EMPTY_LINE];
    const next = applyTakeSelection(lines, '3a', 'take-1');
    expect(selectedTakeForLine(next[0] ?? LINE_3A)?.id).toBe('take-1');
    expect(next[1]).toBe(EMPTY_LINE);
    expect(next[0]).not.toBe(LINE_3A);
  });

  it('keeps the same lines when the line or take is unknown', () => {
    const lines = [LINE_3A];
    expect(applyTakeSelection(lines, 'nope', 'take-1')).toBe(lines);
    expect(applyTakeSelection(lines, '3a', 'take-99')).toBe(lines);
  });
});

describe('notes per line', () => {
  it('builds a take scoped note on the chosen take with trimmed text', () => {
    expect(buildTakeLineNoteInput(LINE_3A, 'take-1', '  More energy here. ')).toEqual({
      scope: 'take',
      ref: 'take-1',
      text: 'More energy here.',
    });
  });

  it('refuses blank text and takes the line does not hold', () => {
    expect(buildTakeLineNoteInput(LINE_3A, 'take-1', '   ')).toBeUndefined();
    expect(buildTakeLineNoteInput(LINE_3A, 'take-99', 'Note.')).toBeUndefined();
    expect(buildTakeLineNoteInput(EMPTY_LINE, 'take-1', 'Note.')).toBeUndefined();
  });
});

describe('takes message catalogues', () => {
  it('have the same keys in English and Persian, with no em or en dash', () => {
    expect(findMissingKeys(takesEnglishMessages, takesPersianMessages)).toEqual([]);
    for (const text of [
      ...Object.values(takesEnglishMessages),
      ...Object.values(takesPersianMessages),
    ]) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
    expect(translateTakes('en', 'takes.useTake')).toBe('Use this take');
    expect(translateTakes('fa', 'takes.agentPick')).toBe('پیشنهاد عامل');
    expect(translateTakes('fa', 'takes.changed')).toBe('تغییر کرده');
  });
});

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

describe('takes station API client', () => {
  it('posts the take direct change to the frozen direct-change route and reads its changed ranges', async () => {
    const calls: { url: string; method: string; body: string | undefined }[] = [];
    const fetchFn: FetchLike = (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            JSON.parse(
              envelopeJson({
                changedRanges: [{ startFrame: 120, endFrame: 285 }],
                versionId: 'v2',
              }),
            ) as unknown,
          ),
      });
    };
    const client = createTakesStationApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.directChange('station-takes', { kind: 'take', line: '3a', take: 'take-1' }),
    ).resolves.toEqual({ changedRanges: [{ start: 120, end: 285 }] });
    expect(calls[0]?.url).toBe('/api/stations/station-takes/direct-change');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      kind: 'take',
      line: '3a',
      take: 'take-1',
    });
  });

  it('reads a direct-change reply that names ranges with start and end, and tolerates an empty result', async () => {
    const replies: unknown[] = [{ changedRanges: [{ start: 10, end: 20 }] }, {}];
    const fetchFn: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(JSON.parse(envelopeJson(replies.shift())) as unknown),
      });
    const client = createTakesStationApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.directChange('station-takes', { kind: 'take', line: '3a', take: 'take-3' }),
    ).resolves.toEqual({ changedRanges: [{ start: 10, end: 20 }] });
    await expect(
      client.directChange('station-takes', { kind: 'take', line: '3a', take: 'take-3' }),
    ).resolves.toEqual({ changedRanges: [] });
  });

  it('adds a per-line note on the frozen notes route', async () => {
    const calls: { url: string; method: string; body: string | undefined }[] = [];
    const fetchFn: FetchLike = (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            JSON.parse(
              envelopeJson({
                note: {
                  id: 'note-1',
                  stationId: 'station-takes',
                  authorId: 'user-sara',
                  scope: 'take',
                  ref: 'take-1',
                  text: 'More energy here.',
                  resolvedByVersionId: null,
                  createdAt: '2026-12-14T10:00:00.000Z',
                },
              }),
            ) as unknown,
          ),
      });
    };
    const client = createTakesStationApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.addNote('station-takes', { scope: 'take', ref: 'take-1', text: 'More energy here.' }),
    ).resolves.toMatchObject({ id: 'note-1', ref: 'take-1' });
    expect(calls[0]?.url).toBe('/api/stations/station-takes/notes');
    expect(calls[0]?.method).toBe('POST');
  });

  it('turns a refused direct change into findings, never a stack trace', async () => {
    const fetchFn: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: false,
            command: 'test',
            version: '0.1.0',
            durationMs: 1,
            findings: [
              {
                code: 'CR-E9301',
                severity: 'error',
                message: 'The station is not awaiting approval.',
                hint: 'Wait for the draft, then pick again.',
              },
            ],
          }),
      });
    const client = createTakesStationApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.directChange('station-takes', { kind: 'take', line: '3a', take: 'take-1' }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      client.directChange('station-takes', { kind: 'take', line: '3a', take: 'take-1' }),
    ).rejects.toMatchObject({ findings: [{ code: 'CR-E9301' }] });
  });
});
