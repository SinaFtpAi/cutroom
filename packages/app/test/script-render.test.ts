import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ScriptLine } from '@cutwright/schema';

import type { ScriptApi } from '../src/stations/script/api.js';
import { ReadSheet } from '../src/stations/script/ReadSheet.js';
import { ScriptEditor } from '../src/stations/script/ScriptEditor.js';
import { ScriptStation } from '../src/stations/script/ScriptStation.js';
import { readSheetCacheKey } from '../src/stations/script/read-sheet.js';
import type { TranscriptWordView } from '../src/stations/script/types.js';
import type { KeyValueStorage } from '../src/session/session.js';

/**
 * Server-rendered script station (task P10.05): the numbered editor
 * with its live Persian issues, the transcript beside the script with
 * mismatched words marked, and the read sheet (one line per screen,
 * large type, offline from the cache). Interactive behaviour is
 * pinned in `script.test.ts` (pure logic); the browser journey that
 * edits a line and sees the read sheet update is `e2e/script.spec.ts`.
 */

const ZWNJ = '\u200C';

const LINES: ScriptLine[] = [
  { id: '1', text: 'من سایت را با سرعت ساختم' },
  { id: '2', text: `می${ZWNJ}خواهم دوباره تست کنم`, optional: true },
];

const TRANSCRIPT: TranscriptWordView[] = [
  { text: 'من', start: 0, end: 0.4 },
  { text: 'وبسایت', start: 0.4, end: 0.9 },
  { text: 'را', start: 0.9, end: 1.2 },
  { text: 'با', start: 1.2, end: 1.5 },
  { text: 'سرعت', start: 1.5, end: 2.0 },
  { text: 'ساختم', start: 2.0, end: 2.5 },
];

/**
 * An API the station never calls during a static render.
 */
const UNUSED_API: ScriptApi = {
  loadScript: () => Promise.reject(new Error('A static render must not load.')),
  saveScript: () => Promise.reject(new Error('A static render must not save.')),
  loadTranscript: () => Promise.reject(new Error('A static render must not load words.')),
};

/**
 * Builds one fake storage with preset entries.
 *
 * @param initial - The stored entries.
 * @returns The fake storage.
 */
function fakeStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const entries = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

describe('ScriptStation render', () => {
  it('shows numbered editable lines, the optional flag, add, remove and save', () => {
    const html = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'en',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: LINES,
      }),
    );
    expect(html).toContain('data-testid="script-editor"');
    expect(html).toContain('Line 1');
    expect(html).toContain('Line 2');
    expect(html).toContain('من سایت را با سرعت ساختم');
    expect(html).toContain('checked=""');
    expect(html).toContain('data-testid="script-add-line"');
    expect(html).toContain('data-testid="script-remove-line"');
    expect(html).toContain('data-testid="script-save"');
    expect(html).toContain('data-testid="read-sheet-open"');
    // Lines seeded by the caller skip the first load, so no loading state.
    expect(html).not.toContain('data-testid="script-loading"');
  });

  it('shows loading and disables the editor while the first load is pending', () => {
    // A delayed fake API: the load promise has not resolved at render.
    let resolveLoad: (loaded: ScriptLine[]) => void = () => undefined;
    const delayedLoad = new Promise<ScriptLine[]>((resolve) => {
      resolveLoad = resolve;
    });
    const delayedApi: ScriptApi = {
      loadScript: () => delayedLoad,
      saveScript: () => delayedLoad,
      loadTranscript: () => Promise.resolve([]),
    };
    const html = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'en',
        api: delayedApi,
        storage: fakeStorage(),
      }),
    );
    expect(html).toContain('data-testid="script-loading"');
    expect(html).toContain('Loading script.');
    // The pending script is unknown yet, so the empty note must not claim it.
    expect(html).not.toContain('No script lines yet.');
    expect(html).toMatch(/data-testid="script-add-line"[^>]*disabled=""/u);
    expect(html).toMatch(/data-testid="read-sheet-open"[^>]*disabled=""/u);
    expect(html).toMatch(/data-testid="script-save"[^>]*disabled=""/u);
    resolveLoad(LINES);
  });

  it('renders in Persian right to left with Persian line numbers', () => {
    const html = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'fa',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: LINES,
      }),
    );
    expect(html).toContain('خط ۱');
    expect(html).toContain('ذخیره تغییرات');
    expect(html).toContain('برگه خواندن');
  });

  it('shows the live Persian issue for a line with an em dash, in both languages', () => {
    const lines: ScriptLine[] = [{ id: '1', text: 'سلام \u2014 دنیا' }];
    const english = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'en',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: lines,
      }),
    );
    expect(english).toContain('data-code="CR-E5202"');
    expect(english).toContain('Em dash or en dash');

    const persian = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'fa',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: lines,
      }),
    );
    expect(persian).toContain('data-code="CR-E5202"');
    expect(persian).toContain('خط تیره بلند');
  });

  it('keeps dash findings silent only when the preset allows dashes (task P14.08)', () => {
    const lines: ScriptLine[] = [{ id: '1', text: 'سلام \u2014 دنیا' }];
    const allowed = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'fa',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: lines,
        banDashes: false,
      }),
    );
    expect(allowed).not.toContain('data-code="CR-E5202"');

    const banned = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'fa',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: lines,
        banDashes: true,
      }),
    );
    expect(banned).toContain('data-code="CR-E5202"');

    // The editor itself also honours the resolved switch.
    const editorAllowed = renderToStaticMarkup(
      createElement(ScriptEditor, {
        lines,
        language: 'fa',
        banDashes: false,
        onTextChange: () => undefined,
        onOptionalChange: () => undefined,
        onAddLine: () => undefined,
        onRemoveLine: () => undefined,
      }),
    );
    expect(editorAllowed).not.toContain('data-code="CR-E5202"');
    const editorBanned = renderToStaticMarkup(
      createElement(ScriptEditor, {
        lines,
        language: 'fa',
        onTextChange: () => undefined,
        onOptionalChange: () => undefined,
        onAddLine: () => undefined,
        onRemoveLine: () => undefined,
      }),
    );
    expect(editorBanned).toContain('data-code="CR-E5202"');
  });

  it('marks the seeded transcript mismatches beside the script', () => {
    const html = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'en',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: LINES,
        transcriptWords: TRANSCRIPT,
      }),
    );
    expect(html).toContain('data-testid="transcript-panel"');
    expect(html).toContain('data-mark="missing"');
    expect(html).toContain('سایت');
    expect(html).toContain('data-mark="extra"');
    expect(html).toContain('وبسایت');
    // The second line was never shot: every script word is missing.
    expect(html).toContain('می');
  });

  it('shows the no-transcript note before intake', () => {
    const html = renderToStaticMarkup(
      createElement(ScriptStation, {
        editId: 'edit-1',
        language: 'en',
        api: UNUSED_API,
        storage: fakeStorage(),
        initialLines: LINES,
        transcriptWords: [],
      }),
    );
    expect(html).toContain('No transcript yet.');
  });
});

describe('ReadSheet render', () => {
  it('shows one large line per screen with its position and paging', () => {
    const html = renderToStaticMarkup(
      createElement(ReadSheet, { lines: LINES, language: 'en', editId: 'edit-1' }),
    );
    expect(html).toContain('data-testid="read-sheet"');
    expect(html).toContain('data-testid="read-sheet-line"');
    expect(html).toContain('من سایت را با سرعت ساختم');
    expect(html).toContain('Line 1 of 2');
    expect(html).toContain('data-testid="read-sheet-next"');
    // The first screen has no previous line.
    expect(html).toContain('data-testid="read-sheet-previous"');
    expect(html).toContain('disabled=""');
  });

  it('renders the position in Persian digits', () => {
    const html = renderToStaticMarkup(
      createElement(ReadSheet, { lines: LINES, language: 'fa', editId: 'edit-1' }),
    );
    expect(html).toContain('خط ۱ از ۲');
  });

  it('reads offline from the cache when no lines are passed', () => {
    const storage = fakeStorage({
      [readSheetCacheKey('edit-1')]: JSON.stringify(LINES),
    });
    const html = renderToStaticMarkup(
      createElement(ReadSheet, { lines: [], language: 'en', editId: 'edit-1', storage }),
    );
    expect(html).toContain('من سایت را با سرعت ساختم');
    expect(html).not.toContain('No lines to read yet.');
  });

  it('never reads another edit cache offline', () => {
    const storage = fakeStorage({
      [readSheetCacheKey('edit-a')]: JSON.stringify(LINES),
    });
    const otherEdit = renderToStaticMarkup(
      createElement(ReadSheet, { lines: [], language: 'en', editId: 'edit-b', storage }),
    );
    expect(otherEdit).toContain('data-testid="read-sheet-empty"');
    expect(otherEdit).not.toContain('من سایت را با سرعت ساختم');

    const ownEdit = renderToStaticMarkup(
      createElement(ReadSheet, { lines: [], language: 'en', editId: 'edit-a', storage }),
    );
    expect(ownEdit).toContain('من سایت را با سرعت ساختم');
  });

  it('shows the empty note when there is nothing to read', () => {
    const html = renderToStaticMarkup(
      createElement(ReadSheet, { lines: [], language: 'en', editId: 'edit-1' }),
    );
    expect(html).toContain('data-testid="read-sheet-empty"');
    expect(html).toContain('No lines to read yet.');
  });
});
