import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import { createFormatsApiClient } from '../src/formats/api.js';
import { diffValues } from '../src/formats/diff.js';
import {
  applyVersion,
  buildUndoDraft,
  canEditFormat,
  diffFormatVersions,
  draftFromVersion,
  effectiveVersionStations,
  emptyVersionDraft,
  formatDiffValue,
  formatDraftSourceKey,
  formatVersionAuthorText,
  latestFormatVersion,
  parentVersion,
  presetSummary,
  sortFormats,
  toggleStation,
  validateVersionDraft,
  versionHistory,
  versionLabel,
  versionNumber,
} from '../src/formats/formats.js';
import {
  findMissingFormatsKeys,
  formatsEnglishMessages,
  formatsPersianMessages,
  translateFormats,
} from '../src/formats/messages.js';
import type { FormatVersionView, FormatView } from '../src/formats/types.js';

/**
 * Creators and formats pages (task P10.14): the formats API client
 * against the frozen routes with tolerant reads for the narrow P9.13
 * row shape, deterministic version diffs, newest-first history with
 * version numbers, undo as a new version restoring earlier values,
 * the draft validation rules, and both message catalogues.
 */

const CREATED_AT = '2026-12-01T10:00:00.000Z';

/**
 * Builds one format view with the extended creator fields filled.
 *
 * @param overrides - Fields to set on the format.
 * @returns The format view.
 */
function formatView(overrides: Partial<FormatView> = {}): FormatView {
  return {
    id: 'f-1',
    workspaceId: 'w-1',
    creatorId: 'c-1',
    kind: 'reel',
    currentVersionId: 'v-2',
    creatorSlug: 'editorial',
    creatorDisplayName: 'Editorial team',
    creatorHandle: '@editorial',
    creatorProfile: 'Warm, direct tone.',
    displayName: 'Demo reel',
    ...overrides,
  };
}

/**
 * Builds one format version view.
 *
 * @param overrides - Fields to set on the version.
 * @returns The version view.
 */
function versionView(overrides: Partial<FormatVersionView> = {}): FormatVersionView {
  return {
    id: 'v-1',
    formatId: 'f-1',
    parentId: null,
    preset: { version: 1 },
    playbook: 'Keep every sentence short.',
    rubric: 'Match the tone.',
    stations: ['script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final'],
    goldenSet: 'Reel 15 is the bar.',
    author: 'user:u-1',
    reason: 'First version.',
    proposalId: null,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

/**
 * One envelope JSON body as the server returns it.
 *
 * @param result - The result value.
 * @returns The JSON text.
 */
function envelopeJson(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'formats.list',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * A fake fetch recording calls and answering one JSON body.
 *
 * @param bodyFor - Builds the reply JSON for a call.
 * @returns The fake fetch and the recorded calls.
 */
function fakeFetch(
  bodyFor: (call: { url: string; method: string; body: string | undefined }) => string,
): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: string | undefined }[];
} {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const call = { url, method: init?.method ?? 'GET', body: init?.body };
    calls.push(call);
    const body = bodyFor(call);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      text: () => Promise.resolve(body),
    });
  };
  return { fetchFn, calls };
}

describe('formats API client', () => {
  it('parses the narrow P9.13 format row and fills absent creator fields with null', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        formats: [
          {
            id: 'f-1',
            workspaceId: 'w-1',
            creatorId: 'c-1',
            kind: 'reel',
            currentVersionId: null,
          },
        ],
      }),
    );
    const client = createFormatsApiClient({ baseUrl: '', fetchFn });
    await expect(client.listFormats()).resolves.toEqual([
      {
        id: 'f-1',
        workspaceId: 'w-1',
        creatorId: 'c-1',
        kind: 'reel',
        currentVersionId: null,
        creatorSlug: null,
        creatorDisplayName: null,
        creatorHandle: null,
        creatorProfile: null,
        displayName: null,
      },
    ]);
    expect(calls[0]?.url).toBe('/api/formats');
    expect(calls[0]?.method).toBe('GET');
  });

  it('reads creator display name, handle, profile text and format name when the reply carries them', async () => {
    const { fetchFn } = fakeFetch(() =>
      envelopeJson({
        formats: [
          {
            id: 'f-1',
            workspaceId: 'w-1',
            creatorId: 'c-1',
            kind: 'story',
            currentVersionId: 'v-1',
            creatorSlug: 'editorial',
            displayName: 'Story format',
            creator: {
              displayName: 'Editorial team',
              handle: '@editorial',
              profile: { 'b.md': 'Line two.', 'a.md': 'Line one.' },
            },
          },
          {
            id: 'f-2',
            workspaceId: 'w-1',
            creatorId: 'c-1',
            kind: 'reel',
            currentVersionId: null,
            creatorProfile: 'Plain profile text.',
          },
        ],
      }),
    );
    const client = createFormatsApiClient({ baseUrl: '', fetchFn });
    const formats = await client.listFormats();
    expect(formats[0]).toMatchObject({
      creatorSlug: 'editorial',
      displayName: 'Story format',
      creatorDisplayName: 'Editorial team',
      creatorHandle: '@editorial',
      creatorProfile: 'Line one.\n\nLine two.',
    });
    expect(formats[1]?.creatorProfile).toBe('Plain profile text.');
  });

  it('parses the narrow version row and fills absent playbook, rubric, stations and author', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        versions: [
          {
            id: 'v-1',
            formatId: 'f-1',
            preset: { version: 1 },
            reason: 'First version.',
            createdAt: CREATED_AT,
          },
        ],
      }),
    );
    const client = createFormatsApiClient({ baseUrl: '', fetchFn });
    await expect(client.listVersions('f-1')).resolves.toEqual([
      {
        id: 'v-1',
        formatId: 'f-1',
        parentId: null,
        preset: { version: 1 },
        playbook: '',
        rubric: '',
        stations: [],
        goldenSet: '',
        author: null,
        reason: 'First version.',
        proposalId: null,
        createdAt: CREATED_AT,
      },
    ]);
    expect(calls[0]?.url).toBe('/api/formats/f-1/versions');
  });

  it('reads every version field when the reply carries them', async () => {
    const rich = versionView({
      parentId: 'v-0',
      preset: { version: 1, format: { fps: 30 } },
      playbook: 'Playbook line.',
      rubric: 'Rubric line.',
      stations: ['script', 'final'],
      goldenSet: 'Golden note.',
      author: 'agent:run-1',
      proposalId: 'p-1',
    });
    const { fetchFn } = fakeFetch(() => envelopeJson({ versions: [rich] }));
    const client = createFormatsApiClient({ baseUrl: '', fetchFn });
    await expect(client.listVersions('f-1')).resolves.toEqual([rich]);
  });

  it('publishes a version at POST /api/formats/:id/versions with the whole content and reason', async () => {
    const published = versionView({
      id: 'v-2',
      parentId: 'v-1',
      playbook: 'New rule.',
      reason: 'Shorten the ending.',
    });
    const draft = {
      preset: { version: 1 as const, format: { fps: 30 } },
      playbook: 'New rule.',
      rubric: 'Match the tone.',
      stations: ['script', 'takes'] as const,
      goldenSet: 'Reel 15 is the bar.',
      reason: 'Shorten the ending.',
    };
    const { fetchFn, calls } = fakeFetch(() => envelopeJson(published));
    const client = createFormatsApiClient({ baseUrl: 'https://factory.example.test', fetchFn });
    await expect(
      client.publishVersion('f-1', {
        ...draft,
        stations: [...draft.stations],
      }),
    ).resolves.toEqual(published);
    expect(calls[0]?.url).toBe('https://factory.example.test/api/formats/f-1/versions');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      preset: { version: 1, format: { fps: 30 } },
      playbook: 'New rule.',
      rubric: 'Match the tone.',
      stations: ['script', 'takes'],
      goldenSet: 'Reel 15 is the bar.',
      reason: 'Shorten the ending.',
    });
  });

  it('turns a malformed reply, a network failure and an error finding into ApiError', async () => {
    const malformed = createFormatsApiClient({
      baseUrl: '',
      fetchFn: fakeFetch(() => envelopeJson({ formats: [{ id: 'f-1', kind: 'soon' }] })).fetchFn,
    });
    await expect(malformed.listFormats()).rejects.toBeInstanceOf(ApiError);

    const network = createFormatsApiClient({
      baseUrl: '',
      fetchFn: () => Promise.reject(new Error('offline')),
    });
    await expect(network.listFormats()).rejects.toBeInstanceOf(ApiError);

    const failing = createFormatsApiClient({
      baseUrl: '',
      fetchFn: fakeFetch(() =>
        JSON.stringify({
          ok: false,
          command: 'formats.versions.create',
          version: '0.1.0',
          durationMs: 1,
          findings: [
            {
              code: 'CR-E9632',
              severity: 'error',
              message: 'The format version could not be published.',
              hint: 'Write a reason.',
            },
          ],
        }),
      ).fetchFn,
    });
    const failure: unknown = await failing
      .publishVersion('f-1', { ...emptyVersionDraft('reel'), reason: ' ' })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).findings[0]?.message).toBe(
      'The format version could not be published.',
    );
  });
});

describe('version diffs', () => {
  it('reports objects key by key in sorted order, arrays by index and scalar changes', () => {
    expect(diffValues({ a: 1 }, { a: 2 })).toEqual([
      { path: 'a', kind: 'changed', before: 1, after: 2 },
    ]);
    expect(diffValues({ a: 1 }, { a: 1 })).toEqual([]);
    expect(diffValues({ b: { x: 1 }, a: [1, 2] }, { b: { x: 1, y: 3 }, a: [1] })).toEqual([
      { path: 'a[1]', kind: 'removed', before: 2 },
      { path: 'b.y', kind: 'added', after: 3 },
    ]);
    expect(diffValues({ value: 'old' }, { value: 'new' })).toEqual([
      { path: 'value', kind: 'changed', before: 'old', after: 'new' },
    ]);
  });

  it('diffs two format versions across playbook, rubric, stations, golden set and preset', () => {
    const before = versionView();
    const after = versionView({
      id: 'v-2',
      parentId: 'v-1',
      preset: { version: 1, format: { fps: 24 } },
      playbook: 'Keep every sentence short.\nEnd on the point.',
      stations: ['script', 'final'],
      goldenSet: 'Reel 16 joins the golden set.',
    });
    const diff = diffFormatVersions(before, after);
    expect(diff.fromVersionId).toBe('v-1');
    expect(diff.toVersionId).toBe('v-2');
    expect(diff.changes).toEqual([
      {
        path: 'goldenSet',
        kind: 'changed',
        before: 'Reel 15 is the bar.',
        after: 'Reel 16 joins the golden set.',
      },
      { path: 'playbook', kind: 'changed', before: before.playbook, after: after.playbook },
      { path: 'preset.format', kind: 'added', after: { fps: 24 } },
      { path: 'stations[1]', kind: 'changed', before: 'takes', after: 'final' },
      { path: 'stations[2]', kind: 'removed', before: 'rough-cut' },
      { path: 'stations[3]', kind: 'removed', before: 'look' },
      { path: 'stations[4]', kind: 'removed', before: 'captions' },
      { path: 'stations[5]', kind: 'removed', before: 'graphics-sound' },
      { path: 'stations[6]', kind: 'removed', before: 'final' },
    ]);
  });

  it('formats diff values as readable text for strings, scalars, objects and absence', () => {
    expect(formatDiffValue('line one')).toBe('line one');
    expect(formatDiffValue(30)).toBe('30');
    expect(formatDiffValue(true)).toBe('true');
    expect(formatDiffValue(null)).toBe('null');
    expect(formatDiffValue(undefined)).toBe('');
    expect(formatDiffValue({ fps: 30 })).toContain('"fps": 30');
  });
});

describe('version history, undo and drafts', () => {
  it('numbers versions from the first write and lists them newest first', () => {
    const first = versionView();
    const second = versionView({
      id: 'v-2',
      parentId: 'v-1',
      createdAt: '2026-12-02T10:00:00.000Z',
    });
    expect(versionNumber([first, second], 'v-1')).toBe(1);
    expect(versionNumber([first, second], 'v-2')).toBe(2);
    expect(versionNumber([first, second], 'missing')).toBeNull();
    expect(versionHistory([first, second])).toEqual([
      { version: second, number: 2 },
      { version: first, number: 1 },
    ]);
    expect(versionHistory([])).toEqual([]);
    expect(latestFormatVersion([first, second])).toBe(second);
    expect(latestFormatVersion([])).toBeUndefined();
  });

  it('finds a version parent and resolves absent station lists to the format kind default', () => {
    const first = versionView();
    const second = versionView({ id: 'v-2', parentId: 'v-1' });
    expect(parentVersion([first, second], second)).toBe(first);
    expect(parentVersion([first, second], first)).toBeUndefined();
    expect(
      effectiveVersionStations(versionView({ stations: ['script', 'final'] }), 'reel'),
    ).toEqual(['script', 'final']);
    expect(
      effectiveVersionStations(versionView({ stations: [], preset: { version: 1 } }), 'story'),
    ).toEqual(['script', 'rough-cut', 'captions', 'graphics-sound', 'final']);
  });

  it('keys a draft source by format and latest version so a refresh keeps the draft', () => {
    const first = versionView();
    const second = versionView({ id: 'v-2', parentId: 'v-1' });
    expect(formatDraftSourceKey('f-1', [first])).toBe(formatDraftSourceKey('f-1', [first]));
    expect(formatDraftSourceKey('f-1', [first])).not.toBe(formatDraftSourceKey('f-2', [first]));
    expect(formatDraftSourceKey('f-1', [first])).not.toBe(
      formatDraftSourceKey('f-1', [first, second]),
    );
    expect(formatDraftSourceKey('f-1', [])).toBe(formatDraftSourceKey('f-1', []));
  });

  it('builds a draft from the latest version without sharing its arrays', () => {
    const version = versionView();
    const draft = draftFromVersion(version);
    expect(draft).toEqual({
      preset: version.preset,
      playbook: version.playbook,
      rubric: version.rubric,
      stations: version.stations,
      goldenSet: version.goldenSet,
      reason: '',
    });
    draft.stations.push('final');
    expect(version.stations).toHaveLength(7);
    const narrow = versionView({ stations: [] });
    expect(draftFromVersion(narrow, 'story').stations).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
  });

  it('starts an empty draft from the kind default stations', () => {
    const draft = emptyVersionDraft('story');
    expect(draft.preset).toEqual({ version: 1 });
    expect(draft.stations).toEqual(['script', 'rough-cut', 'captions', 'graphics-sound', 'final']);
    expect(draft.playbook).toBe('');
    expect(draft.rubric).toBe('');
    expect(draft.goldenSet).toBe('');
    expect(draft.reason).toBe('');
  });

  it('requires a reason and at least one station before a version can be saved', () => {
    const draft = { ...emptyVersionDraft('reel'), reason: '  ' };
    expect(validateVersionDraft(draft)).toBe('formats.reasonRequired');
    expect(validateVersionDraft({ ...draft, reason: 'New rule.', stations: [] })).toBe(
      'formats.stationsRequired',
    );
    expect(validateVersionDraft({ ...draft, reason: 'New rule.' })).toBeNull();
  });

  it('toggles stations in canonical line order', () => {
    expect(toggleStation(['script', 'final'], 'takes')).toEqual(['script', 'takes', 'final']);
    expect(toggleStation(['script', 'takes', 'final'], 'takes')).toEqual(['script', 'final']);
    expect(toggleStation([], 'captions')).toEqual(['captions']);
  });

  it('builds the undo draft from the restored version content with the undo reason', () => {
    const restored = versionView();
    expect(buildUndoDraft(restored, 'Undo to version 1.')).toEqual({
      preset: restored.preset,
      playbook: restored.playbook,
      rubric: restored.rubric,
      stations: restored.stations,
      goldenSet: restored.goldenSet,
      reason: 'Undo to version 1.',
    });
    expect(buildUndoDraft(versionView({ stations: [] }), 'Undo.', 'story').stations).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
  });

  it('appends a published version and replaces a repeated id instead of duplicating it', () => {
    const first = versionView();
    const second = versionView({ id: 'v-2', parentId: 'v-1' });
    expect(applyVersion([first], second)).toEqual([first, second]);
    const updated = { ...second, reason: 'Changed reason.' };
    expect(applyVersion([first, second], updated)).toEqual([first, updated]);
  });
});

describe('format display helpers', () => {
  it('allows hand editing only for owners', () => {
    expect(canEditFormat('owner')).toBe(true);
    for (const role of ['approver', 'operator', 'viewer'] as const) {
      expect(canEditFormat(role), role).toBe(false);
    }
  });

  it('sorts formats by creator name, kind order and label', () => {
    const formats = [
      formatView({ id: 'f-3', kind: 'youtube', displayName: 'Third' }),
      formatView({ id: 'f-2', kind: 'story', displayName: 'Second' }),
      formatView({ id: 'f-1', kind: 'reel', displayName: 'First' }),
      formatView({
        id: 'f-4',
        creatorId: 'c-0',
        creatorDisplayName: 'Alpha',
        creatorSlug: 'alpha',
        kind: 'reel',
        displayName: 'Alpha reel',
      }),
    ];
    expect(sortFormats(formats).map((format) => format.id)).toEqual(['f-4', 'f-1', 'f-2', 'f-3']);
    expect(formats.map((format) => format.id)).toEqual(['f-3', 'f-2', 'f-1', 'f-4']);
  });

  it('reads the preset summary fields and leaves absent ones null', () => {
    expect(
      presetSummary({
        version: 1,
        format: { width: 1080, height: 1920, fps: 30, export: 'reel' },
        sound: { master: { lufs: -14 } },
      }),
    ).toEqual({ width: 1080, height: 1920, fps: 30, exportProfile: 'reel', lufs: -14 });
    expect(presetSummary({ version: 1 })).toEqual({
      width: null,
      height: null,
      fps: null,
      exportProfile: null,
      lufs: null,
    });
  });

  it('names an author or falls back to the unknown-author text', () => {
    expect(formatVersionAuthorText('user:u-1', 'en')).toBe('user:u-1');
    expect(formatVersionAuthorText(null, 'en')).toBe('Author not recorded');
    expect(formatVersionAuthorText(null, 'fa')).toBe('نویسنده ثبت نشده است');
  });

  it('labels a version number with the language digits', () => {
    expect(versionLabel(2, 'en')).toBe('v2');
    expect(versionLabel(2, 'fa')).toBe('نسخه‌ی ۲');
  });
});

describe('formats messages', () => {
  it('has the same keys in English and Persian with no dash characters in Persian', () => {
    expect(findMissingFormatsKeys(formatsEnglishMessages, formatsPersianMessages)).toEqual([]);
    for (const [key, value] of Object.entries(formatsEnglishMessages)) {
      expect(formatsPersianMessages[key as keyof typeof formatsPersianMessages]).toBeTruthy();
      expect(value).not.toBe('');
    }
    for (const [key, value] of Object.entries(formatsPersianMessages)) {
      expect(value, key).not.toBe('');
      expect(value, key).not.toMatch(/[—–]/u);
    }
  });

  it('fills placeholders and keeps unknown ones visible', () => {
    expect(translateFormats('en', 'formats.heading', { kind: 'Reel' })).toBe('Format: Reel');
    expect(translateFormats('en', 'formats.heading', {})).toBe('Format: {kind}');
    expect(translateFormats('fa', 'formats.undoReason', { version: '۱' })).toBe(
      'بازگردانی به نسخه‌ی ۱.',
    );
  });
});
