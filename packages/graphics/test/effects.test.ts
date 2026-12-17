import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, toFrame } from '@cutwright/core';
import type { BlockManifest, Cue } from '@cutwright/schema';
import { stringifyYamlValue } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  componentCompositionText,
  findRegistryComponent,
  isRegistryComponentBlock,
  resolveCaptionStyleComponent,
} from '../src/components.js';
import { resolveCues } from '../src/cues.js';
import type { CueResolutionContext } from '../src/cues.js';
import { resolveCueEffects, validateCueEffects } from '../src/effects.js';
import { generateLayerPage } from '../src/generate.js';
import type { LayerBlockSource } from '../src/generate.js';
import { lintManifestSemantics } from '../src/manifest.js';
import { discoverBlocks, lintBlock } from '../src/registry.js';
import type { LoadedBlock } from '../src/registry.js';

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

/**
 * Builds one discovered-block record for component lookup tests.
 *
 * @param manifest - Manifest the block carries, or undefined for a broken block.
 * @param directory - Block folder the record points at.
 * @returns The loaded-block record.
 */
function makeLoadedBlock(manifest: BlockManifest | undefined, directory: string): LoadedBlock {
  return {
    name: manifest?.name ?? 'registry/camera-shake',
    expectedName: manifest?.name ?? 'registry/camera-shake',
    source: 'registry',
    directory,
    manifestFile: join(directory, 'block.yaml'),
    ...(manifest === undefined ? {} : { manifest }),
    findings: [],
  };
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
  it('finds an installed registry component by short or full name', async () => {
    await withTempDir((directory) => {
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
    await withTempDir((directory) => {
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

  it('tells registry component blocks from plain blocks and broken blocks', () => {
    expect(isRegistryComponentBlock(makeLoadedBlock(SHAKE_MANIFEST, '/blocks'))).toBe(true);
    expect(isRegistryComponentBlock(makeLoadedBlock(BROLL_MANIFEST, '/blocks'))).toBe(false);
    expect(isRegistryComponentBlock(makeLoadedBlock(undefined, '/blocks'))).toBe(false);
  });

  it('reads a component composition and refuses missing, escaping, and unreadable ones', async () => {
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      writeBlock(blocksRoot, SHAKE_MANIFEST, SHAKE_MANIFEST.composition, SHAKE_COMPOSITION);
      const shakeDirectory = join(blocksRoot, 'registry/camera-shake');
      const loaded = makeLoadedBlock(SHAKE_MANIFEST, shakeDirectory);
      expect(componentCompositionText(loaded)).toBe(SHAKE_COMPOSITION);
      expect(() => {
        componentCompositionText(makeLoadedBlock(undefined, shakeDirectory));
      }).toThrow(/has no manifest/);
      const escaping: BlockManifest = {
        ...SHAKE_MANIFEST,
        composition: 'components/../../outside.html',
      };
      expect(() => {
        componentCompositionText(makeLoadedBlock(escaping, shakeDirectory));
      }).toThrow(/does not stay inside/);
      const missingDirectory = join(directory, 'empty');
      mkdirSync(missingDirectory, { recursive: true });
      expect(() => {
        componentCompositionText(makeLoadedBlock(SHAKE_MANIFEST, missingDirectory));
      }).toThrow(/was not found/);
      // A folder where the composition file should be cannot be read as text.
      const unreadableDirectory = join(directory, 'unreadable');
      mkdirSync(join(unreadableDirectory, 'compositions/components/camera-shake.html'), {
        recursive: true,
      });
      expect(() => {
        componentCompositionText(makeLoadedBlock(SHAKE_MANIFEST, unreadableDirectory));
      }).toThrow(/could not be read/);
    });
  });

  it('refuses a composition symlink that escapes its block folder (fix round finding 8)', async () => {
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const shakeDirectory = join(blocksRoot, 'registry/camera-shake');
      const componentDir = join(shakeDirectory, 'compositions/components');
      mkdirSync(componentDir, { recursive: true });
      const outsideFile = join(directory, 'outside.html');
      writeFileSync(outsideFile, '<div>outside</div>\n', 'utf8');
      symlinkSync(outsideFile, join(componentDir, 'camera-shake.html'));
      writeFileSync(join(shakeDirectory, 'block.yaml'), 'name: registry/camera-shake\n', 'utf8');
      expect(() => {
        componentCompositionText(makeLoadedBlock(SHAKE_MANIFEST, shakeDirectory));
      }).toThrow(/does not stay inside/);
    });
  });

  it('leaves a caption style unresolved when no component matches or its file is gone', () => {
    expect(resolveCaptionStyleComponent([], 'camera-shake')).toBeUndefined();
    const goneBlock = makeLoadedBlock(SHAKE_MANIFEST, join('no-such-folder', 'camera-shake'));
    expect(resolveCaptionStyleComponent([goneBlock], 'camera-shake')).toBeUndefined();
    const invalidNameBlock: LoadedBlock = {
      ...makeLoadedBlock(SHAKE_MANIFEST, '/blocks'),
      name: 'Registry/Camera_Shake',
    };
    expect(
      resolveCaptionStyleComponent([invalidNameBlock], 'Registry/Camera_Shake'),
    ).toBeUndefined();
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
    expect(effect?.compositionSrc).toBe(
      'blocks/registry/camera-shake/compositions/components/camera-shake.html',
    );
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

  it('reports an effect whose component text was not supplied', () => {
    const resolved = resolveCueEffects({
      cue: SHAKE_CUE,
      cueIndex: 0,
      startFrame: 210,
      endFrame: 270,
      manifests,
      componentTexts: new Map(),
    });
    expect(resolved.effects).toEqual([]);
    expect(resolved.findings.map((finding) => finding.code)).toEqual(['CR-E8002']);
  });

  it('falls back to the file stem when a component declares no composition id', () => {
    const resolved = resolveCueEffects({
      cue: SHAKE_CUE,
      cueIndex: 0,
      startFrame: 210,
      endFrame: 270,
      manifests,
      componentTexts: new Map([[SHAKE_MANIFEST.name, '<div id="plain-layer"></div>']]),
    });
    expect(resolved.findings).toEqual([]);
    expect(resolved.effects[0]?.compositionId).toBe('camera-shake');
    expect(resolved.effects[0]?.elementId).toBe('cue-0-effect-0-camera-shake');
  });

  it('resolves cue effects through resolveCues with defaults merged', () => {
    const result = resolveCues(
      [{ ...SHAKE_CUE, effects: [{ component: 'camera-shake' }] }],
      manifests,
      testContext(),
    );
    expect(result.findings).toEqual([]);
    expect(result.resolved[0]?.effects).toEqual([
      { component: 'camera-shake', vars: { strength: 4 } },
    ]);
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
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const brollSource = writeBlock(blocksRoot, BROLL_MANIFEST, 'index.html', BROLL_COMPOSITION);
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
      expect(readFileSync(join(directory, 'stage', 'media', BROLL_HASH, 'clip.mp4'), 'utf8')).toBe(
        BROLL_BYTES,
      );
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

  it('resolves media-typed effect variables and stages their assets (fix round finding 6)', async () => {
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const textureManifest: BlockManifest = {
        version: 1,
        name: 'registry/texture-overlay',
        description: 'Overlays a texture.',
        layer: ['full'],
        duration: { min_s: 0.2, default: 1 },
        variables: [{ id: 'texture', type: 'media' }],
        composition: 'compositions/components/texture-overlay.html',
      };
      const brollSource = writeBlock(blocksRoot, BROLL_MANIFEST, 'index.html', BROLL_COMPOSITION);
      const textureSource = writeBlock(
        blocksRoot,
        textureManifest,
        textureManifest.composition,
        SHAKE_COMPOSITION.replaceAll('camera-shake', 'texture-overlay'),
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
            effects: [{ component: 'texture-overlay', vars: { texture: BROLL_HASH } }],
          },
        ],
        blocks: new Map([
          [BROLL_MANIFEST.name, brollSource],
          [textureManifest.name, textureSource],
        ]),
        mediaStore: { [BROLL_HASH]: { path: 'broll/clip.mp4' } },
        mediaRoot,
        runtimeText: '// runtime\n',
        stageDir: join(directory, 'stage'),
      });
      expect(generated.effects[0]?.vars).toEqual({ texture: `media/${BROLL_HASH}/clip.mp4` });
      const page = readFileSync(generated.pageFile, 'utf8');
      expect(page).toContain(`media/${BROLL_HASH}/clip.mp4`);
      expect(page).not.toContain(`"texture":"${BROLL_HASH}"`);
      expect(readFileSync(join(directory, 'stage', 'media', BROLL_HASH, 'clip.mp4'), 'utf8')).toBe(
        BROLL_BYTES,
      );
    });
  });

  it('fails generation when an audio element is missing from manifest sounds or duplicated (fix round finding 5)', async () => {
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const unlistedManifest: BlockManifest = { ...BROLL_MANIFEST, sounds: [] };
      const unlistedSource = writeBlock(
        blocksRoot,
        unlistedManifest,
        'index.html',
        BROLL_COMPOSITION,
      );
      const baseOptions = {
        layer: 'full' as const,
        width: 1080,
        height: 1920,
        rate: { num: 30, den: 1 },
        totalFrames: 300,
        cues: [
          {
            block: 'series/broll-card',
            layer: 'full' as const,
            startFrame: toFrame(210),
            endFrame: toFrame(270),
            cueIndex: 0,
          },
        ],
        runtimeText: '// runtime\n',
      };
      let unlistedError: unknown;
      try {
        generateLayerPage({
          ...baseOptions,
          cues: baseOptions.cues,
          blocks: new Map([[unlistedManifest.name, unlistedSource]]),
          stageDir: join(directory, 'stage-unlisted'),
        });
      } catch (error) {
        unlistedError = error;
      }
      expect(unlistedError).toBeInstanceOf(CutwrightError);
      if (unlistedError instanceof CutwrightError) {
        expect(unlistedError.finding.code).toBe('CR-E1104');
        expect(unlistedError.finding.message).toContain('whoosh');
      }
      const duplicateComposition = BROLL_COMPOSITION.replace(
        '<audio id="whoosh" src="whoosh.wav"></audio>',
        '<audio id="whoosh" src="whoosh.wav"></audio><audio id="whoosh" src="whoosh.wav"></audio>',
      );
      const duplicateSource = writeBlock(
        blocksRoot,
        BROLL_MANIFEST,
        'index.html',
        duplicateComposition,
      );
      let duplicateError: unknown;
      try {
        generateLayerPage({
          ...baseOptions,
          cues: baseOptions.cues,
          blocks: new Map([[BROLL_MANIFEST.name, duplicateSource]]),
          stageDir: join(directory, 'stage-duplicate'),
        });
      } catch (error) {
        duplicateError = error;
      }
      expect(duplicateError).toBeInstanceOf(CutwrightError);
      if (duplicateError instanceof CutwrightError) {
        expect(duplicateError.finding.code).toBe('CR-E1104');
        expect(duplicateError.finding.message).toContain('Duplicate audio id');
      }
    });
  });

  it('refuses generation for a composition that fetches a remote font (fix round finding 4)', async () => {
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const remoteComposition = BROLL_COMPOSITION.replace(
        '<head><meta charset="utf-8"></head>',
        '<head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet"></head>',
      );
      const brollSource = writeBlock(blocksRoot, BROLL_MANIFEST, 'index.html', remoteComposition);
      let thrown: unknown;
      try {
        generateLayerPage({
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
              cueIndex: 0,
            },
          ],
          blocks: new Map([[BROLL_MANIFEST.name, brollSource]]),
          runtimeText: '// runtime\n',
          stageDir: join(directory, 'stage'),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CutwrightError);
      if (thrown instanceof CutwrightError) {
        expect(thrown.finding.code).toBe('CR-E1104');
        expect(thrown.finding.message).toContain('remote font');
      }
      expect(existsSync(join(directory, 'stage', 'index.html'))).toBe(false);
    });
  });

  it('generates an effects page that passes real hyperframes lint (fix round finding 10)', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 120_000,
    });
    const hyperframesBin = join(repoRoot, 'packages/render/node_modules/.bin/hyperframes');
    expect(existsSync(hyperframesBin), 'pinned hyperframes CLI must be installed').toBe(true);
    await withTempDir((directory) => {
      const blocksRoot = join(directory, 'blocks');
      const counterManifest: BlockManifest = {
        version: 1,
        name: 'series/counter',
        description: 'Counts numbers for the lint test.',
        layer: ['full'],
        duration: { min_s: 0.6, default: 2 },
        variables: [
          { id: 'from', type: 'number', default: 0 },
          { id: 'to', type: 'number', default: 0 },
        ],
        composition: 'index.html',
      };
      const counterComposition = [
        '<!doctype html>',
        `<html lang="en" data-composition-variables='[{"id":"from","type":"number","label":"From","default":0},{"id":"to","type":"number","label":"To","default":0}]'>`,
        '<head><meta charset="utf-8"></head>',
        '<body>',
        '<div id="root" data-composition-id="series-counter" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
        '<span data-var-text="to">0</span>',
        '</div>',
        '<script>',
        'window.__timelines = window.__timelines || {};',
        'window.__timelines["series-counter"] = { duration: () => 2 };',
        '</script>',
        '</body>',
        '</html>',
        '',
      ].join('\n');
      const shakeLintComposition = [
        '<!doctype html>',
        `<html lang="en" data-composition-variables='[{"id":"strength","type":"number","label":"Strength","default":4}]'>`,
        '<head><meta charset="utf-8"></head>',
        '<body>',
        '<div id="shake-root" data-composition-id="camera-shake" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
        '<div id="shake-layer"></div>',
        '</div>',
        '<script>',
        'window.__timelines = window.__timelines || {};',
        'window.__timelines["camera-shake"] = { duration: () => 2 };',
        '</script>',
        '</body>',
        '</html>',
        '',
      ].join('\n');
      const counterSource = writeBlock(
        blocksRoot,
        counterManifest,
        counterManifest.composition,
        counterComposition,
      );
      const shakeSource = writeBlock(
        blocksRoot,
        SHAKE_MANIFEST,
        SHAKE_MANIFEST.composition,
        shakeLintComposition,
      );
      const generated = generateLayerPage({
        layer: 'full',
        width: 1080,
        height: 1920,
        rate: { num: 30, den: 1 },
        totalFrames: 300,
        cues: [
          {
            block: 'series/counter',
            layer: 'full',
            startFrame: toFrame(210),
            endFrame: toFrame(270),
            vars: { from: 70, to: 1400 },
            cueIndex: 0,
            effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
          },
        ],
        blocks: new Map([
          [counterManifest.name, counterSource],
          [SHAKE_MANIFEST.name, shakeSource],
        ]),
        stageDir: join(directory, 'stage'),
      });
      const stdout = execFileSync(hyperframesBin, ['lint', '--json', generated.pageFile], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
      });
      const report = JSON.parse(stdout) as {
        ok: boolean;
        errorCount: number;
        warningCount: number;
        findings: unknown[];
      };
      expect(report.ok).toBe(true);
      expect(report.errorCount).toBe(0);
      expect(report.warningCount).toBe(0);
      expect(report.findings).toEqual([]);
    });
  }, 300_000);
});
