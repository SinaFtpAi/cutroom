import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { BlockManifestSchema, loadYamlWithSchema } from '@cutroom/schema';

import {
  readOldCaptions,
  readOldScenes,
  readOldSound,
  readOldTextFile,
  SERIES_SCENE_MAP,
} from '../src/index.js';

const tempDirs: string[] = [];

/**
 * Repository root, resolved from this test file (`packages/core/test/`)
 * so the series block manifests below are read from any working folder.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Creates one temporary old reel folder with its `edit` folder.
 *
 * @returns The reel folder path.
 */
function makeReel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-migrate-part2-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'edit'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Reel 15 captions: two mapped segments and one alternate-opening key. */
const CAPTIONS_YAML = [
  'L01:',
  '  - [3, "اینجوری سایتمو بیست", []]',
  '  - [4, "برابر سریع‌تر کردم", []]',
  'L02:',
  '  - [4, "سایتم روی سرور", []]',
  '  - [3, "و دو گیگ رم", [["دو گیگ رم", blue]]]',
  'L99:',
  '  - [2, "old opening", []]',
  '',
].join('\n');

/** Reel 15 sound source: bed, mix settings, master and source-time cues. */
const SFX_SRC_YAML = [
  'bed:',
  '  file: audio/music/bed.wav',
  '  under_voice_lu: 13',
  '  highpass_hz: 40',
  '  eq_300_db: -3',
  '  eq_3k_db: -2',
  '  dips:',
  '    - [780.78, 784.32, -4]',
  'master:',
  '  limiter: 0.89',
  '  lufs: -14',
  '  true_peak: -1.5',
  'cues:',
  '  - {name: slams, file: ../../series/sfx/forge/pro_impact-short.wav, rel_db: -18, at_src: [82.18, 190.50]}',
  '',
].join('\n');

/** Reel 15 generated sound: the same cue on output frames. */
const SFX_YAML = [
  'bed:',
  '  file: audio/music/bed.wav',
  'cues:',
  '  - name: slams',
  '    file: ../../series/sfx/forge/pro_impact-short.wav',
  '    rel_db: -18',
  '    at:',
  '      - 89',
  '      - 407',
  '',
].join('\n');

/** Scenes file with two mapped series scenes, one unmapped and one variant. */
const SCENES_JS = [
  'const S = window.SCENES;',
  'S.L01 = (ctx, f) => {',
  '  const hit = f >= A.l1_20;',
  '  drawSpark(ctx, 685, 400);',
  '};',
  "S.L04 = (ctx, f) => drawRpsCompare(ctx, f, segF('L04').f0, A.l4_70, A.l4_1400);",
  'S.L02 = (ctx, f) => {',
  '  const core = f >= A.l2_core;',
  '  const gb = f >= A.l2_gb;',
  '};',
  'S.X99 = (ctx, f) => {',
  '  ctx.fillRect(0, 0, 1, 1);',
  '};',
  '',
].join('\n');

/** Reel timeline frames the scene report and cues use. */
const TIMELINE_JSON = JSON.stringify({
  fps: 30,
  segments: [
    { id: 'L01', f0: 0, f1: 137 },
    { id: 'L02', f0: 137, f1: 265 },
    { id: 'L04', f0: 308, f1: 449 },
    { id: 'X99', f0: 500, f1: 560 },
  ],
});

describe('readOldCaptions (P7.06)', () => {
  it('maps stored groups, their highlights and empty highlight lists to overrides', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'captions.yaml'), CAPTIONS_YAML);

    const result = await readOldCaptions(reel, ['L01', 'L02']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.overrides).toEqual({
      L01: [
        [3, 'اینجوری سایتمو بیست'],
        [4, 'برابر سریع‌تر کردم'],
      ],
      L02: [
        [4, 'سایتم روی سرور'],
        [3, 'و دو گیگ رم', { highlight: { 'دو گیگ رم': 'blue' } }],
      ],
    });
  });

  it('drops overrides of segments outside the chosen cut and reports each key', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'captions.yaml'), CAPTIONS_YAML);

    const result = await readOldCaptions(reel, ['L01', 'L02']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.report).toEqual([
      {
        file: 'captions.yaml',
        key: 'L99',
        reason:
          'Caption override names a segment outside the chosen cut; the stored groups belong to another variant.',
      },
    ]);
  });

  it('returns the schema finding with its line for a malformed group', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'captions.yaml'), ['L01:', '  - [3]', ''].join('\n'));

    const result = await readOldCaptions(reel, ['L01']);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E1102');
    expect(result.findings[0]?.location?.line).toBe(2);
  });

  it('returns no overrides when captions.yaml is absent', async () => {
    const reel = makeReel();

    const result = await readOldCaptions(reel, ['L01']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.overrides).toBeUndefined();
    expect(result.migration.report).toEqual([]);
  });

  it('reads captions.yaml from the reel root and an empty file gives no overrides', async () => {
    const reel = makeReel();
    rmSync(join(reel, 'edit'), { recursive: true, force: true });
    writeFileSync(join(reel, 'captions.yaml'), ['L01:', '  - [1, "سلام", []]', ''].join('\n'));

    const read = await readOldCaptions(reel, ['L01']);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.migration.overrides).toEqual({ L01: [[1, 'سلام']] });

    writeFileSync(join(reel, 'captions.yaml'), '{}\n');
    const empty = await readOldCaptions(reel, ['L01']);
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.migration.overrides).toBeUndefined();
  });

  it('returns CR-E8004 when captions.yaml cannot be read and for a missing required file', async () => {
    const reel = makeReel();
    mkdirSync(join(reel, 'edit', 'captions.yaml'));

    const result = await readOldCaptions(reel, ['L01']);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E8004');

    const missing = await readOldTextFile(reel, 'absent.yaml');
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.findings[0]?.code).toBe('CR-E8004');
  });
});

describe('readOldSound (P7.06)', () => {
  it('maps frame cues from sfx.yaml, the bed and every unmapped mix setting', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'sfx-src.yaml'), SFX_SRC_YAML);
    writeFileSync(join(reel, 'edit', 'sfx.yaml'), SFX_YAML);

    const result = await readOldSound(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.sound).toEqual({
      bed: { path: 'audio/music/bed.wav' },
      sfx: [
        { at: { frame: 89 }, sound: 'pro_impact-short', gain_db: -18 },
        { at: { frame: 407 }, sound: 'pro_impact-short', gain_db: -18 },
      ],
    });
    const reportKeys = result.migration.report.map((entry) => entry.key);
    expect(reportKeys).toEqual(
      expect.arrayContaining([
        'bed.under_voice_lu',
        'bed.highpass_hz',
        'bed.eq_300_db',
        'bed.eq_3k_db',
        'bed.dips',
        'master.limiter',
        'master.lufs',
        'master.true_peak',
        'cues[0]',
        'cues',
      ]),
    );
  });

  it('falls back to source-second anchors when sfx.yaml is absent', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'sfx-src.yaml'), SFX_SRC_YAML);

    const result = await readOldSound(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.sound?.sfx).toEqual([
      { at: { seconds: 82.18 }, sound: 'pro_impact-short', gain_db: -18 },
      { at: { seconds: 190.5 }, sound: 'pro_impact-short', gain_db: -18 },
    ]);
  });

  it('maps the bed from sfx.yaml alone and skips empty dips', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'sfx.yaml'),
      [
        'bed:',
        '  file: audio/music/bed.wav',
        '  dips: []',
        'cues:',
        '  - {name: hit, file: sfx/hit.wav, rel_db: -20, at: [12]}',
        '',
      ].join('\n'),
    );

    const result = await readOldSound(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.sound).toEqual({
      bed: { path: 'audio/music/bed.wav' },
      sfx: [{ at: { frame: 12 }, sound: 'hit', gain_db: -20 }],
    });
    expect(result.migration.report.map((entry) => entry.key)).not.toContain('bed.dips');
  });

  it('returns no sound block when neither sound file exists', async () => {
    const reel = makeReel();

    const result = await readOldSound(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.sound).toBeUndefined();
    expect(result.migration.report).toEqual([]);
  });

  it('returns a schema finding for a cue frame that is not a whole frame', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'sfx.yaml'),
      ['cues:', '  - {name: hit, file: sfx/hit.wav, rel_db: -20, at: [12.5]}', ''].join('\n'),
    );

    const result = await readOldSound(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E1102');
  });

  it('reports unknown keys, generated master settings and a bed-only sound block', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'sfx.yaml'),
      [
        'tempo: 120',
        'bed:',
        '  file: audio/music/bed.wav',
        'master:',
        '  lufs: -14',
        'cues:',
        '  - {name: silent, file: sfx/hit.wav, rel_db: -20}',
        '',
      ].join('\n'),
    );

    const result = await readOldSound(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.sound).toEqual({ bed: { path: 'audio/music/bed.wav' } });
    const keys = result.migration.report.map((entry) => entry.key);
    expect(keys).toEqual(expect.arrayContaining(['tempo', 'master.lufs', 'cues[0]']));
  });

  it('reads sfx.yaml from the reel root, and returns findings for unreadable or malformed files', async () => {
    const reel = makeReel();
    rmSync(join(reel, 'edit'), { recursive: true, force: true });
    writeFileSync(join(reel, 'sfx.yaml'), ['bed:', '  file: audio/music/bed.wav', ''].join('\n'));

    const rootRead = await readOldSound(reel);
    expect(rootRead.ok).toBe(true);
    if (!rootRead.ok) return;
    expect(rootRead.migration.sound).toEqual({ bed: { path: 'audio/music/bed.wav' } });

    const brokenReel = makeReel();
    mkdirSync(join(brokenReel, 'edit', 'sfx.yaml'));
    const unreadable = await readOldSound(brokenReel);
    expect(unreadable.ok).toBe(false);
    if (unreadable.ok) return;
    expect(unreadable.findings[0]?.code).toBe('CR-E8004');

    const malformedReel = makeReel();
    writeFileSync(join(malformedReel, 'edit', 'sfx-src.yaml'), ['bed: not-a-map', ''].join('\n'));
    const malformed = await readOldSound(malformedReel);
    expect(malformed.ok).toBe(false);
    if (malformed.ok) return;
    expect(malformed.findings[0]?.code).toBe('CR-E1102');
  });
});

describe('readOldScenes (P7.06)', () => {
  /**
   * Writes the scenes fixture, timeline and three chosen-cut segments.
   *
   * @returns The reel folder.
   */
  function makeSceneReel(): string {
    const reel = makeReel();
    mkdirSync(join(reel, 'stage'), { recursive: true });
    writeFileSync(join(reel, 'stage', 'scenes.js'), SCENES_JS);
    writeFileSync(join(reel, 'edit', 'timeline.json'), TIMELINE_JSON);
    return reel;
  }

  it('maps mapped scenes to series block cues anchored at their segment', async () => {
    const reel = makeSceneReel();

    const result = await readOldScenes(reel, ['L01', 'L04', 'X99']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.cues).toEqual([
      {
        block: 'series/server',
        at: { segment: 'L01' },
        layer: 'back',
        vars: { state: 'ok', x: 215, y: 385, scale_pct: 86 },
      },
      {
        block: 'series/flow',
        at: { segment: 'L01' },
        layer: 'back',
        vars: { x: 310, y: 385, x2: 470, y2: 385, tone: 'ok' },
      },
      {
        block: 'series/spark',
        at: { segment: 'L01' },
        layer: 'back',
        vars: { value: '20×', x: 685, y: 455, tone: 'ok' },
      },
      {
        block: 'series/bar-compare',
        at: { segment: 'L04' },
        layer: 'back',
        vars: {
          old_value: 70,
          old_unit: '/s',
          new_value: 1400,
          new_unit: '/s',
          scale_max: 1400,
          x: 540,
          y: 400,
        },
      },
      {
        block: 'series/server',
        at: { segment: 'L04' },
        layer: 'back',
        vars: { state: 'ok', x: 880, y: 285 },
      },
      {
        block: 'series/flow',
        at: { segment: 'L04' },
        layer: 'back',
        vars: { x: 460, y: 285, x2: 790, y2: 285 },
      },
    ]);
  });

  it('lists an unmapped scene with its timeline frames as CR-W8201', async () => {
    const reel = makeSceneReel();

    const result = await readOldScenes(reel, ['L01', 'L04', 'X99']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.report).toContainEqual({
      file: 'stage/scenes.js',
      key: 'X99',
      code: 'CR-W8201',
      frames: [500, 560],
      reason: 'Scene has no series block mapping.',
    });
    expect(result.migration.findings).toHaveLength(1);
    expect(result.migration.findings[0]?.code).toBe('CR-W8201');
    expect(result.migration.findings[0]?.data).toEqual({ scene: 'X99', frames: [500, 560] });
  });

  it('reports a mapped scene whose P5.07 anchors are absent as unmapped', async () => {
    const reel = makeReel();
    mkdirSync(join(reel, 'stage'), { recursive: true });
    writeFileSync(
      join(reel, 'stage', 'scenes.js'),
      ['S.L01 = (ctx, f) => {', '  const hit = A.l1_8;', '};', ''].join('\n'),
    );

    const result = await readOldScenes(reel, ['L01']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.cues).toEqual([]);
    expect(result.migration.report[0]?.code).toBe('CR-W8201');
  });

  it('skips a scene outside the chosen cut without a warning', async () => {
    const reel = makeSceneReel();

    const result = await readOldScenes(reel, ['L01', 'L04']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.cues.map((cue) => cue.at)).not.toContainEqual({ segment: 'L02' });
    expect(result.migration.report).toContainEqual({
      file: 'stage/scenes.js',
      key: 'L02',
      reason: 'Scene belongs to a segment outside the chosen cut; its cues were dropped.',
    });
    expect(result.migration.findings.map((item) => item.data)).not.toContainEqual({
      scene: 'L02',
    });
  });

  it('returns no cues when the reel has no scenes file', async () => {
    const reel = makeReel();

    const result = await readOldScenes(reel, ['L01']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.cues).toEqual([]);
    expect(result.migration.report).toEqual([]);
  });

  it('reads a bare scenes.js at the reel root and accepts the edit folder as input', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'scenes.js'),
      ['window.SCENES.L01 = (ctx, f) => {', '  const hit = A.l1_20;', '};', ''].join('\n'),
    );
    writeFileSync(
      join(reel, 'edit', 'timeline.json'),
      JSON.stringify({ segments: [{ id: 'L01', f0: 0, f1: 30 }] }),
    );

    const result = await readOldScenes(join(reel, 'edit'), ['L01']);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.cues).toHaveLength(3);
    expect(result.migration.report).toEqual([]);
  });

  it('returns CR-E3701 for a malformed or wrong-shaped timeline', async () => {
    const malformed = makeReel();
    mkdirSync(join(malformed, 'stage'), { recursive: true });
    writeFileSync(join(malformed, 'stage', 'scenes.js'), 'S.L01 = (ctx, f) => {};\n');
    writeFileSync(join(malformed, 'edit', 'timeline.json'), '{ not json');
    const badJson = await readOldScenes(malformed, ['L01']);
    expect(badJson.ok).toBe(false);
    if (badJson.ok) return;
    expect(badJson.findings[0]?.code).toBe('CR-E3701');

    writeFileSync(join(malformed, 'edit', 'timeline.json'), JSON.stringify({ segments: 'none' }));
    const badShape = await readOldScenes(malformed, ['L01']);
    expect(badShape.ok).toBe(false);
    if (badShape.ok) return;
    expect(badShape.findings[0]?.code).toBe('CR-E3701');
  });

  it('returns CR-E8004 when scenes.js cannot be read', async () => {
    const reel = makeReel();
    mkdirSync(join(reel, 'stage', 'scenes.js'), { recursive: true });

    const result = await readOldScenes(reel, ['L01']);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E8004');
  });

  it('pins every mapped variable against the series block manifests', () => {
    for (const [scene, entry] of Object.entries(SERIES_SCENE_MAP)) {
      expect(entry.requires.length, scene).toBeGreaterThan(0);
      expect(entry.cues.length, scene).toBeGreaterThan(0);
      for (const cue of entry.cues) {
        const manifestPath = join(repoRoot, 'blocks', cue.block, 'block.yaml');
        const loaded = loadYamlWithSchema(readFileSync(manifestPath, 'utf8'), BlockManifestSchema, {
          file: manifestPath,
          env: {},
          envAllowedKeyPaths: [],
        });
        expect(loaded.ok, `${scene} ${cue.block} manifest`).toBe(true);
        if (!loaded.ok) continue;
        const manifest = loaded.data;
        for (const [name, value] of Object.entries(cue.vars ?? {})) {
          const variable = manifest.variables.find((item) => item.id === name);
          expect(variable, `${scene} ${cue.block}.${name}`).toBeDefined();
          if (variable === undefined) continue;
          if (variable.type === 'enum') {
            expect(variable.values, `${scene} ${cue.block}.${name}`).toContain(value);
          } else if (variable.type === 'number') {
            expect(typeof value, `${scene} ${cue.block}.${name}`).toBe('number');
          } else if (variable.type === 'boolean') {
            expect(typeof value, `${scene} ${cue.block}.${name}`).toBe('boolean');
          } else {
            expect(typeof value, `${scene} ${cue.block}.${name}`).toBe('string');
          }
        }
      }
    }
  });
});
