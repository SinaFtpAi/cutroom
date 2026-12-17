import { describe, expect, it } from 'vitest';

import { AssetSourceSchema, EditSchema } from '../src/index.js';

/**
 * Tests for the additive `asset_sources` edit key (task P6.10, F-59):
 * every non-footage asset an edit uses (music, SFX, b-roll, images,
 * fonts, registry items) carries a source record with a path, a kind,
 * and the url, author, licence and credit line the final credits file
 * is built from. The schema stays permissive about absent fields on
 * purpose: an incomplete record must parse so export QA can fail it
 * with a finding that names the missing field, not a schema error.
 */

/** One complete edit carrying a fetched SFX source record. */
const EDIT_WITH_ASSET_SOURCE = {
  version: 1,
  kind: 'reel',
  preset: 'demo/reel',
  title: 'Asset source fixture',
  sources: [{ id: 'A', path: 'footage/R15.MOV' }],
  sound: {
    sfx: [{ at: { segment: 'L01' }, sound: 'click-soft', gain_db: -18 }],
  },
  asset_sources: [
    {
      path: 'sound/sfx/click-soft.mp3',
      kind: 'sfx',
      url: 'https://freesound.org/people/Kinoton/sounds/351256',
      author: 'Kinoton',
      licence: 'cc0',
      credit: '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
      licence_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
    },
  ],
} as const;

describe('edit asset_sources (P6.10)', () => {
  it('accepts a complete source record', () => {
    const parsed = EditSchema.parse(EDIT_WITH_ASSET_SOURCE);
    expect(parsed.asset_sources).toEqual([
      {
        path: 'sound/sfx/click-soft.mp3',
        kind: 'sfx',
        url: 'https://freesound.org/people/Kinoton/sounds/351256',
        author: 'Kinoton',
        licence: 'cc0',
        credit: '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
        licence_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      },
    ]);
  });

  it('keeps asset_sources optional for edits that carry none', () => {
    const parsed = EditSchema.parse({
      version: 1,
      kind: 'reel',
      preset: 'demo/reel',
      title: 'No asset sources',
      sources: [{ id: 'A', path: 'footage/R15.MOV' }],
    });
    expect(parsed.asset_sources).toBeUndefined();
  });

  it('accepts every asset kind an edit can use', () => {
    for (const kind of ['music', 'sfx', 'b-roll', 'image', 'font', 'registry', 'other'] as const) {
      const parsed = AssetSourceSchema.parse({ path: 'asset.bin', kind, licence: 'own' });
      expect(parsed.kind).toBe(kind);
    }
  });

  it('parses a record with fields absent so QA can name what is missing', () => {
    const parsed = AssetSourceSchema.parse({ path: 'audio/music/bed.mp3', kind: 'music' });
    expect(parsed.licence).toBeUndefined();
    expect(parsed.url).toBeUndefined();
    expect(parsed.author).toBeUndefined();
    expect(parsed.credit).toBeUndefined();
  });

  it('rejects an unknown asset kind, an unknown key and empty strings', () => {
    expect(() => AssetSourceSchema.parse({ path: 'x.mp3', kind: 'video' })).toThrow();
    expect(() => AssetSourceSchema.parse({ path: 'x.mp3', kind: 'sfx', bogus: 1 })).toThrow();
    expect(() => AssetSourceSchema.parse({ path: '', kind: 'sfx' })).toThrow();
    expect(() => AssetSourceSchema.parse({ path: 'x.mp3', kind: 'sfx', licence: ' ' })).toThrow();
    expect(() => AssetSourceSchema.parse({ path: 'x.mp3', kind: 'sfx', url: ' ' })).toThrow();
  });

  it('rejects asset_sources with the wrong shape at the edit level', () => {
    expect(() =>
      EditSchema.parse({ ...EDIT_WITH_ASSET_SOURCE, asset_sources: { path: 'x.mp3' } }),
    ).toThrow();
    expect(() =>
      EditSchema.parse({ ...EDIT_WITH_ASSET_SOURCE, asset_sources: [{ kind: 'sfx' }] }),
    ).toThrow();
  });
});
