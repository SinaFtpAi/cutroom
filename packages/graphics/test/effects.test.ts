import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { toFrame } from '@cutroom/core';
import type { BlockManifest, Cue } from '@cutroom/schema';
import { stringifyYamlValue } from '@cutroom/schema';
import { describe, expect, it } from 'vitest';

import {
  findRegistryComponent,
  mergeComponentIntoScene,
  prefixComponentIds,
  resolveCaptionStyleComponent,
} from '../src/components.js';
import { resolveCues } from '../src/cues.js';
import type { CueResolutionContext } from '../src/cues.js';
import { resolveCueEffects, validateCueEffects } from '../src/effects.js';
import { generateLayerPage } from '../src/generate.js';
import type { LayerBlockSource } from '../src/generate.js';
import { lintManifestSemantics } from '../src/manifest.js';
import { discoverBlocks, lintBlock } from '../src/registry.js';

import { withTempDir } from './support.js';

/**
 * Registry components as caption styles and cue effects (task
 * P5.13): a component installed by `blocks add` merges into a block
 * scene with its ids prefixed so two uses never collide, and a cue
 * `effects` entry (camera moves, text effects, textures) resolves
 * against the component manifest with its variables validated.
 */

/** SHA-256 of the fake b-roll bytes used by the generator test. */
const BROLL_BYTES = 'fake-broll-bytes';
/** Media-store hash of {@link BROLL_BYTES}. */
const BROLL_HASH = createHash('sha256').update(BROLL_BYTES, 'utf8').digest('hex');

/** Manifest of the camera-shake registry component. */
const SHAKE_MANIFEST: BlockManifest = {
  version: 1,
  name: 'registry/camera-shake',
  description: 'Shakes the scene.',
  layer: ['full'],
  duration: { min_s: 0.2, default: 1 },
  variables: [{ id: 'strength', type: 'number', default: 4 }],
  composition: 'compositions/components/camera-shake.html',
};

/** Component composition: a scene fragment with ids and a timeline. */
const SHAKE_COMPOSITION = [
  '<!doctype html>',
  '<html><head><style>#shake-layer { color: red; }</style></head><body>',
  '<div id="shake-root" data-composition-id="camera-shake">',
  '<div id="shake-layer"></div>',
  '</div>',
  '<script>',
  "const layer = document.getElementById('shake-layer');",
  'layer.style.transform = "translateX(2px)";',
  '</script>',
  '</body></html>',
  '',
].join('\n');

/** Manifest of the b-roll block used by the generator test. */
const BROLL_MANIFEST: BlockManifest = {
  version: 1,
  name: 'series/broll-card',
  description: 'Shows a b-roll clip with a whoosh.',
  layer: ['full'],
  duration: { min_s: 0.6, default: 2 },
  variables: [{ id: 'brollClip', type: 'media' }],
  sounds: [{ id: 'whoosh', gain_db: -12 }],
  composition: 'index.html',
};

/** B-roll composition reading its media variable natively. */
const BROLL_COMPOSITION = [
  '<!doctype html>',
  `<html lang="en" data-composition-variables='[{"id":"brollClip","type":"media","label":"B-roll"}]'>`,
  '<head><meta charset="utf-8"></head>',
  '<body>',
  '<div id="root" data-composition-id="broll-card" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
  '<video id="broll" data-var-src="brollClip"></video>',
  '<audio id="whoosh" src="whoosh.wav"></audio>',
  '</div>',
  '<script>',
  'window.__timelines = window.__timelines || {};',
  'window.__timelines["broll-card"] = { duration: () => 2 };',
  '</script>',
  '</body>',
  '</html>',
  '',
].join('\n');

/**
 * Writes one block folder (manifest plus composition) below a root.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param manifest - Manifest to write as `block.yaml`.
 * @param compositionRelativePath - Composition path inside the folder.
 * @param compositionText - Composition source text.
 * @returns The block source the generator consumes.
 */
function writeBlock(
  blocksRoot: string,
  manifest: BlockManifest,
  compositionRelativePath: string,
  compositionText: string,
): LayerBlockSource {
  const directory = join(blocksRoot, ...manifest.name.split('/'));
  mkdirSync(join(directory, ...compositionRelativePath.split('/').slice(0, -1)), {
    recursive: true,
  });
  writeFileSync(join(directory, 'block.yaml'), stringifyYamlValue(manifest), 'utf8');
  writeFileSync(join(directory, ...compositionRelativePath.split('/')), compositionText, 'utf8');
  return { manifest, directory };
}

/** Timeline context for cue resolution at 30 fps. */
function testContext(): CueResolutionContext {
  return {
    segments: [{ id: 'L04', startFrame: toFrame(180), endFrame: toFrame(300) }],
    words: [],
    markers: [],
    rate: { num: 30, den: 1 },
  };
}

describe('registry components (P5.13)', () => {
  it('prefixes component ids and every reference to them', () => {
    const fragment =
      '<div id="shake-layer"><label for="shake-layer">x</label><style>#shake-layer { color: red; }</style>' +
      "<script>document.getElementById('shake-layer');</script></div>";
    const prefixed = prefixComponentIds(fragment, 'cue-0-effect-0-camera-shake-');
    expect(prefixed.ids).toEqual(['shake-layer']);
    expect(prefixed.markup).toContain('id="cue-0-effect-0-camera-shake-shake-layer"');
    expect(prefixed.markup).toContain('for="cue-0-effect-0-camera-shake-shake-layer"');
    expect(prefixed.markup).toContain('#cue-0-effect-0-camera-shake-shake-layer');
    expect(prefixed.markup).toContain("getElementById('cue-0-effect-0-camera-shake-shake-layer')");
    expect(prefixed.markup).not.toContain('id="shake-layer"');
  });

  it('merges a component scene into the host scene without collisions', () => {
    const host =
      '<div id="root" data-composition-id="host"><div id="shake-layer">host</div></div>';
    const merged = mergeComponentIntoScene(host, SHAKE_COMPOSITION, 'fx-');
    expect(merged).toContain('id="fx-shake-layer"');
    // The host's own id stays untouched beside the prefixed component id.
    expect(merged).toContain('<div id="shake-layer">host</div>');
    expect(merged.indexOf('id="fx-shake-root"')).toBeGreaterThan(merged.indexOf('data-composition-id="host"'));
  });

  it('finds an installed registry component by short or full name', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'blocks');
      writeBlock(blocksRoot, SHAKE_MANIFEST, SHAKE_MANIFEST.composition, SHAKE_COMPOSITION);
      const { blocks } = discoverBlocks({ workspaceBlocksDir: blocksRoot }, {});
      expect(findRegistryComponent(blocks, 'camera-shake')?.name).toBe('registry/camera-shake');
      expect(findRegistryComponent(blocks, 'registry/camera-shake')?.name).toBe(
        'registry/camera-shake',
      );
      expect(findRegistryComponent(blocks, 'no-such-component')).toBeUndefined();
    });
  });

  it('resolves a registry component as a caption style', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'blocks');
      writeBlock(blocksRoot, SHAKE_MANIFEST, SHAKE_MANIFEST.composition, SHAKE_COMPOSITION);
      const { blocks } = discoverBlocks({ workspaceBlocksDir: blocksRoot }, {});
      const style = resolveCaptionStyleComponent(blocks, 'camera-shake');
      expect(style?.blockName).toBe('registry/camera-shake');
      expect(style?.compositionSrc).toBe(
        'blocks/registry/camera-shake/compositions/components/camera-shake.html',
      );
      expect(style?.compositionId).toBe('camera-shake');
    });
  });
});

describe('cue effects (P5.13)', () => {
  /** Manifests keyed by name for effect resolution. */
  const manifests = new Map<string, BlockManifest>([
    [SHAKE_MANIFEST.name, SHAKE_MANIFEST],
    [BROLL_MANIFEST.name, BROLL_MANIFEST],
  ]);
  /** Cue on frame 210 carrying one camera-shake effect. */
  const SHAKE_CUE: Cue = {
    block: 'series/broll-card',
    at: { frame: 210 },
    layer: 'full',
    vars: { brollClip: BROLL_HASH },
    effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
  };

  it('validates effect variables against the component manifest', () => {
    expect(validateCueEffects(SHAKE_CUE, manifests, 0)).toEqual([]);
    const wrongType: Cue = {
      ...SHAKE_CUE,
      effects: [{ component: 'camera-shake', vars: { strength: 'hard' } }],
    };
    const findings = validateCueEffects(wrongType, manifests, 0);
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E6101']);
    expect(findings[0]?.location?.keyPath).toBe('cues[0].effects[0].vars.strength');
  });

  it('reports an unknown effect component with a suggestion', () => {
    const cue: Cue = { ...SHAKE_CUE, effects: [{ component: 'camera-shak' }] };
    const findings = validateCueEffects(cue, manifests, 0);
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E6110']);
    expect(findings[0]?.hint).toContain('camera-shake');
  });

  it('refuses a block that is not a registry component as an effect', () => {
    const cue: Cue = { ...SHAKE_CUE, effects: [{ component: 'brollClip' }] };
    const cueWithBlockEffect: Cue = { ...SHAKE_CUE, effects: [{ component: 'series/broll-card' }] };
    expect(validateCueEffects(cueWithBlockEffect, manifests, 0)[0]?.code).toBe('CR-E1104');
    expect(validateCueEffects(cue, manifests, 0)[0]?.code).toBe('CR-E6110');
  });

  it('resolves effects with prefixed ids, merged defaults, and cue timing', () => {
    const resolved = resolveCueEffects({
      cue: SHAKE_CUE,
      cueIndex: 0,
      startFrame: 210,
      endFrame: 270,
      manifests,
      componentTexts: new Map([[SHAKE_MANIFEST.name, SHAKE_COMPOSITION]]),
    });
    expect(resolved.findings).toEqual([]);
    expect(resolved.effects).toHaveLength(1);
    const effect = resolved.effects[0];
    expect(effect?.elementId).toBe('cue-0-effect-0-camera-shake');
    expect(effect?.vars).toEqual({ strength: 9 });
    expect(effect?.startFrame).toBe(210);
    expect(effect?.endFrame).toBe(270);
    expect(effect?.sceneMarkup).toContain('id="cue-0-effect-0-camera-shake-shake-layer"');
    expect(effect?.sceneMarkup).not.toContain('id="shake-layer"');
  });

  it('keeps two uses of one component collision-free', () => {
    const cue: Cue = {
      ...SHAKE_CUE,
      effects: [{ component: 'camera-shake' }, { component: 'camera-shake' }],
    };
    const resolved = resolveCueEffects({
      cue,
      cueIndex: 1,
      startFrame: 210,
      endFrame: 270,
      manifests,
      componentTexts: new Map([[SHAKE_MANIFEST.name, SHAKE_COMPOSITION]]),
    });
    expect(resolved.effects.map((effect) => effect.elementId)).toEqual([
      'cue-1-effect-0-camera-shake',
      'cue-1-effect-1-camera-shake',
    ]);
    expect(resolved.effects[0]?.vars).toEqual({ strength: 4 });
  });

  it('resolves cue effects through resolveCues with defaults merged', () => {
    const result = resolveCues(
      [{ ...SHAKE_CUE, effects: [{ component: 'camera-shake' }] }],
      manifests,
      testContext(),
    );
    expect(result.findings).toEqual([]);
    expect(result.resolved[0]?.effects).toEqual([{ component: 'camera-shake', vars: { strength: 4 } }]);
  });

  it('excludes a cue whose effect component is unknown', () => {
    const result = resolveCues(
      [{ ...SHAKE_CUE, effects: [{ component: 'no-such-effect' }] }],
      manifests,
      testContext(),
    );
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((finding) => finding.code)).toContain('CR-E6110');
  });

  it('rejects a media variable that is not a store hash at cue validation', () => {
    const result = resolveCues(
      [{ ...SHAKE_CUE, vars: { brollClip: 'footage/clip.mp4' }, effects: [] }],
      manifests,
      testContext(),
    );
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((finding) => finding.code)).toContain('CR-E6101');
  });
});

describe('manifest and block sound lint (P5.13)', () => {
  it('reports duplicate manifest sound ids in manifest semantics', () => {
    const findings = lintManifestSemantics(
      { ...BROLL_MANIFEST, sounds: [{ id: 'whoosh' }, { id: 'whoosh' }] },
      'block.yaml',
      'series/broll-card',
    );
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('Duplicate sound')]),
    );
  });

  it('reports a composition audio element the manifest does not list', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'blocks');
      writeBlock(blocksRoot, { ...BROLL_MANIFEST, sounds: [] }, 'index.html', BROLL_COMPOSITION);
      const { blocks } = discoverBlocks({ workspaceBlocksDir: blocksRoot }, {});
      const [block] = blocks;
      if (block === undefined) {
        throw new Error('expected the b-roll block to be discovered');
      }
      const findings = await lintBlock(block);
      expect(findings.map((finding) => finding.message)).toEqual(
        expect.arrayContaining([expect.stringContaining('whoosh')]),
      );
    });
  });
});

describe('generator media, effects, and sounds (P5.13)', () => {
  it('mounts resolved media, prefixed effects, and placements', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'blocks');
      const brollSource = writeBlock(
        blocksRoot,
        BROLL_MANIFEST,
        'index.html',
        BROLL_COMPOSITION,
      );
      const shakeSource = writeBlock(
        blocksRoot,
        SHAKE_MANIFEST,
        SHAKE_MANIFEST.composition,
        SHAKE_COMPOSITION,
      );
      const mediaRoot = join(directory, 'store');
      mkdirSync(join(mediaRoot, 'broll'), { recursive: true });
      writeFileSync(join(mediaRoot, 'broll/clip.mp4'), BROLL_BYTES, 'utf8');

      const generated = generateLayerPage({
        layer: 'full',
        width: 1080,
        height: 1920,
        rate: { num: 30, den: 1 },
        totalFrames: 300,
        cues: [
          {
            block: 'series/broll-card',
            layer: 'full',
            startFrame: toFrame(210),
            endFrame: toFrame(270),
            vars: { brollClip: BROLL_HASH },
            cueIndex: 0,
            effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
          },
        ],
        blocks: new Map([
          [BROLL_MANIFEST.name, brollSource],
          [SHAKE_MANIFEST.name, shakeSource],
        ]),
        mediaStore: { [BROLL_HASH]: { path: 'broll/clip.mp4' } },
        mediaRoot,
        runtimeText: '// runtime\n',
        stageDir: join(directory, 'stage'),
      });

      const page = readFileSync(generated.pageFile, 'utf8');
      // The media hash became a root-relative asset path on the mount.
      expect(page).toContain(`media/${BROLL_HASH}/clip.mp4`);
      expect(page).not.toContain(`"brollClip":"${BROLL_HASH}"`);
      // The effect mounts beside the block with a prefixed element id.
      expect(page).toContain('id="cue-0-effect-0-camera-shake"');
      expect(page).toContain('compositions/components/camera-shake.html');
      // The staged project carries the media file and the component folder.
      expect(
        readFileSync(join(directory, 'stage', 'media', BROLL_HASH, 'clip.mp4'), 'utf8'),
      ).toBe(BROLL_BYTES);
      expect(
        existsSync(
          join(
            directory,
            'stage',
            'blocks/registry/camera-shake/compositions/components/camera-shake.html',
          ),
        ),
      ).toBe(true);
      // The whoosh placement rides along for the mix at the cue frame.
      expect(generated.sounds).toHaveLength(1);
      expect(generated.sounds[0]?.startFrame).toBe(210);
      expect(generated.sounds[0]?.gainDb).toBe(-12);
      expect(generated.sounds[0]?.src).toBe('blocks/series/broll-card/whoosh.wav');
      expect(generated.effects.map((effect) => effect.elementId)).toEqual([
        'cue-0-effect-0-camera-shake',
      ]);
      expect(readFileSync(generated.dataFile, 'utf8')).toContain('whoosh');
    });
  });
});
