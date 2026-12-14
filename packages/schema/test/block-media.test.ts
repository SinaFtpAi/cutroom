import { describe, expect, it } from 'vitest';

import type { BlockManifest, Cue, Edit } from '../src/index.js';
import {
  BlockManifestSchema,
  CueEffectSchema,
  CueSchema,
  EditSchema,
} from '../src/index.js';

/**
 * Schema surface for block media, sounds, and cue effects (task
 * P5.13): a `media` variable type so a cue can name a media-store
 * hash, a manifest `sounds` list for the block's `<audio>` elements,
 * and an additive `effects` list on a cue naming registry components
 * (camera moves, text effects, textures) with their own variables.
 */

/** One valid manifest carrying the new surface. */
const MEDIA_MANIFEST: BlockManifest = {
  version: 1,
  name: 'series/broll-card',
  description: 'Shows a b-roll clip with a whoosh.',
  layer: ['full'],
  duration: { min_s: 0.6, default: 2 },
  variables: [
    { id: 'brollClip', type: 'media', description: 'Media-store hash of the b-roll clip.' },
    { id: 'caption', type: 'string', default: 'clip' },
  ],
  sounds: [{ id: 'whoosh', gain_db: -12 }],
  composition: 'index.html',
};

/** One valid cue carrying a camera-shake effect. */
const EFFECT_CUE: Cue = {
  block: 'series/broll-card',
  at: { frame: 210 },
  layer: 'full',
  vars: {
    brollClip: 'a'.repeat(64),
  },
  effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
};

describe('block media and cue effects schemas (P5.13)', () => {
  it('accepts a media variable and a sounds list in a block manifest', () => {
    const parsed = BlockManifestSchema.parse(MEDIA_MANIFEST);
    expect(parsed.variables[0]?.type).toBe('media');
    expect(parsed.sounds).toEqual([{ id: 'whoosh', gain_db: -12 }]);
  });

  it('accepts a manifest sound without an explicit gain', () => {
    const parsed = BlockManifestSchema.parse({
      ...MEDIA_MANIFEST,
      sounds: [{ id: 'whoosh' }],
    });
    expect(parsed.sounds).toEqual([{ id: 'whoosh' }]);
  });

  it('rejects a manifest sound with no id', () => {
    expect(() =>
      BlockManifestSchema.parse({ ...MEDIA_MANIFEST, sounds: [{ gain_db: -3 }] }),
    ).toThrow();
  });

  it('accepts cue effects naming a registry component with variables', () => {
    const parsed = CueEffectSchema.parse({ component: 'camera-shake', vars: { strength: 9 } });
    expect(parsed.component).toBe('camera-shake');
    expect(parsed.vars).toEqual({ strength: 9 });
    const cue = CueSchema.parse(EFFECT_CUE);
    expect(cue.effects).toEqual([{ component: 'camera-shake', vars: { strength: 9 } }]);
  });

  it('accepts a cue effect without variables', () => {
    const parsed = CueEffectSchema.parse({ component: 'grain' });
    expect(parsed.component).toBe('grain');
    expect(parsed.vars).toBeUndefined();
  });

  it('rejects a cue effect with no component name', () => {
    expect(() => CueEffectSchema.parse({ vars: { strength: 9 } })).toThrow();
    expect(() => CueEffectSchema.parse({ component: '  ' })).toThrow();
  });

  it('rejects unknown keys on a cue effect', () => {
    expect(() => CueEffectSchema.parse({ component: 'grain', duration: 2 })).toThrow();
  });

  it('parses an edit whose cue carries effects and a media variable value', () => {
    const edit: Edit = {
      version: 1,
      kind: 'reel',
      preset: 'sina/reel',
      title: 'Media variables',
      sources: [{ id: 'A', path: 'footage/a.mov' }],
      cues: [EFFECT_CUE],
    };
    const parsed = EditSchema.parse(edit);
    expect(parsed.cues?.[0]?.effects?.[0]?.component).toBe('camera-shake');
  });
});
