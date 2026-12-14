import { describe, expect, expectTypeOf, it } from 'vitest';
import { ZodError } from 'zod';

import type { BlockManifest, Cue, Edit, Layer, Preset, Segment, Workspace } from '../src/index.js';
import {
  BlockManifestSchema,
  CueAtSchema,
  CueSchema,
  EditSchema,
  PresetSchema,
  WorkspaceSchema,
} from '../src/index.js';

// The objects below are the `plan/architecture.md` section 3 examples as YAML
// parses them, with only the `{...}` placeholders replaced by concrete values
// (a layout, a caption position, a palette, and highlight colours, which the
// schemas treat as open records or colour strings).

/**
 * Section 3.1 workspace example, verbatim.
 */
const workspaceExample = {
  version: 1,
  name: 'studio',
  fixtures: '${CUTROOM_FIXTURES}',
  creators: ['sina', 'sepehr', 'siavash'],
  paths: { presets: 'presets', blocks: 'blocks' },
};

/**
 * Section 3.2 preset example, with `{...}` placeholders concretised.
 */
const presetExample = {
  version: 1,
  extends: 'base/reel',
  creator: { id: 'sina', display_name: 'سینا', handle: 'sina_codes' },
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
    setup_atempo: 1.0,
  },
  camera: {
    layouts: { F: { zoom: 1.0 }, S: { zoom: 1.08 } },
    drift: { rate: 0.005, cap: 0.03 },
    anchor: 'head',
  },
  grade: { input: 'auto', lut: null, look: null, skin_check: true },
  matte: { enabled: true, engine: 'mattehq', device: 'auto', erode_px: 2, feather_px: 1.5 },
  captions: {
    engine: 'hyperframes',
    style: 'band',
    font: 'Vazirmatn',
    weight: 800,
    words: [3, 5],
    position: { y: 0.82 },
    highlights: { bad: '#ff0000', safe: '#00ff00', blue: '#0000ff', brand: '#ffaa00' },
  },
  graphics: { blocks: ['series/*'], palette: { ink: '#111111' }, safe_zone: 'reel' },
  sound: {
    voice: { clean: 'deepfilternet' },
    bed: { under_voice_lu: 13, highpass_hz: 40 },
    master: { lufs: -14, true_peak: -1.5, limiter: 0.89 },
  },
  transcribe: { engine: 'local', align: true },
  review: { stills: ['cuts', 'anchors', '0.5s'], critic: false },
};

/**
 * Section 3.3 edit example, verbatim.
 */
const editExample = {
  version: 1,
  kind: 'reel',
  preset: 'sina/reel',
  title: 'How I made my site 20 times faster',
  sources: [{ id: 'A', path: 'footage/R15.MOV' }],
  script: 'script.yaml',
  takes: { from: 'auto' },
  choices: 'edit/choices.json',
  segments: [
    {
      id: 'L01',
      source: 'A',
      in: 79.2,
      out: 83.64,
      setup: false,
      skip_before_s: 0,
      skip_after_s: 0,
      expect: { in: 79.2, out: 83.64 },
      shots: [
        { at: 79.2, layout: 'S', zoom: 1.0 },
        { at: 82.18, zoom: 1.08 },
      ],
    },
  ],
  markers: [],
  captions: {
    overrides: { L04: [[4, 'نسخه‌ی قدیمی ۷۰ تا صفحه', { highlight: { '۷۰ تا': 'bad' } }]] },
  },
  cues: [
    {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'back',
      vars: { from: 70, to: 1400 },
    },
    { block: 'series/paper-sheet', at: { segment: 'L07' }, layer: 'full' },
  ],
  sound: {
    bed: { path: 'audio/music/bed.wav', section: [32.0, 64.0] },
    sfx: [{ at: { word: 'تست', segment: 'L03' }, sound: 'click-soft', gain_db: -18 }],
  },
  export: ['reel', { preset: 'feed45' }],
  overrides: {},
};

/**
 * Section 3.4 block manifest example, verbatim.
 */
const blockExample = {
  version: 1,
  name: 'series/counter',
  description: 'Counts from one number to another on a spoken word.',
  layer: ['back', 'front'],
  duration: { min_s: 0.6, default: 'until_segment_end' },
  variables: [
    { id: 'from', type: 'number', default: 0, description: 'Start value' },
    { id: 'to', type: 'number', description: 'End value' },
    { id: 'tone', type: 'enum', values: ['bad', 'safe', 'blue', 'brand'], default: 'blue' },
  ],
  safe_zone: true,
  composition: 'index.html',
};

describe('@cutroom/schema section 3 examples', () => {
  it('accepts the section 3.1 workspace example verbatim', () => {
    const parsed: Workspace = WorkspaceSchema.parse(workspaceExample);
    expect(parsed.name).toBe('studio');
    expect(parsed.creators).toEqual(['sina', 'sepehr', 'siavash']);
    expect(parsed.paths.presets).toBe('presets');
  });

  it('accepts the section 3.2 preset example verbatim', () => {
    const parsed: Preset = PresetSchema.parse(presetExample);
    expect(parsed.format?.width).toBe(1080);
    expect(parsed.cut?.gap_s).toEqual([0.12, 0.18]);
    expect(parsed.sound?.master?.lufs).toBe(-14);
    expect(parsed.transcribe?.engine).toBe('local');
  });

  it('accepts the optional numeric grade look keys on a preset', () => {
    const parsed = PresetSchema.parse({
      ...presetExample,
      grade: {
        input: 'auto',
        lut: null,
        look: null,
        skin_check: true,
        saturation: 0.85,
        s_curve_gain: 1.11,
        warm_skin: 0.4,
        exposure_stops: 2.5,
        denoise: 'on',
        skin_luma_min: 0.3,
        skin_luma_max: 0.7,
        skin_region: { x: 0.4, y: 0.38, width: 0.18, height: 0.12 },
      },
    });
    expect(parsed.grade?.saturation).toBe(0.85);
    expect(parsed.grade?.s_curve_gain).toBe(1.11);
    expect(parsed.grade?.warm_skin).toBe(0.4);
    expect(parsed.grade?.exposure_stops).toBe(2.5);
    expect(parsed.grade?.denoise).toBe('on');
    expect(parsed.grade?.skin_luma_min).toBe(0.3);
    expect(parsed.grade?.skin_luma_max).toBe(0.7);
    expect(parsed.grade?.skin_region).toEqual({ x: 0.4, y: 0.38, width: 0.18, height: 0.12 });
  });

  it('rejects an inverted preset skin range and a skin region outside the frame', () => {
    const grade = { input: 'auto', lut: null, look: null, skin_check: true };
    expect(() =>
      PresetSchema.parse({
        ...presetExample,
        grade: { ...grade, skin_luma_min: 0.8, skin_luma_max: 0.2 },
      }),
    ).toThrow(ZodError);
    expect(() =>
      PresetSchema.parse({
        ...presetExample,
        grade: { ...grade, skin_region: { x: 0.8, y: 0, width: 0.5, height: 0.5 } },
      }),
    ).toThrow(ZodError);
    expect(() =>
      PresetSchema.parse({ ...presetExample, grade: { ...grade, saturation: 4 } }),
    ).toThrow(ZodError);
  });

  it('accepts the siavash transcribe variant noted in section 3.2', () => {
    const parsed = PresetSchema.parse({
      ...presetExample,
      transcribe: { engine: 'gemini', model: 'google/gemini-3.8-flash' },
    });
    expect(parsed.transcribe?.model).toBe('google/gemini-3.8-flash');
  });

  it('accepts the section 3.3 edit example verbatim', () => {
    const parsed: Edit = EditSchema.parse(editExample);
    expect(parsed.kind).toBe('reel');
    expect(parsed.sources).toEqual([{ id: 'A', path: 'footage/R15.MOV' }]);
    expect(parsed.cues?.[0]?.at).toEqual({ word: '۱۴۰۰', segment: 'L04' });
    expect(parsed.export).toEqual(['reel', { preset: 'feed45' }]);
  });

  it('accepts a segments path in place of the inline list (section 3.3 note)', () => {
    const parsed = EditSchema.parse({ ...editExample, segments: 'edit/segments.yaml' });
    expect(parsed.segments).toBe('edit/segments.yaml');
  });

  it('accepts the section 3.4 block manifest example verbatim', () => {
    const parsed: BlockManifest = BlockManifestSchema.parse(blockExample);
    expect(parsed.name).toBe('series/counter');
    expect(parsed.layer).toEqual(['back', 'front']);
    expect(parsed.variables[1]?.id).toBe('to');
  });

  it('rejects a workspace with an unknown top-level key', () => {
    expect(() => WorkspaceSchema.parse({ ...workspaceExample, bogus_key: 1 })).toThrow(ZodError);
  });

  it('rejects a cue anchor with no anchor at all', () => {
    expect(() => CueAtSchema.parse({})).toThrow(ZodError);
    expect(() => CueSchema.parse({ block: 'series/counter', at: {}, layer: 'back' })).toThrow(
      ZodError,
    );
  });

  it('rejects a word anchor that does not name its segment', () => {
    expect(() => CueAtSchema.parse({ word: '۱۴۰۰' })).toThrow(ZodError);
  });

  it('rejects an occurrence that is not alongside a word anchor', () => {
    expect(() => CueAtSchema.parse({ occurrence: 0 })).toThrow(ZodError);
    expect(() => CueAtSchema.parse({ segment: 'L01', occurrence: 0 })).toThrow(ZodError);
    expect(() => CueAtSchema.parse({ frame: 10, occurrence: 0 })).toThrow(ZodError);
  });

  it('rejects segmentEnd that is not alongside a segment anchor', () => {
    expect(() => CueAtSchema.parse({ segmentEnd: true })).toThrow(ZodError);
    expect(() => CueAtSchema.parse({ word: '۱۴۰۰', segment: 'L01', segmentEnd: true })).toThrow(
      ZodError,
    );
    expect(() => CueAtSchema.parse({ frame: 10, segmentEnd: true })).toThrow(ZodError);
  });

  it('rejects mixed anchor groups', () => {
    expect(() => CueAtSchema.parse({ segment: 'L01', frame: 10 })).toThrow(ZodError);
    expect(() => CueAtSchema.parse({ word: '۱۴۰۰', segment: 'L01', marker: 'intro' })).toThrow(
      ZodError,
    );
    expect(() => CueAtSchema.parse({ frame: 10, seconds: 12.5 })).toThrow(ZodError);
    expect(() => CueAtSchema.parse({ seconds: 12.5, marker: 'intro' })).toThrow(ZodError);
  });

  it('accepts each single anchor group, with its own modifier', () => {
    expect(CueAtSchema.parse({ frame: 90 })).toEqual({ frame: 90 });
    expect(CueAtSchema.parse({ seconds: 12.5 })).toEqual({ seconds: 12.5 });
    expect(CueAtSchema.parse({ marker: 'intro' })).toEqual({ marker: 'intro' });
    expect(CueAtSchema.parse({ word: '۱۴۰۰', segment: 'L04', occurrence: 1 })).toEqual({
      word: '۱۴۰۰',
      segment: 'L04',
      occurrence: 1,
    });
    expect(CueAtSchema.parse({ segment: 'L07', segmentEnd: true })).toEqual({
      segment: 'L07',
      segmentEnd: true,
    });
  });

  it('rejects a block variable with an unknown type', () => {
    expect(() =>
      BlockManifestSchema.parse({
        ...blockExample,
        variables: [{ id: 'x', type: 'hologram' }],
      }),
    ).toThrow(ZodError);
  });

  it('rejects a negative segment time', () => {
    const segment = {
      id: 'L01',
      source: 'A',
      in: -1,
      out: 83.64,
    };
    expect(() => EditSchema.parse({ ...editExample, segments: [segment] })).toThrow(ZodError);
  });
});

describe('@cutroom/schema inferred types', () => {
  it('infers the workspace, preset, edit and block shapes from the schemas', () => {
    expectTypeOf<Workspace['version']>().toEqualTypeOf<1>();
    expectTypeOf<Workspace['creators']>().toEqualTypeOf<string[]>();
    expectTypeOf<Preset['version']>().toEqualTypeOf<1>();
    expectTypeOf<Edit['kind']>().toEqualTypeOf<'reel' | 'story' | 'youtube'>();
    expectTypeOf<Segment['shots']>().toEqualTypeOf<
      { at: number; layout?: 'F' | 'S'; zoom?: number }[] | undefined
    >();
    expectTypeOf<Cue['layer']>().toEqualTypeOf<Layer>();
    expectTypeOf<BlockManifest['safe_zone']>().toEqualTypeOf<boolean | string | undefined>();
    expectTypeOf<Layer>().toEqualTypeOf<'back' | 'front' | 'wall' | 'full'>();
  });
});
