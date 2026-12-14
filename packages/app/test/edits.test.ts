import { describe, expect, it } from 'vitest';

import type { FormatSummary, StationSummary } from '../src/api/client.js';
import { translate } from '../src/i18n/messages.js';
import {
  currentStation,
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
  it('requires a title, a project and a format, in that order', () => {
    expect(validateNewEditInput({ title: ' ', projectId: '', formatId: '' })).toBe(
      'edits.titleRequired',
    );
    expect(validateNewEditInput({ title: 'Reel 16', projectId: '', formatId: '' })).toBe(
      'edits.projectRequired',
    );
    expect(validateNewEditInput({ title: 'Reel 16', projectId: 'p1', formatId: '' })).toBe(
      'edits.formatRequired',
    );
    expect(validateNewEditInput({ title: 'Reel 16', projectId: 'p1', formatId: 'f1' })).toBeNull();
  });
});
