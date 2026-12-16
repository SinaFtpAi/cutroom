import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { CreatorPage, CreatorsPage } from '../src/creators/index.js';
import * as creatorsModule from '../src/creators/index.js';
import { FormatPage, FormatsPage } from '../src/formats/index.js';
import * as formatsModule from '../src/formats/index.js';
import type { FormatsApi } from '../src/formats/index.js';
import type { FormatVersionView, FormatView } from '../src/formats/types.js';

/**
 * Server-rendered creators and formats pages (task P10.14): creator
 * cards and profile pages, the format head, preset summary, playbook,
 * rubric, stations, golden set, newest-first version history with
 * view-diff and owner-only undo, owner-only hand editing and the ask
 * agent seam, in English and Persian. The interactive edit, diff and
 * undo journey is pinned in `e2e/formats.spec.ts`.
 */

const CREATED_AT = '2026-12-01T10:00:00.000Z';

const FORMAT: FormatView = {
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
};

const PRESET = {
  version: 1 as const,
  format: { width: 1080, height: 1920, fps: 30, export: 'reel' },
  sound: { master: { lufs: -14 } },
};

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
    preset: PRESET,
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

const V1 = versionView();
const V2 = versionView({
  id: 'v-2',
  parentId: 'v-1',
  playbook: 'Keep every sentence short.\nEnd on the point.',
  reason: 'Shorten the ending.',
  author: 'agent:run-1',
  createdAt: '2026-12-02T10:00:00.000Z',
});

const UNUSED_API: FormatsApi = {
  listFormats: () => Promise.resolve([]),
  listVersions: () => Promise.resolve([]),
  publishVersion: () => Promise.reject(new Error('A static render must not publish.')),
};

describe('creators and formats barrels', () => {
  it('export the pages and the pure helpers', () => {
    expect(formatsModule.FormatPage).toBe(FormatPage);
    expect(formatsModule.FormatsPage).toBe(FormatsPage);
    expect(typeof formatsModule.diffFormatVersions).toBe('function');
    expect(typeof formatsModule.createFormatsApiClient).toBe('function');
    expect(creatorsModule.CreatorsPage).toBe(CreatorsPage);
    expect(creatorsModule.CreatorPage).toBe(CreatorPage);
    expect(typeof creatorsModule.groupCreators).toBe('function');
  });
});

describe('FormatPage render', () => {
  it('shows the head, preset summary, playbook, rubric, stations, golden set and version history newest first', () => {
    const html = renderToStaticMarkup(
      createElement(FormatPage, {
        api: UNUSED_API,
        language: 'en',
        formatId: 'f-1',
        role: 'owner',
        initialFormat: FORMAT,
        initialVersions: [V1, V2],
        onAskAgent: vi.fn(),
      }),
    );
    expect(html).toContain('data-testid="format-page"');
    expect(html).toContain('Format: Reel');
    expect(html).toContain('Editorial team');
    expect(html).toContain('data-testid="format-preset-summary"');
    expect(html).toContain('1,080');
    expect(html).toContain('1,920');
    expect(html).toContain('30');
    expect(html).toContain('-14 LUFS');
    expect(html).toContain('data-testid="format-playbook"');
    expect(html).toContain('Keep every sentence short.');
    expect(html).toContain('data-testid="format-rubric"');
    expect(html).toContain('Match the tone.');
    expect(html).toContain('data-testid="format-stations"');
    expect(html).toContain('Graphics and sound');
    expect(html).toContain('data-testid="format-golden-set"');
    expect(html).toContain('Reel 15 is the bar.');
    expect(html).toContain('data-testid="format-versions"');
    expect(html).toContain('data-testid="version-row"');
    expect(html.indexOf('data-testid="version-row" data-version-id="v-2"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-version-id="v-2"')).toBeLessThan(
      html.indexOf('data-version-id="v-1"'),
    );
    expect(html).toContain('Shorten the ending.');
    expect(html).toContain('First version.');
    expect(html).toContain('Undo writes a new version');
    // The edit form is present for the owner, including the ask-agent seam.
    expect(html).toContain('data-testid="format-playbook-input"');
    expect(html).toContain('data-testid="format-rubric-input"');
    expect(html).toContain('data-testid="format-golden-set-input"');
    expect(html).toContain('data-testid="format-station-takes"');
    expect(html).toContain('data-testid="format-reason"');
    expect(html).toContain('data-testid="format-save"');
    expect(html).toContain('data-testid="format-ask-agent"');
    expect(html).toContain('data-testid="version-diff-v-2"');
    expect(html).toContain('data-testid="version-undo-v-2"');
    // The root version has no parent to diff against or restore.
    expect(html).not.toContain('data-testid="version-diff-v-1"');
    expect(html).not.toContain('data-testid="version-undo-v-1"');
  });

  it('renders a read-only page with an owner hint for a non-owner', () => {
    const html = renderToStaticMarkup(
      createElement(FormatPage, {
        api: UNUSED_API,
        language: 'en',
        formatId: 'f-1',
        role: 'approver',
        initialFormat: FORMAT,
        initialVersions: [V1, V2],
        onAskAgent: vi.fn(),
      }),
    );
    expect(html).toContain('Only an owner can edit a format.');
    expect(html).toContain('data-testid="format-playbook"');
    expect(html).toContain('data-testid="version-diff-v-2"');
    expect(html).not.toContain('data-testid="format-save"');
    expect(html).not.toContain('data-testid="format-playbook-input"');
    expect(html).not.toContain('data-testid="version-undo-v-2"');
    expect(html).not.toContain('data-testid="format-ask-agent"');
  });

  it('renders labels, stations and version numbers in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(FormatPage, {
        api: UNUSED_API,
        language: 'fa',
        formatId: 'f-1',
        role: 'owner',
        initialFormat: FORMAT,
        initialVersions: [V1, V2],
      }),
    );
    expect(html).toContain('قالب: ریل');
    expect(html).toContain('دستورالعمل');
    expect(html).toContain('معیار داوری');
    expect(html).toContain('ایستگاه‌ها');
    expect(html).toContain('نسخه‌ها');
    expect(html).toContain('نسخه‌ی ۲');
    expect(html).toContain('متن');
  });
});

describe('FormatsPage render', () => {
  it('lists formats with links to their pages and shows an empty state', () => {
    const html = renderToStaticMarkup(
      createElement(FormatsPage, {
        api: UNUSED_API,
        language: 'en',
        initialFormats: [FORMAT],
      }),
    );
    expect(html).toContain('data-testid="formats-list"');
    expect(html).toContain('Demo reel');
    expect(html).toContain('href="/formats/f-1"');
    expect(html).toContain('data-testid="format-creator"');

    const empty = renderToStaticMarkup(
      createElement(FormatsPage, { api: UNUSED_API, language: 'en', initialFormats: [] }),
    );
    expect(empty).toContain('data-testid="formats-empty"');
    expect(empty).toContain('There are no formats yet.');
  });
});

describe('CreatorsPage and CreatorPage render', () => {
  it('shows one card per creator with display name, handle, format count and the open action', () => {
    const html = renderToStaticMarkup(
      createElement(CreatorsPage, {
        api: UNUSED_API,
        language: 'en',
        initialFormats: [FORMAT],
      }),
    );
    expect(html).toContain('data-testid="creators-list"');
    expect(html).toContain('data-testid="creator-card"');
    expect(html).toContain('Editorial team');
    expect(html).toContain('data-testid="creator-handle"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('@editorial');
    expect(html).toContain('1 format');
    expect(html).toContain('href="/creators/c-1"');
    expect(html).toContain('Open formats');
  });

  it('shows a creator profile and its formats, with empty states when absent', () => {
    const html = renderToStaticMarkup(
      createElement(CreatorPage, {
        api: UNUSED_API,
        language: 'en',
        creatorId: 'c-1',
        initialFormats: [FORMAT],
      }),
    );
    expect(html).toContain('data-testid="creator-page"');
    expect(html).toContain('Editorial team');
    expect(html).toContain('data-testid="creator-profile"');
    expect(html).toContain('Warm, direct tone.');
    expect(html).toContain('data-testid="creator-formats"');
    expect(html).toContain('Demo reel');
    expect(html).toContain('href="/formats/f-1"');

    const withoutProfile = renderToStaticMarkup(
      createElement(CreatorPage, {
        api: UNUSED_API,
        language: 'en',
        creatorId: 'c-1',
        initialFormats: [{ ...FORMAT, creatorProfile: null }],
      }),
    );
    expect(withoutProfile).toContain('No profile text yet.');
  });

  it('renders Persian labels on the creator pages', () => {
    const list = renderToStaticMarkup(
      createElement(CreatorsPage, {
        api: UNUSED_API,
        language: 'fa',
        initialFormats: [FORMAT],
      }),
    );
    expect(list).toContain('سازندگان');
    expect(list).toContain('باز کردن قالب‌ها');
    expect(list).toContain('۱ قالب');

    const detail = renderToStaticMarkup(
      createElement(CreatorPage, {
        api: UNUSED_API,
        language: 'fa',
        creatorId: 'c-1',
        initialFormats: [FORMAT],
      }),
    );
    expect(detail).toContain('پروفایل');
    expect(detail).toContain('قالب‌ها');
  });
});
