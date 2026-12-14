import {
  array,
  assert,
  boolean,
  constant,
  constantFrom,
  double,
  integer,
  oneof,
  property,
  record,
  string,
  tuple,
} from 'fast-check';
import { describe, it } from 'vitest';
import type { Arbitrary } from 'fast-check';

import { resolvePreset } from '../src/index.js';

/**
 * Property tests for preset merging (task P1.06, `plan/testing.md` section 1).
 *
 * The generated layers only set leaves at paths whose schema type is fixed,
 * with schema-valid values, over one complete base layer. That is the domain
 * real preset layers live in: the preset schema fixes the type at every path,
 * so a scalar never meets an object at the same path across valid layers.
 * Over that domain the merge must be associative (grouping layers into
 * sub-merges first changes nothing) and the origin of every leaf must be the
 * last layer that set it. `null` deletion is not generated here because a
 * tombstone is not associative as a plain value (deleting a key and later
 * setting a sibling below it depends on grouping); null handling is pinned
 * by unit tests in `preset.test.ts` instead.
 */

/**
 * The leaves one generated override layer may set, each absent (`undefined`
 * here means the layer does not set the leaf at all).
 */
interface OverrideLeaves {
  gap_s: [number, number] | undefined;
  silence_db: number | undefined;
  lufs: number | undefined;
  under_voice_lu: number | undefined;
  style: string | undefined;
  fps: number | undefined;
  blocks: string[] | undefined;
  critic: boolean | undefined;
  model: string | undefined;
}

/**
 * One generated leaf setting: present with a schema-valid value, or absent.
 *
 * @param arbitrary - Arbitrary for the leaf value when present.
 * @returns An arbitrary that is the value or `undefined`.
 */
function sometimes<T>(arbitrary: Arbitrary<T>): Arbitrary<T | undefined> {
  return oneof(constant(undefined), arbitrary);
}

/** Positive seconds pair for `cut.gap_s`, lower bound first as generated. */
const arbitraryGapPair: Arbitrary<[number, number]> = tuple(
  double({ min: 0.05, max: 1, noNaN: true, noDefaultInfinity: true }),
  double({ min: 0.05, max: 1, noNaN: true, noDefaultInfinity: true }),
);

/** One generated override layer's leaf settings. */
const arbitraryLeaves: Arbitrary<OverrideLeaves> = record({
  gap_s: sometimes(arbitraryGapPair),
  silence_db: sometimes(integer({ min: -60, max: -20 })),
  lufs: sometimes(integer({ min: -23, max: -8 })),
  under_voice_lu: sometimes(integer({ min: 6, max: 24 })),
  style: sometimes(constantFrom('band', 'karaoke', 'minimal')),
  fps: sometimes(constantFrom(24, 25, 30, 50, 60)),
  blocks: sometimes(array(constantFrom('series/*', 'props/*'), { maxLength: 2 })),
  critic: sometimes(boolean()),
  // The schema trims model and requires a non-empty result; generate only
  // already-trimmed strings so the resolved value equals the generated one.
  model: sometimes(
    string({ minLength: 1, maxLength: 10 }).filter(
      (value) => value.trim().length > 0 && value.trim() === value,
    ),
  ),
});

/**
 * One generated layer setting every watched leaf, for the both-ways
 * associativity property (see that test for why completeness matters).
 */
const arbitraryCompleteLeaves: Arbitrary<OverrideLeaves> = record({
  gap_s: arbitraryGapPair,
  silence_db: integer({ min: -60, max: -20 }),
  lufs: integer({ min: -23, max: -8 }),
  under_voice_lu: integer({ min: 6, max: 24 }),
  style: constantFrom('band', 'karaoke', 'minimal'),
  fps: constantFrom(24, 25, 30, 50, 60),
  blocks: array(constantFrom('series/*', 'props/*'), { maxLength: 2 }),
  critic: boolean(),
  // Already trimmed, as in arbitraryLeaves (the schema trims this leaf).
  model: string({ minLength: 1, maxLength: 10 }).filter(
    (value) => value.trim().length > 0 && value.trim() === value,
  ),
});

/**
 * Builds one complete base preset data object for the properties, freshly on
 * every call so resolution tests never share mutable state.
 *
 * @returns The base layer data.
 */
function completeBaseData(): Record<string, unknown> {
  return {
    version: 1,
    format: { width: 1080, height: 1920, fps: 30, export: 'reel' },
    language: { ui: 'fa', digits: 'persian', latin_terms: 'latin' },
    cut: {
      gap_s: [0.12, 0.18],
      chapter_gap_s: [0.3, 0.4],
      handle_in_s: 0.1,
      handle_out_s: 0.2,
      silence_db: -40,
      silence_min_s: 0.12,
      join_fade_s: 0.008,
      setup_atempo: 1,
    },
    camera: { layouts: { F: {}, S: {} }, drift: { rate: 0.005, cap: 0.03 }, anchor: 'head' },
    grade: { input: 'auto', lut: null, look: null, skin_check: true },
    matte: { enabled: true, engine: 'mattehq', device: 'auto', erode_px: 2, feather_px: 1.5 },
    captions: {
      engine: 'hyperframes',
      style: 'band',
      font: 'Vazirmatn',
      weight: 800,
      words: [3, 5],
      position: {},
    },
    graphics: { blocks: ['series/*'], palette: {}, safe_zone: 'reel' },
    sound: {
      voice: { clean: 'deepfilternet' },
      bed: { under_voice_lu: 13, highpass_hz: 40 },
      master: { lufs: -14, true_peak: -1.5, limiter: 0.89 },
    },
    transcribe: { engine: 'local', align: true, model: 'base-model' },
    review: { stills: ['cuts', 'anchors'], critic: false },
  };
}

/** Name of the complete base layer every property resolves over. */
const BASE_LAYER_NAME = 'base/reel';

/**
 * Builds a partial override layer carrying exactly the leaves set in
 * `leaves`, nested at their preset paths.
 *
 * @param name - Layer name recorded as origin for its leaves.
 * @param leaves - The generated leaf settings.
 * @returns The layer for {@link resolvePreset}.
 */
function overrideLayer(
  name: string,
  leaves: OverrideLeaves,
): { name: string; data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  const cut: Record<string, unknown> = {};
  if (leaves.gap_s !== undefined) {
    cut.gap_s = [...leaves.gap_s];
  }
  if (leaves.silence_db !== undefined) {
    cut.silence_db = leaves.silence_db;
  }
  if (Object.keys(cut).length > 0) {
    data.cut = cut;
  }
  const format: Record<string, unknown> = {};
  if (leaves.fps !== undefined) {
    format.fps = leaves.fps;
  }
  if (Object.keys(format).length > 0) {
    data.format = format;
  }
  const captions: Record<string, unknown> = {};
  if (leaves.style !== undefined) {
    captions.style = leaves.style;
  }
  if (Object.keys(captions).length > 0) {
    data.captions = captions;
  }
  const graphics: Record<string, unknown> = {};
  if (leaves.blocks !== undefined) {
    graphics.blocks = [...leaves.blocks];
  }
  if (Object.keys(graphics).length > 0) {
    data.graphics = graphics;
  }
  const bed: Record<string, unknown> = {};
  if (leaves.under_voice_lu !== undefined) {
    bed.under_voice_lu = leaves.under_voice_lu;
  }
  const master: Record<string, unknown> = {};
  if (leaves.lufs !== undefined) {
    master.lufs = leaves.lufs;
  }
  const sound: Record<string, unknown> = {};
  if (Object.keys(bed).length > 0) {
    sound.bed = bed;
  }
  if (Object.keys(master).length > 0) {
    sound.master = master;
  }
  if (Object.keys(sound).length > 0) {
    data.sound = sound;
  }
  const transcribe: Record<string, unknown> = {};
  if (leaves.model !== undefined) {
    transcribe.model = leaves.model;
  }
  if (Object.keys(transcribe).length > 0) {
    data.transcribe = transcribe;
  }
  const review: Record<string, unknown> = {};
  if (leaves.critic !== undefined) {
    review.critic = leaves.critic;
  }
  if (Object.keys(review).length > 0) {
    data.review = review;
  }
  return { name, data };
}

/**
 * The fixed leaf paths the properties watch, with the base value each starts
 * from. Kept in the test so the expected model is computed independently of
 * the merge implementation.
 */
const LEAF_SPECS: readonly {
  keyPath: string;
  baseValue: unknown;
  pick: (l: OverrideLeaves) => unknown;
}[] = [
  { keyPath: 'cut.gap_s', baseValue: [0.12, 0.18], pick: (leaves) => leaves.gap_s },
  { keyPath: 'cut.silence_db', baseValue: -40, pick: (leaves) => leaves.silence_db },
  { keyPath: 'sound.master.lufs', baseValue: -14, pick: (leaves) => leaves.lufs },
  {
    keyPath: 'sound.bed.under_voice_lu',
    baseValue: 13,
    pick: (leaves) => leaves.under_voice_lu,
  },
  { keyPath: 'captions.style', baseValue: 'band', pick: (leaves) => leaves.style },
  { keyPath: 'format.fps', baseValue: 30, pick: (leaves) => leaves.fps },
  {
    keyPath: 'graphics.blocks',
    baseValue: ['series/*'],
    pick: (leaves) => leaves.blocks,
  },
  { keyPath: 'review.critic', baseValue: false, pick: (leaves) => leaves.critic },
  { keyPath: 'transcribe.model', baseValue: 'base-model', pick: (leaves) => leaves.model },
];

/**
 * Reads the value at a dot key path inside a plain-object tree.
 *
 * @param root - Tree to read from.
 * @param keyPath - Dot separated path such as `sound.master.lufs`.
 * @returns The value found, or `undefined` when a step is absent.
 */
function valueAtKeyPath(root: unknown, keyPath: string): unknown {
  let current: unknown = root;
  for (const segment of keyPath.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Compares two JSON-shaped values by a canonical string form (object keys
 * sorted recursively), so grouping order of layers cannot fool the equality
 * check through insertion order alone.
 *
 * @param value - Value to canonicalize.
 * @returns The canonical form.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (typeof value === 'object' && value !== null) {
    const recordValue = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(recordValue).sort()) {
      sorted[key] = canonicalize(recordValue[key]);
    }
    return sorted;
  }
  return value;
}

describe('preset merge (property)', () => {
  it('origin and value of every watched leaf come from the last layer that set it', () => {
    assert(
      property(arbitraryLeaves, arbitraryLeaves, arbitraryLeaves, (first, second, third) => {
        const layers = [first, second, third];
        const resolved = resolvePreset([
          { name: BASE_LAYER_NAME, data: completeBaseData() },
          overrideLayer('layer-a', first),
          overrideLayer('layer-b', second),
          overrideLayer('layer-c', third),
        ]);
        for (const spec of LEAF_SPECS) {
          let expectedValue: unknown = spec.baseValue;
          let expectedOrigin = BASE_LAYER_NAME;
          const names = ['layer-a', 'layer-b', 'layer-c'];
          layers.forEach((leaves, index) => {
            const picked = spec.pick(leaves);
            if (picked !== undefined) {
              expectedValue = picked;
              expectedOrigin = names[index] ?? expectedOrigin;
            }
          });
          const actualValue = valueAtKeyPath(resolved.value, spec.keyPath);
          if (JSON.stringify(actualValue) !== JSON.stringify(expectedValue)) {
            return false;
          }
          if (resolved.origin[spec.keyPath] !== expectedOrigin) {
            return false;
          }
        }
        return true;
      }),
      { seed: 20261220, numRuns: 200 },
    );
  });

  it('merge is associative over the layer order: pre-merging a prefix changes nothing', () => {
    assert(
      property(arbitraryLeaves, arbitraryLeaves, arbitraryLeaves, (first, second, third) => {
        const layerA = overrideLayer('layer-a', first);
        const layerB = overrideLayer('layer-b', second);
        const layerC = overrideLayer('layer-c', third);
        const sequential = resolvePreset([
          { name: BASE_LAYER_NAME, data: completeBaseData() },
          layerA,
          layerB,
          layerC,
        ]).value;
        // Left grouping: (((base + A) + B) + C) resolved one step at a time.
        const stepA = resolvePreset([
          { name: BASE_LAYER_NAME, data: completeBaseData() },
          layerA,
        ]).value;
        const stepB = resolvePreset([{ name: 'step-a', data: stepA }, layerB]).value;
        const stepwise = resolvePreset([{ name: 'step-b', data: stepB }, layerC]).value;
        const canonical = (value: unknown): string => JSON.stringify(canonicalize(value));
        return canonical(stepwise) === canonical(sequential);
      }),
      { seed: 20261221, numRuns: 200 },
    );
  }, 20_000);

  it('merge is associative both ways over complete layers (prefix and suffix regrouping)', () => {
    // A resolved intermediate is a complete preset, so it cannot remember
    // which leaves its layers left unset; regrouping a suffix therefore
    // only holds when every layer sets every watched leaf. This property
    // generates exactly those complete layers.
    assert(
      property(
        arbitraryCompleteLeaves,
        arbitraryCompleteLeaves,
        arbitraryCompleteLeaves,
        (first, second, third) => {
          const layerA = overrideLayer('layer-a', first);
          const layerB = overrideLayer('layer-b', second);
          const layerC = overrideLayer('layer-c', third);
          const sequential = resolvePreset([
            { name: BASE_LAYER_NAME, data: completeBaseData() },
            layerA,
            layerB,
            layerC,
          ]).value;
          const prefixMerged = resolvePreset([
            { name: BASE_LAYER_NAME, data: completeBaseData() },
            layerA,
            layerB,
          ]).value;
          const regroupedPrefix = resolvePreset([
            { name: 'prefix', data: prefixMerged },
            layerC,
          ]).value;
          const suffixMerged = resolvePreset([
            { name: BASE_LAYER_NAME, data: completeBaseData() },
            layerB,
            layerC,
          ]).value;
          const regroupedSuffix = resolvePreset([
            { name: BASE_LAYER_NAME, data: completeBaseData() },
            layerA,
            { name: 'suffix', data: suffixMerged },
          ]).value;
          const canonical = (value: unknown): string => JSON.stringify(canonicalize(value));
          return (
            canonical(regroupedPrefix) === canonical(sequential) &&
            canonical(regroupedSuffix) === canonical(sequential)
          );
        },
      ),
      { seed: 20261222, numRuns: 200 },
    );
  }, 20_000);
});
