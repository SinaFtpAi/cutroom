import { describe, expect, it } from 'vitest';

import {
  creatorDisplayName,
  creatorFormatCountText,
  creatorPath,
  creatorsPath,
  formatPath,
  formatsPath,
  groupCreators,
} from '../src/creators/creators.js';
import {
  creatorsEnglishMessages,
  creatorsPersianMessages,
  findMissingCreatorsKeys,
  translateCreators,
} from '../src/creators/messages.js';
import type { FormatView } from '../src/formats/types.js';

/**
 * Creator pages (task P10.14): creators are grouped from the formats
 * list, sorted by display name, keep their handle and profile text,
 * link to their own page and to each format, and both catalogues
 * stay in parity with no dash characters in Persian copy.
 */

/**
 * Builds one format view for grouping.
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
    currentVersionId: null,
    creatorSlug: 'editorial',
    creatorDisplayName: 'Editorial team',
    creatorHandle: '@editorial',
    creatorProfile: 'Warm, direct tone.',
    displayName: 'Demo reel',
    ...overrides,
  };
}

describe('groupCreators', () => {
  it('groups formats by creator, keeps creator details and sorts creators by display name', () => {
    const formats = [
      formatView({
        id: 'f-2',
        creatorId: 'c-2',
        creatorSlug: 'beta',
        creatorDisplayName: 'Beta studio',
        creatorHandle: '@beta',
        creatorProfile: 'Bold cuts.',
        kind: 'story',
      }),
      formatView({ id: 'f-1' }),
      formatView({
        id: 'f-3',
        creatorId: 'c-2',
        creatorSlug: 'beta',
        creatorDisplayName: 'Beta studio',
        creatorHandle: '@beta',
        creatorProfile: 'Bold cuts.',
        kind: 'reel',
      }),
      formatView({ id: 'f-4', kind: 'youtube', displayName: 'Reel long' }),
    ];
    const creators = groupCreators(formats);
    expect(creators.map((creator) => creator.id)).toEqual(['c-2', 'c-1']);
    expect(creators[0]).toMatchObject({
      id: 'c-2',
      slug: 'beta',
      displayName: 'Beta studio',
      handle: '@beta',
      profile: 'Bold cuts.',
    });
    expect(creators[0]?.formats.map((format) => format.id)).toEqual(['f-3', 'f-2']);
    expect(creators[1]?.formats.map((format) => format.id)).toEqual(['f-1', 'f-4']);
  });

  it('keeps the first non-empty handle and profile and falls back to the slug when unnamed', () => {
    const creators = groupCreators([
      formatView({
        id: 'f-1',
        creatorId: 'c-9',
        creatorSlug: 'solo',
        creatorDisplayName: null,
        creatorHandle: null,
        creatorProfile: null,
      }),
      formatView({
        id: 'f-2',
        creatorId: 'c-9',
        creatorSlug: 'solo',
        creatorDisplayName: null,
        creatorHandle: '@solo',
        creatorProfile: 'Second row has the profile.',
      }),
    ]);
    expect(creators).toHaveLength(1);
    const creator = creators[0];
    if (creator === undefined) {
      throw new Error('Expected one creator.');
    }
    expect(creator.displayName).toBeNull();
    expect(creator.handle).toBe('@solo');
    expect(creator.profile).toBe('Second row has the profile.');
    expect(creatorDisplayName(creator)).toBe('solo');
  });

  it('returns an empty list for no formats', () => {
    expect(groupCreators([])).toEqual([]);
  });
});

describe('creator display and paths', () => {
  it('falls back from display name to slug to id', () => {
    const creators = groupCreators([formatView()]);
    const creator = creators[0];
    if (creator === undefined) {
      throw new Error('Expected one creator.');
    }
    expect(creatorDisplayName({ ...creator, displayName: 'Named' })).toBe('Named');
    expect(creatorDisplayName({ ...creator, displayName: null, slug: 'slug' })).toBe('slug');
    expect(creatorDisplayName({ ...creator, displayName: null, slug: null })).toBe('c-1');
  });

  it('writes a counted format line in both languages', () => {
    expect(creatorFormatCountText(1, 'en')).toBe('1 format');
    expect(creatorFormatCountText(3, 'en')).toBe('3 formats');
    expect(creatorFormatCountText(3, 'fa')).toBe('۳ قالب');
  });

  it('builds encoded page paths', () => {
    expect(creatorsPath()).toBe('/creators');
    expect(creatorPath('c 1')).toBe('/creators/c%201');
    expect(formatsPath()).toBe('/formats');
    expect(formatPath('f/1')).toBe('/formats/f%2F1');
  });
});

describe('creators messages', () => {
  it('has the same keys in both languages with no dash characters in Persian', () => {
    expect(findMissingCreatorsKeys(creatorsEnglishMessages, creatorsPersianMessages)).toEqual([]);
    for (const [key, value] of Object.entries(creatorsPersianMessages)) {
      expect(value, key).not.toBe('');
      expect(value, key).not.toMatch(/[—–]/u);
    }
  });

  it('fills placeholders', () => {
    expect(translateCreators('en', 'creators.formatCountMany', { count: '3' })).toBe('3 formats');
    expect(translateCreators('fa', 'creators.formatCountOne', { count: '۱' })).toBe('۱ قالب');
    expect(translateCreators('en', 'creators.formatCountMany')).toBe('{count} formats');
  });
});
