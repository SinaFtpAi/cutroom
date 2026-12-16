import { describe, expect, it } from 'vitest';

import {
  PresetSchema,
  StationListSchema,
  defaultStationNames,
  resolveStationNames,
} from '../src/index.js';

/**
 * The preset `stations:` key (P9.09, additive): a format lists the stations
 * it uses in line order; stories default without `takes` and `look`.
 */
describe('StationListSchema', () => {
  it('accepts the full line and a story subset in order', () => {
    expect(
      StationListSchema.parse([
        'script',
        'takes',
        'rough-cut',
        'look',
        'captions',
        'graphics-sound',
        'final',
      ]),
    ).toHaveLength(7);
    expect(StationListSchema.parse(['script', 'captions', 'final'])).toEqual([
      'script',
      'captions',
      'final',
    ]);
  });

  it.each<unknown>([
    [],
    ['final', 'script'],
    ['script', 'script'],
    ['colour'],
    ['script', 'takes', 'script'],
  ])('rejects %j', (value) => {
    expect(StationListSchema.safeParse(value).success).toBe(false);
  });
});

describe('preset stations key', () => {
  it('is additive: layers without it stay valid, layers with it parse', () => {
    expect(PresetSchema.parse({ version: 1 })).toEqual({ version: 1 });
    expect(PresetSchema.parse({ version: 1, stations: ['script', 'final'] })).toEqual({
      version: 1,
      stations: ['script', 'final'],
    });
    expect(() => PresetSchema.parse({ version: 1, stations: ['final', 'script'] })).toThrow();
  });
});

describe('station defaults per kind', () => {
  it('defaults reels and YouTube to the full seven-station line', () => {
    expect(defaultStationNames('reel')).toEqual([
      'script',
      'takes',
      'rough-cut',
      'look',
      'captions',
      'graphics-sound',
      'final',
    ]);
    expect(defaultStationNames('youtube')).toEqual(defaultStationNames('reel'));
  });

  it('defaults stories without takes and look', () => {
    expect(defaultStationNames('story')).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
  });

  it('prefers the preset list over the kind default', () => {
    expect(resolveStationNames(['takes', 'final'], 'story')).toEqual(['takes', 'final']);
    expect(resolveStationNames(undefined, 'story')).toEqual(defaultStationNames('story'));
  });
});
