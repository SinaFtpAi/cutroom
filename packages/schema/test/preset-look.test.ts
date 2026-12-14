import { describe, expect, it } from 'vitest';

import { FinishPresetSchema, LookPresetSchema, PresetSchema } from '../src/index.js';

/**
 * Tests for the preset `look.finish` finishing treatments (task P6.11,
 * additive): seeded film grain, vignette, regional blur, sharpen and
 * halation keys the look station can change per range. Every key is
 * optional so preset layers that predate the section stay valid and
 * inherit the finish node's defaults (all treatments off).
 */

describe('preset look.finish (P6.11)', () => {
  it('accepts a full look.finish block in a preset layer', () => {
    const parsed = PresetSchema.parse({
      version: 1,
      look: {
        finish: {
          grain_strength: 0.4,
          grain_seed: 7,
          vignette_strength: 0.5,
          sharpen_amount: 0.3,
          halation_strength: 0.6,
          halation_radius_px: 18,
          blur_region: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
          blur_sigma_px: 10,
          blur_feather_px: 6,
        },
      },
    });
    expect(parsed.look?.finish?.grain_strength).toBe(0.4);
    expect(parsed.look?.finish?.grain_seed).toBe(7);
    expect(parsed.look?.finish?.blur_region?.width).toBe(0.5);
  });

  it('keeps presets without a look section valid (additive change)', () => {
    expect(PresetSchema.parse({ version: 1 }).look).toBeUndefined();
    expect(PresetSchema.parse({ version: 1, look: {} }).look).toEqual({});
    expect(LookPresetSchema.parse({}).finish).toBeUndefined();
    expect(FinishPresetSchema.parse({}).grain_strength).toBeUndefined();
  });

  it('rejects out-of-range treatment values and regions outside the frame', () => {
    expect(() => FinishPresetSchema.parse({ grain_strength: 1.5 })).toThrow();
    expect(() => FinishPresetSchema.parse({ grain_strength: -0.1 })).toThrow();
    expect(() => FinishPresetSchema.parse({ grain_seed: -1 })).toThrow();
    expect(() => FinishPresetSchema.parse({ grain_seed: 1.5 })).toThrow();
    expect(() => FinishPresetSchema.parse({ vignette_strength: 1.1 })).toThrow();
    expect(() => FinishPresetSchema.parse({ sharpen_amount: -0.2 })).toThrow();
    expect(() => FinishPresetSchema.parse({ halation_strength: 2 })).toThrow();
    expect(() => FinishPresetSchema.parse({ halation_radius_px: -1 })).toThrow();
    // The pixel caps match the blur sigma cap (150 px), so a radius
    // past ffmpeg gblur's 1024 sigma ceiling fails at the preset too.
    expect(FinishPresetSchema.parse({ halation_radius_px: 150 }).halation_radius_px).toBe(150);
    expect(() => FinishPresetSchema.parse({ halation_radius_px: 151 })).toThrow();
    expect(() => FinishPresetSchema.parse({ halation_radius_px: 1025 })).toThrow();
    expect(() => FinishPresetSchema.parse({ blur_sigma_px: 0 })).toThrow();
    expect(() => FinishPresetSchema.parse({ blur_feather_px: -1 })).toThrow();
    expect(FinishPresetSchema.parse({ blur_feather_px: 150 }).blur_feather_px).toBe(150);
    expect(() => FinishPresetSchema.parse({ blur_feather_px: 151 })).toThrow();
    expect(() =>
      FinishPresetSchema.parse({ blur_region: { x: 0.6, y: 0, width: 0.5, height: 0.5 } }),
    ).toThrow();
    expect(() =>
      FinishPresetSchema.parse({ blur_region: { x: 0, y: 0.6, width: 0.5, height: 0.5 } }),
    ).toThrow();
    expect(() => FinishPresetSchema.parse({ bogus_key: 1 })).toThrow();
    expect(() => PresetSchema.parse({ version: 1, look: { bogus_key: 1 } })).toThrow();
  });
});
