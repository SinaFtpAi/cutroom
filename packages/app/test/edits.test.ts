import { describe, expect, it } from 'vitest';

import type { FormatSummary, StationSummary } from '../src/api/client.js';
import { translate } from '../src/i18n/messages.js';
import {
  currentStation,
  deadlineFromDateInput,
  editStateLabelKey,
  formatLabel,
  formatKindLabelKey,
  queueText,
  sortStationsByOrdinal,
  stationNameLabelKey,
  stationStateLabelKey,
  validateNewEditInput,
} from '../src/edits/edits.js';

/**
 * Edit page and new-edit rules (task P10.02): the station strip reads
 * in line order, a waiting station shows its queue position and ETA,
 * and a new edit needs a title, a project and a format before it can
 * be created.
 */

/**
 * Builds one station summary.
 *
 * @param overrides - Fields to set on the summary.
 * @returns The station summary.
 */
function stationSummary(overrides: Partial<StationSummary>): StationSummary {
  return {
    id: 'station-1',
    name: 'script',
    ordinal: 0,
    state: 'queued',
    assigneeId: null,
    queuePosition: null,
    etaSeconds: null,
    ...overrides,
  };
}

describe('sortStationsByOrdinal', () => {
  it('orders the strip by ordinal without mutating the input', () => {
    const stations = [
      stationSummary({ id: 'final', name: 'final', ordinal: 6, state: 'queued' }),
      stationSummary({ id: 'script', name: 'script', ordinal: 0, state: 'approved' }),
      stationSummary({ id: 'takes', name: 'takes', ordinal: 1, state: 'awaiting-approval' }),
    ];
    expect(sortStationsByOrdinal(stations).map((station) => station.id)).toEqual([
      'script',
      'takes',
      'final',
    ]);
    expect(stations.map((station) => station.id)).toEqual(['final', 'script', 'takes']);
  });
});

describe('currentStation', () => {
  it('prefers the station awaiting approval, then the first not approved', () => {
    const stations = [
      stationSummary({ id: 'script', ordinal: 0, state: 'approved' }),
      stationSummary({ id: 'takes', ordinal: 1, state: 'queued' }),
      stationSummary({ id: 'captions', ordinal: 2, state: 'awaiting-approval' }),
    ];
    expect(currentStation(stations)?.id).toBe('captions');
    expect(
      currentStation([
        stationSummary({ id: 'script', ordinal: 0, state: 'approved' }),
        stationSummary({ id: 'takes', ordinal: 1, state: 'drafting' }),
      ])?.id,
    ).toBe('takes');
    expect(currentStation([stationSummary({ state: 'approved' })])).toBeUndefined();
    expect(currentStation([])).toBeUndefined();
  });
});

describe('station and edit labels', () => {
  it('names every station, state and edit state in both languages', () => {
    for (const name of [
      'script',
      'takes',
      'rough-cut',
      'look',
      'captions',
      'graphics-sound',
      'final',
    ] as const) {
      const key = stationNameLabelKey(name);
      expect(translate('en', key), name).not.toBe(key);
      expect(translate('fa', key), name).not.toBe(key);
      expect(translate('fa', key), name).not.toMatch(/[—–]/u);
    }
    for (const state of [
      'queued',
      'drafting',
      'rendering',
      'checking',
      'awaiting-approval',
      'approved',
      'changes-requested',
      'revising',
    ] as const) {
      const key = stationStateLabelKey(state);
      expect(translate('en', key), state).not.toBe(key);
      expect(translate('fa', key), state).not.toBe(key);
    }
    for (const state of ['intake', 'in-line', 'done', 'archived'] as const) {
      const key = editStateLabelKey(state);
      expect(translate('en', key), state).not.toBe(key);
      expect(translate('fa', key), state).not.toBe(key);
    }
    for (const kind of ['reel', 'story', 'youtube'] as const) {
      const key = formatKindLabelKey(kind);
      expect(translate('en', key), kind).not.toBe(key);
      expect(translate('fa', key), kind).not.toBe(key);
    }
  });
});

describe('queueText', () => {
  it('shows the queue position and ETA of a waiting station', () => {
    const waiting = stationSummary({ queuePosition: 3, etaSeconds: 720 });
    expect(queueText(waiting, 'en')).toBe('Queue position 3, about 12 minutes');
  });

  it('shows only the part the server sent', () => {
    expect(queueText(stationSummary({ queuePosition: 2 }), 'en')).toBe('Queue position 2');
    expect(queueText(stationSummary({ etaSeconds: 120 }), 'en')).toBe('about 2 minutes');
  });

  it('shows nothing when the station is not waiting in a queue', () => {
    expect(queueText(stationSummary({}), 'en')).toBeNull();
  });

  it('formats the position in Persian digits in Persian', () => {
    const waiting = stationSummary({ queuePosition: 3, etaSeconds: 720 });
    expect(queueText(waiting, 'fa')).toContain('۳');
    expect(queueText(waiting, 'fa')).not.toBe(queueText(waiting, 'en'));
  });
});

describe('formatLabel', () => {
  it('prefers the display name, then creator and kind', () => {
    const named: FormatSummary = {
      id: 'f1',
      kind: 'reel',
      creatorSlug: 'demo',
      displayName: 'Demo reel',
    };
    expect(formatLabel(named, 'en')).toBe('Demo reel');
    expect(formatLabel({ ...named, displayName: null }, 'en')).toBe('demo, Reel');
    expect(
      formatLabel({ id: 'f2', kind: 'story', creatorSlug: null, displayName: null }, 'en'),
    ).toBe('Story');
  });
});

describe('validateNewEditInput', () => {
  it('requires a title, a project and a format, in that order, naming the failing field', () => {
    expect(validateNewEditInput({ title: ' ', projectId: '', formatId: '' })).toEqual({
      field: 'title',
      message: 'edits.titleRequired',
    });
    expect(validateNewEditInput({ title: 'Reel 16', projectId: '', formatId: '' })).toEqual({
      field: 'project',
      message: 'edits.projectRequired',
    });
    expect(validateNewEditInput({ title: 'Reel 16', projectId: 'p1', formatId: '' })).toEqual({
      field: 'format',
      message: 'edits.formatRequired',
    });
    expect(validateNewEditInput({ title: 'Reel 16', projectId: 'p1', formatId: 'f1' })).toBeNull();
  });
});

describe('deadlineFromDateInput', () => {
  /**
   * Runs one check with the process time zone set, restoring it after.
   * Node re-reads `TZ` on every assignment, so local-time Date math
   * inside the callback uses the given zone.
   *
   * @param timeZone - An IANA zone such as `Asia/Tehran`.
   * @param check - The assertions to run in that zone.
   */
  function inTimeZone(timeZone: string, check: () => void): void {
    const previous = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      check();
    } finally {
      if (previous === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previous;
      }
    }
  }

  it('sends the end of the picked day in Tehran, not UTC midnight', () => {
    inTimeZone('Asia/Tehran', () => {
      // UTC+03:30: 23:59:59 local on 14 December is 20:29:59 UTC.
      expect(deadlineFromDateInput('2026-12-14')).toBe('2026-12-14T20:29:59.000Z');
      // The old code sent the start of the day, already overdue at noon.
      expect(new Date('2026-12-14').toISOString()).toBe('2026-12-14T00:00:00.000Z');
      const noonInTehranMs = Date.UTC(2026, 11, 14, 8, 30);
      expect(Date.parse(deadlineFromDateInput('2026-12-14') ?? '')).toBeGreaterThan(noonInTehranMs);
    });
  });

  it('keeps the picked calendar day in a zone west of UTC', () => {
    inTimeZone('America/New_York', () => {
      expect(deadlineFromDateInput('2026-12-14')).toBe('2026-12-15T04:59:59.000Z');
    });
  });

  it('gives undefined for an empty or impossible date', () => {
    expect(deadlineFromDateInput('')).toBeUndefined();
    expect(deadlineFromDateInput('2026-02-31')).toBeUndefined();
    expect(deadlineFromDateInput('14/12/2026')).toBeUndefined();
  });
});
