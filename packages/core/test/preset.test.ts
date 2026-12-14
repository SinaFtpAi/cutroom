import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PresetSchema, loadYamlWithSchema } from '@cutroom/schema';

import type { Finding } from '../src/index.js';
import {
  CompletePresetSchema,
  CutroomError,
  explainPreset,
  resolvePreset,
  textBanDashes,
} from '../src/index.js';

/**
 * Tests for preset resolution (task P1.06): deep merge with `null` deleting,
 * origin tracking per key path, `extends` chain order with cycle (`CR-E1201`)
 * and missing-parent (`CR-E1202`) detection, completeness of the resolved
 * preset, `explainPreset`, and the built-in base presets under
 * `presets/base/`.
 *
 * Test layers are small partial overrides over one complete in-memory base
 * layer (the same shape the shipped base presets carry), because a resolved
 * preset must be complete (ruling LA-1).
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * One complete preset data object, freshly built on every call so a test can
 * mutate its own copy without affecting another test.
 *
 * @returns A complete preset layer data object (no `creator`, like the base
 *   presets).
 */
function completePresetData(): Record<string, unknown> {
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
      highlights: { bad: '#f00', brand: '#00f' },
    },
    graphics: { blocks: ['series/*'], palette: {}, safe_zone: 'reel' },
    sound: {
      voice: { clean: 'deepfilternet' },
      bed: { under_voice_lu: 13, highpass_hz: 40 },
      master: { lufs: -14, true_peak: -1.5, limiter: 0.89 },
    },
    transcribe: { engine: 'local', align: true, model: 'base-model' },
    review: { stills: ['cuts', 'anchors', '0.5s'], critic: false },
  };
}

/**
 * Builds one named layer holding a fresh complete preset data object.
 *
 * @param name - Layer name, as in `base/reel` or `sina/reel`.
 * @returns The layer for {@link resolvePreset}.
 */
function baseLayer(name = 'base/reel'): { name: string; data: unknown } {
  return { name, data: completePresetData() };
}

/**
 * Runs a closure expected to throw a {@link CutroomError} and returns its
 * finding, failing the test when the closure returns or throws otherwise.
 *
 * @param run - The call expected to throw.
 * @param code - The finding code expected.
 * @returns The thrown finding.
 */
function expectFindingCode(run: () => unknown, code: string): Finding {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutroomError);
  if (!(caughtError instanceof CutroomError)) {
    throw new Error(`expected a CutroomError with code ${code}`);
  }
  expect(caughtError.finding.code).toBe(code);
  return caughtError.finding;
}

/**
 * Reads one repository file relative to the repository root.
 *
 * @param relativePath - Path below the repository root.
 * @returns The file text.
 */
function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

/**
 * Loads and schema-validates one preset YAML file from the repository.
 *
 * @param relativePath - Path below the repository root.
 * @returns The validated preset data.
 */
function loadRepoPreset(relativePath: string) {
  const result = loadYamlWithSchema(readRepoFile(relativePath), PresetSchema, {
    file: relativePath,
    env: {},
  });
  if (!result.ok) {
    throw new Error(`expected ${relativePath} to validate, got ${JSON.stringify(result.findings)}`);
  }
  expect(result.findings).toEqual([]);
  return result.data;
}

describe('resolvePreset deep merge', () => {
  it('merges objects, replaces arrays and scalars, and tracks the last layer per leaf', () => {
    const resolved = resolvePreset([
      baseLayer(),
      {
        name: 'sina/reel',
        data: { sound: { master: { lufs: -16 } }, cut: { gap_s: [0.2, 0.3] } },
      },
      { name: 'edit', data: { sound: { master: { true_peak: -2 } } } },
    ]);

    // Deep merge: untouched leaves keep the base values.
    expect(resolved.value.sound?.master?.lufs).toBe(-16);
    expect(resolved.value.sound?.master?.true_peak).toBe(-2);
    expect(resolved.value.sound?.master?.limiter).toBe(0.89);
    expect(resolved.value.cut?.gap_s).toEqual([0.2, 0.3]);

    // Origin of every leaf is the last layer that set it.
    expect(resolved.origin['sound.master.lufs']).toBe('sina/reel');
    expect(resolved.origin['sound.master.true_peak']).toBe('edit');
    expect(resolved.origin['sound.master.limiter']).toBe('base/reel');
    expect(resolved.origin['cut.gap_s']).toBe('sina/reel');
    expect(resolved.origin['format.width']).toBe('base/reel');
    // An intermediate path names the last layer that touched below it.
    expect(resolved.origin['sound.master']).toBe('edit');
    expect(resolved.origin.sound).toBe('edit');
  });

  it('deletes a key set to null by a later layer, with its origin', () => {
    const resolved = resolvePreset([
      baseLayer(),
      { name: 'sina/reel', data: { transcribe: { model: null } } },
    ]);
    const transcribe = resolved.value.transcribe;
    expect(transcribe?.engine).toBe('local');
    expect(transcribe !== undefined && 'model' in transcribe).toBe(false);
    expect(resolved.origin['transcribe.model']).toBeUndefined();
  });

  it('deletes a whole optional object set to null by a later layer', () => {
    const resolved = resolvePreset([
      baseLayer(),
      { name: 'edit', data: { captions: { highlights: null } } },
    ]);
    expect(resolved.value.captions?.highlights).toBeUndefined();
    expect(resolved.origin['captions.highlights']).toBeUndefined();
    expect(resolved.origin['captions.highlights.brand']).toBeUndefined();
    // Sibling leaves of the deleted object survive.
    expect(resolved.value.captions?.style).toBe('band');
    expect(resolved.origin['captions.style']).toBe('base/reel');
  });

  it('keeps null as a value where the preset schema allows null (grade lut and look)', () => {
    const base = completePresetData();
    const grade = base.grade as Record<string, unknown>;
    grade.lut = 'looks/base.lut';
    const resolved = resolvePreset([
      { name: 'base/reel', data: base },
      { name: 'sina/reel', data: { grade: { lut: null } } },
    ]);
    expect(resolved.value.grade?.lut).toBeNull();
    expect(resolved.origin['grade.lut']).toBe('sina/reel');
    expect(resolved.value.grade?.look).toBeNull();
    expect(resolved.origin['grade.look']).toBe('base/reel');
  });

  it('refuses a resolved preset made incomplete by deleting a required leaf', () => {
    const finding = expectFindingCode(
      () =>
        resolvePreset([
          baseLayer(),
          { name: 'sina/reel', data: { sound: { master: { lufs: null } } } },
        ]),
      'CR-E1103',
    );
    expect(finding.message).toContain('sound.master.lufs');
    expect(finding.data?.keyPaths).toEqual(['sound.master.lufs']);
  });

  it('leaves a value untouched when a later layer sets it to undefined', () => {
    const resolved = resolvePreset([
      baseLayer(),
      { name: 'sina/reel', data: { sound: { master: { lufs: undefined } } } },
    ]);
    expect(resolved.value.sound?.master?.lufs).toBe(-14);
    expect(resolved.origin['sound.master.lufs']).toBe('base/reel');
  });

  it('does not mutate the input layers or alias their data', () => {
    const creatorData = { sound: { master: { lufs: -16 } } };
    const layers = [baseLayer(), { name: 'sina/reel', data: creatorData }];
    const snapshot = JSON.stringify(layers);
    const resolved = resolvePreset(layers);
    expect(JSON.stringify(layers)).toBe(snapshot);
    const master = resolved.value.sound?.master;
    if (master !== undefined) {
      master.lufs = 0;
    }
    expect(creatorData.sound.master.lufs).toBe(-16);
  });
});

describe('resolvePreset extends chains', () => {
  it('applies a named parent before its child even when listed after it', () => {
    const resolved = resolvePreset([
      {
        name: 'sina/reel',
        data: { extends: 'base/reel', sound: { master: { lufs: -16 } } },
      },
      baseLayer(),
    ]);
    expect(resolved.value.sound?.master?.lufs).toBe(-16);
    expect(resolved.origin['sound.master.lufs']).toBe('sina/reel');
    expect(resolved.origin['sound.master.limiter']).toBe('base/reel');
  });

  it('resolves a three level chain listed child first', () => {
    const resolved = resolvePreset([
      {
        name: 'sina/reel',
        data: { extends: 'team/reel', cut: { silence_db: -36 } },
      },
      {
        name: 'team/reel',
        data: { extends: 'base/reel', cut: { silence_db: -38, silence_min_s: 0.2 } },
      },
      baseLayer(),
    ]);
    expect(resolved.value.cut?.silence_db).toBe(-36);
    expect(resolved.origin['cut.silence_db']).toBe('sina/reel');
    expect(resolved.value.cut?.silence_min_s).toBe(0.2);
    expect(resolved.origin['cut.silence_min_s']).toBe('team/reel');
    expect(resolved.origin['cut.gap_s']).toBe('base/reel');
  });

  it('detects a two layer extends cycle with CR-E1201', () => {
    const finding = expectFindingCode(
      () =>
        resolvePreset([
          { name: 'a/reel', data: { extends: 'b/reel' } },
          { name: 'b/reel', data: { extends: 'a/reel' } },
        ]),
      'CR-E1201',
    );
    expect(finding.message).toContain('a/reel');
    expect(finding.message).toContain('b/reel');
    expect(finding.data?.cycle).toEqual(['a/reel', 'b/reel', 'a/reel']);
  });

  it('detects a preset extending itself with CR-E1201', () => {
    const finding = expectFindingCode(
      () => resolvePreset([{ name: 'a/reel', data: { extends: 'a/reel' } }]),
      'CR-E1201',
    );
    expect(finding.data?.cycle).toEqual(['a/reel', 'a/reel']);
  });

  it('reports a missing parent with CR-E1202 and a suggestion', () => {
    const finding = expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { extends: 'base/rele' } }]),
      'CR-E1202',
    );
    expect(finding.message).toContain('base/rele');
    expect(finding.hint).toContain('base/reel');
    expect(finding.data?.suggestions).toEqual(['base/reel']);
    expect(finding.data?.missing).toBe('base/rele');
    expect(finding.location?.keyPath).toBe('extends');
  });

  it('reports a missing parent without a suggestion when nothing is near', () => {
    const finding = expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { extends: 'zzz/nope' } }]),
      'CR-E1202',
    );
    expect(finding.data?.suggestions).toEqual([]);
    expect(finding.data?.missing).toBe('zzz/nope');
  });

  it('refuses a non-string extends value with CR-E1203', () => {
    expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { extends: 42 } }]),
      'CR-E1203',
    );
    expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { extends: '' } }]),
      'CR-E1203',
    );
  });
});

describe('resolvePreset completeness (ruling LA-1)', () => {
  it('refuses an empty layer list with CR-E1103', () => {
    const finding = expectFindingCode(() => resolvePreset([]), 'CR-E1103');
    expect(finding.message).toContain("'format'");
  });

  it('refuses a resolved preset missing a whole section with CR-E1103', () => {
    const data = completePresetData();
    delete data.review;
    const finding = expectFindingCode(
      () => resolvePreset([{ name: 'base/reel', data }]),
      'CR-E1103',
    );
    expect(finding.message).toContain('review');
    expect(finding.data?.keyPaths).toContain('review');
  });

  it('refuses a resolved preset with a wrongly typed leaf with CR-E1104', () => {
    const finding = expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { cut: { gap_s: 'fast' } } }]),
      'CR-E1104',
    );
    expect(finding.data?.keyPaths).toContain('cut.gap_s');
  });

  it('refuses a resolved preset with an unknown key with CR-E1104', () => {
    const finding = expectFindingCode(
      () => resolvePreset([baseLayer(), { name: 'sina/reel', data: { bogus: 1 } }]),
      'CR-E1104',
    );
    expect(finding.data?.keyPaths).toContain('bogus');
  });

  it('refuses a non-object layer with CR-E1102', () => {
    expectFindingCode(() => resolvePreset([{ name: 'base/reel', data: [1, 2] }]), 'CR-E1102');
    expectFindingCode(() => resolvePreset([{ name: 'base/reel', data: 'nope' }]), 'CR-E1102');
  });

  it('exposes the completeness schema a resolved preset satisfies', () => {
    const resolved = resolvePreset([baseLayer()]);
    expect(CompletePresetSchema.safeParse(resolved.value).success).toBe(true);
    const incomplete = completePresetData();
    Reflect.deleteProperty(incomplete, 'review');
    expect(CompletePresetSchema.safeParse(incomplete).success).toBe(false);
  });
});

describe('explainPreset', () => {
  it('lists every effective leaf with its value and origin, sorted by key path', () => {
    const resolved = resolvePreset([
      baseLayer(),
      {
        name: 'sina/reel',
        data: { sound: { master: { lufs: -16 } }, cut: { gap_s: [0.2, 0.3] } },
      },
      { name: 'edit', data: { sound: { master: { true_peak: -2 } } } },
    ]);
    const explanation = explainPreset(resolved);
    const keyPaths = explanation.entries.map((entry) => entry.keyPath);
    expect(keyPaths).toEqual([...keyPaths].sort());
    expect(explanation.entries).toContainEqual({
      keyPath: 'sound.master.lufs',
      value: -16,
      origin: 'sina/reel',
    });
    expect(explanation.entries).toContainEqual({
      keyPath: 'sound.master.true_peak',
      value: -2,
      origin: 'edit',
    });
    expect(explanation.entries).toContainEqual({
      keyPath: 'cut.gap_s',
      value: [0.2, 0.3],
      origin: 'sina/reel',
    });
    // Every listed leaf origin agrees with the origin map.
    for (const entry of explanation.entries) {
      expect(entry.origin).toBe(resolved.origin[entry.keyPath]);
    }
    // Entries hand back copies, not the resolved values themselves.
    const gapEntry = explanation.entries.find((entry) => entry.keyPath === 'cut.gap_s');
    if (Array.isArray(gapEntry?.value)) {
      gapEntry.value.push(9);
    }
    expect(resolved.value.cut?.gap_s).toEqual([0.2, 0.3]);
  });

  it('lists only the leaves below an intermediate key path', () => {
    const resolved = resolvePreset([
      baseLayer(),
      { name: 'sina/reel', data: { sound: { master: { lufs: -16 } } } },
    ]);
    const explanation = explainPreset(resolved, 'sound.master');
    expect(explanation.keyPath).toBe('sound.master');
    expect(explanation.entries.map((entry) => entry.keyPath)).toEqual([
      'sound.master.limiter',
      'sound.master.lufs',
      'sound.master.true_peak',
    ]);
  });

  it('lists a single leaf for a leaf key path', () => {
    const resolved = resolvePreset([baseLayer()]);
    const explanation = explainPreset(resolved, 'format.fps');
    expect(explanation.entries).toEqual([
      { keyPath: 'format.fps', value: 30, origin: 'base/reel' },
    ]);
  });

  it('refuses an unknown key path with CR-E1101 and a suggestion', () => {
    const resolved = resolvePreset([baseLayer()]);
    const finding = expectFindingCode(() => explainPreset(resolved, 'sound.mastr'), 'CR-E1101');
    expect(finding.message).toContain('sound.mastr');
    expect(finding.data?.suggestions).toContain('sound.master');
  });
});

describe('built-in base presets', () => {
  for (const kind of ['reel', 'story'] as const) {
    const relativePath = `presets/base/${kind}.yaml`;
    const layerName = `base/${kind}`;

    it(`${relativePath} carries the schema comment and validates`, () => {
      const text = readRepoFile(relativePath);
      expect(text.split('\n')[0]).toBe(
        '# yaml-language-server: $schema=../../schemas/preset.schema.json',
      );
      loadRepoPreset(relativePath);
    });

    it(`${relativePath} resolves on its own with Studio's proven defaults`, () => {
      const resolved = resolvePreset([{ name: layerName, data: loadRepoPreset(relativePath) }]);
      expect(resolved.value.format).toEqual({
        width: 1080,
        height: 1920,
        fps: 30,
        export: kind,
      });
      expect(resolved.value.cut?.gap_s).toEqual([0.12, 0.18]);
      expect(resolved.value.cut?.chapter_gap_s).toEqual([0.3, 0.4]);
      expect(resolved.value.cut?.join_fade_s).toBe(0.008);
      expect(resolved.value.sound?.master?.lufs).toBe(-14);
      expect(resolved.value.sound?.master?.true_peak).toBe(-1.5);
      expect(resolved.value.graphics?.safe_zone).toBe(kind);
      expect(resolved.origin['cut.gap_s']).toBe(layerName);
    });
  }

  it('resolves the YouTube base preset with its publish section', () => {
    const resolved = resolvePreset([
      { name: 'base/youtube', data: loadRepoPreset('presets/base/youtube.yaml') },
    ]);
    expect(resolved.value.format).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
      export: 'youtube',
    });
    expect(resolved.value.graphics?.safe_zone).toBe('youtube');
    expect(resolved.value.youtube).toEqual({
      chapters_enabled: true,
      thumbnail_width: 1280,
      thumbnail_height: 720,
      thumbnail_at_s: 0,
    });
    expect(resolved.origin['youtube.thumbnail_at_s']).toBe('base/youtube');
  });

  it('merges a creator YouTube layer over the base publish section', () => {
    const resolved = resolvePreset([
      { name: 'base/youtube', data: loadRepoPreset('presets/base/youtube.yaml') },
      {
        name: 'sina/youtube',
        data: { version: 1, extends: 'base/youtube', youtube: { thumbnail_at_s: 5 } },
      },
    ]);
    expect(resolved.value.youtube).toEqual({
      chapters_enabled: true,
      thumbnail_width: 1280,
      thumbnail_height: 720,
      thumbnail_at_s: 5,
    });
    expect(resolved.origin['youtube.thumbnail_at_s']).toBe('sina/youtube');
    expect(resolved.origin['youtube.thumbnail_width']).toBe('base/youtube');
  });

  it('enables the matte for reels and disables it for stories', () => {
    const reel = resolvePreset([
      { name: 'base/reel', data: loadRepoPreset('presets/base/reel.yaml') },
    ]);
    const story = resolvePreset([
      { name: 'base/story', data: loadRepoPreset('presets/base/story.yaml') },
    ]);
    expect(reel.value.matte?.enabled).toBe(true);
    expect(story.value.matte?.enabled).toBe(false);
  });

  it('resolves the reel-min example creator preset over base/reel with origins', () => {
    const creator = loadRepoPreset('examples/reel-min/presets/sina/reel.yaml');
    const resolved = resolvePreset([
      { name: 'base/reel', data: loadRepoPreset('presets/base/reel.yaml') },
      { name: 'sina/reel', data: creator },
    ]);
    expect(resolved.value.creator?.id).toBe('sina');
    expect(resolved.origin['creator.id']).toBe('sina/reel');
    expect(resolved.origin['language.ui']).toBe('sina/reel');
    expect(resolved.value.cut?.gap_s).toEqual([0.12, 0.18]);
    expect(resolved.origin['cut.gap_s']).toBe('base/reel');
    expect(resolved.origin['format.export']).toBe('base/reel');
  });

  it('resolves the story-min example creator preset over base/story with origins', () => {
    const creator = loadRepoPreset('examples/story-min/presets/siavash/story.yaml');
    const resolved = resolvePreset([
      { name: 'base/story', data: loadRepoPreset('presets/base/story.yaml') },
      { name: 'siavash/story', data: creator },
    ]);
    expect(resolved.value.creator?.id).toBe('siavash');
    expect(resolved.origin['creator.id']).toBe('siavash/story');
    expect(resolved.value.transcribe?.engine).toBe('gemini');
    expect(resolved.origin['transcribe.model']).toBe('siavash/story');
    expect(resolved.value.format?.export).toBe('story');
    expect(resolved.origin['format.export']).toBe('base/story');
  });
});

describe('nodes preset key (task P8.01)', () => {
  it('deep-merges nodes.<kind> like every other preset key, keeping engine params', () => {
    const base = completePresetData();
    base.nodes = {
      transcribe: { engine: 'taraneh', device: 'auto' },
      matte: { engine: 'mattehq', device: 'auto', keyframe_every: 3 },
    };
    const resolved = resolvePreset([
      { name: 'base/reel', data: base },
      {
        name: 'sina/reel',
        data: {
          nodes: { transcribe: { device: 'cpu' }, align: { engine: 'wav2vec2-persian-ctc' } },
        },
      },
    ]);

    // The creator layer changes only the device; the base engine survives.
    expect(resolved.value.nodes?.transcribe).toEqual({ engine: 'taraneh', device: 'cpu' });
    expect(resolved.origin['nodes.transcribe.device']).toBe('sina/reel');
    expect(resolved.origin['nodes.transcribe.engine']).toBe('base/reel');
    // Engine-specific params ride along untouched.
    expect(resolved.value.nodes?.matte?.keyframe_every).toBe(3);
    expect(resolved.origin['nodes.matte.keyframe_every']).toBe('base/reel');
    // A node set only by the creator layer resolves whole.
    expect(resolved.value.nodes?.align?.engine).toBe('wav2vec2-persian-ctc');
    expect(resolved.origin['nodes.align.engine']).toBe('sina/reel');
  });

  it('accepts a preset layer without a nodes key, as older presets carry none', () => {
    const resolved = resolvePreset([baseLayer()]);
    expect(resolved.value.nodes).toBeUndefined();
    expect(CompletePresetSchema.safeParse(resolved.value).success).toBe(true);
  });

  it('validates the nodes key at the schema boundary and rejects a bad device', () => {
    const parsed = PresetSchema.parse({
      version: 1,
      nodes: { matte: { engine: 'mattehq', device: 'auto', keyframe_every: 3 } },
    });
    expect(parsed.nodes?.matte?.engine).toBe('mattehq');
    expect(() =>
      PresetSchema.parse({ version: 1, nodes: { matte: { engine: 'mattehq', device: 'gpu' } } }),
    ).toThrow();
  });
});

describe('render preset key (task P8.08)', () => {
  it('deep-merges render.draft and render.final like every other preset key', () => {
    const base = completePresetData();
    base.render = { draft: { height: 720, encode: 'veryfast' }, final: { encode: 'slow' } };
    const resolved = resolvePreset([
      { name: 'base/reel', data: base },
      { name: 'sina/reel', data: { render: { draft: { height: 540 } } } },
    ]);

    // The creator layer changes only the draft height; the base encode
    // presets survive the merge.
    expect(resolved.value.render?.draft).toEqual({ height: 540, encode: 'veryfast' });
    expect(resolved.value.render?.final).toEqual({ encode: 'slow' });
    expect(resolved.origin['render.draft.height']).toBe('sina/reel');
    expect(resolved.origin['render.draft.encode']).toBe('base/reel');
    expect(resolved.origin['render.final.encode']).toBe('base/reel');
  });

  it('accepts a preset layer without a render key, as older presets carry none', () => {
    const resolved = resolvePreset([baseLayer()]);
    expect(resolved.value.render).toBeUndefined();
    expect(CompletePresetSchema.safeParse(resolved.value).success).toBe(true);
  });

  it('validates the render key at the schema boundary and rejects bad values', () => {
    const parsed = PresetSchema.parse({
      version: 1,
      render: { draft: { height: 720, encode: 'veryfast' }, final: { encode: 'slow' } },
    });
    expect(parsed.render?.draft?.height).toBe(720);
    expect(parsed.render?.final?.encode).toBe('slow');
    // A non-positive draft height and an unknown x264 preset are refused.
    expect(() => PresetSchema.parse({ version: 1, render: { draft: { height: 0 } } })).toThrow();
    expect(() =>
      PresetSchema.parse({ version: 1, render: { final: { encode: 'ludicrous-speed' } } }),
    ).toThrow();
    // Unknown keys inside a profile stay refused: the section is strict.
    expect(() => PresetSchema.parse({ version: 1, render: { draft: { width: 720 } } })).toThrow();
  });
});

describe('text.ban_dashes preset key (task P14.08)', () => {
  it('defaults the dash ban on for a fa preset and off for other languages', () => {
    // The complete base layer carries language.ui fa, so the constitution
    // C8 dash ban applies without any explicit key.
    expect(textBanDashes(resolvePreset([baseLayer()]).value)).toBe(true);
    const english = completePresetData();
    (english.language as { ui: string }).ui = 'en';
    expect(textBanDashes(resolvePreset([{ name: 'base/reel', data: english }]).value)).toBe(false);
  });

  it('lets the explicit key win over the language default in both directions', () => {
    const faOff = completePresetData();
    faOff.text = { ban_dashes: false };
    expect(textBanDashes(resolvePreset([{ name: 'base/reel', data: faOff }]).value)).toBe(false);
    const enOn = completePresetData();
    (enOn.language as { ui: string }).ui = 'en';
    enOn.text = { ban_dashes: true };
    expect(textBanDashes(resolvePreset([{ name: 'base/reel', data: enOn }]).value)).toBe(true);
  });

  it('accepts a preset layer without a text key and rejects bad values', () => {
    // Older layers carry no text section; the resolved preset must still
    // pass the completeness schema beside the optional key.
    const resolved = resolvePreset([baseLayer()]);
    expect(resolved.value.text).toBeUndefined();
    expect(CompletePresetSchema.safeParse(resolved.value).success).toBe(true);
    // The key is a strict boolean: a string value is refused at the boundary.
    expect(() => PresetSchema.parse({ version: 1, text: { ban_dashes: 'no' } })).toThrow();
    expect(() => PresetSchema.parse({ version: 1, text: { other_rule: true } })).toThrow();
  });
});
