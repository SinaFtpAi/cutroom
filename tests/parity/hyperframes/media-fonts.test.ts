import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

import { describe, expect, it } from 'vitest';

import { frameToSeconds, toFrame } from '../../../packages/core/src/index.js';
import {
  copyMediaAssets,
  discoverBlocks,
  findRemoteFontReferences,
  generateLayerPage,
  localizeStageFonts,
  prepareDevPreviewStaging,
  resolveMediaVariables,
} from '../../../packages/graphics/src/index.js';
import type { LayerBlockSource } from '../../../packages/graphics/src/index.js';
import { snapshotProjectStills } from '../../../packages/render/src/index.js';
import type { BlockManifest } from '../../../packages/schema/src/index.js';

import {
  averageRgbOfStill,
  createColorVideo,
  createToneWav,
  ensureRuntimeBuilt,
  prepareWorkspaceBlocks,
  REPO_ROOT,
  sha256File,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity rows for block media and audio (video from the media store,
 * block audio placed at the cue's exact frame) and for fonts
 * (`@font-face` from the localised workspace, no remote font fetch).
 */

describe('hyperframes parity: media and audio', () => {
  it('renders a block with a video element and resolves media hashes', async () => {
    ensureRuntimeBuilt();
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(workspaceDir, ['parity/video-card']);
      const blockDir = installed.get('parity/video-card');
      if (blockDir === undefined) {
        throw new Error('expected the video-card fixture');
      }
      const videoFile = join(blockDir, 'assets/sample.mp4');
      mkdirSync(dirname(videoFile), { recursive: true });
      await withHeavyProcessGuards(async (runGuarded) => {
        await createColorVideo(runGuarded, videoFile, '0x30c060', 1);
        const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
        const block = discovered.blocks.find((candidate) => candidate.name === 'parity/video-card');
        if (block?.manifest === undefined) {
          throw new Error('expected the video-card manifest');
        }
        const blockSource: LayerBlockSource = {
          manifest: block.manifest,
          directory: block.directory,
        };
        const stageDir = join(workspaceDir, 'stage');
        const generated = generateLayerPage({
          layer: 'front',
          width: 640,
          height: 360,
          rate: { num: 30, den: 1 },
          totalFrames: 30,
          cues: [
            {
              block: 'parity/video-card',
              layer: 'front',
              startFrame: toFrame(0),
              endFrame: toFrame(30),
              vars: { clipMedia: 'blocks/parity/video-card/assets/sample.mp4' },
              cueIndex: 0,
            },
          ],
          blocks: new Map([['parity/video-card', blockSource]]),
          stageDir,
        });
        const stills = await snapshotProjectStills({
          projectDir: stageDir,
          timesSeconds: [0.4],
          outDir: join(workspaceDir, 'stills'),
        });
        const still = stills.get('at-0.4s.png');
        if (still === undefined) {
          throw new Error('expected a video still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
        // The generated page mounted the block, and its video element
        // rendered the green fixture frame.
        expect(rgb.green).toBeGreaterThan(rgb.red + 20);
        expect(rgb.green).toBeGreaterThan(rgb.blue + 8);
        expect(existsSync(generated.pageFile)).toBe(true);

        // Media variables resolve a media-store hash to a staged
        // root-relative asset path.
        const storeRoot = join(workspaceDir, 'media-store');
        mkdirSync(join(storeRoot, 'broll'), { recursive: true });
        const storeFile = join(storeRoot, 'broll/sample.mp4');
        copyFileSync(videoFile, storeFile);
        const hash = sha256File(storeFile);
        const mediaManifest: BlockManifest = {
          version: 1,
          name: 'parity/media',
          description: 'Media variable test manifest.',
          layer: ['front'],
          duration: { min_s: 0.2, default: 1 },
          variables: [{ id: 'clipMedia', type: 'media' }],
          composition: 'index.html',
        };
        const resolved = resolveMediaVariables(
          mediaManifest,
          { clipMedia: hash },
          { [hash]: { path: 'broll/sample.mp4' } },
        );
        expect(resolved.findings).toEqual([]);
        expect(resolved.values.clipMedia).toBe(`media/${hash}/sample.mp4`);
        const mediaStage = join(workspaceDir, 'media-stage');
        mkdirSync(mediaStage, { recursive: true });
        copyMediaAssets({ stageDir: mediaStage, mediaRoot: storeRoot, assets: resolved.assets });
        expect(sha256File(join(mediaStage, resolved.assets[0]?.assetPath ?? ''))).toBe(hash);
      });
    });
  }, 600_000);

  it('places a block audio element in the mix at the exact cue frame', async () => {
    ensureRuntimeBuilt();
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(workspaceDir, ['parity/audio-card']);
      const blockDir = installed.get('parity/audio-card');
      if (blockDir === undefined) {
        throw new Error('expected the audio-card block folder');
      }
      await withHeavyProcessGuards(async (runGuarded) => {
        // The WAV is synthetic and gitignored, so generate it here instead
        // of depending on a local untracked file; a clean checkout passes.
        await createToneWav(runGuarded, join(blockDir, 'whoosh.wav'), 1);
        const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
        const block = discovered.blocks.find((candidate) => candidate.name === 'parity/audio-card');
        if (block?.manifest === undefined) {
          throw new Error('expected the audio-card manifest');
        }
        const blockSource: LayerBlockSource = {
          manifest: block.manifest,
          directory: block.directory,
        };
        const rate = { num: 30, den: 1 };
        const generated = generateLayerPage({
          layer: 'front',
          width: 640,
          height: 360,
          rate,
          totalFrames: 30,
          cues: [
            {
              block: 'parity/audio-card',
              layer: 'front',
              startFrame: toFrame(9),
              endFrame: toFrame(24),
              cueIndex: 0,
            },
          ],
          blocks: new Map([['parity/audio-card', blockSource]]),
          stageDir: join(workspaceDir, 'stage'),
        });
        expect(generated.sounds).toHaveLength(1);
        const placement = generated.sounds[0];
        if (placement === undefined) {
          throw new Error('expected a sound placement');
        }
        expect(placement.soundId).toBe('whoosh');
        expect(placement.startFrame).toBe(9);
        expect(placement.gainDb).toBe(-12);
        expect(placement.src).toBe('blocks/parity/audio-card/whoosh.wav');
        // The placement lands within 1 ms of the cue's frame time.
        const cueSeconds = frameToSeconds(toFrame(9), rate);
        expect(Math.abs(placement.startSeconds - cueSeconds) * 1000).toBeLessThan(1);
        const stagedPage = readFileSync(generated.pageFile, 'utf8');
        const stagedBlock = readFileSync(
          join(workspaceDir, 'stage', 'blocks', 'parity', 'audio-card', 'index.html'),
          'utf8',
        );
        expect(stagedPage).toContain('data');
        expect(stagedBlock).toContain('<audio id="whoosh"');
        const stagedWav = join(workspaceDir, 'stage', 'blocks/parity/audio-card/whoosh.wav');
        expect(existsSync(stagedWav)).toBe(true);
        expect(sha256File(stagedWav)).toBe(sha256File(join(blockDir, 'whoosh.wav')));
      });
    });
  });
});

describe('hyperframes parity: fonts', () => {
  it('renders an @font-face block from local workspace fonts with no remote fetch', async () => {
    ensureRuntimeBuilt();
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(workspaceDir, ['parity/font-card']);
      const blockDir = installed.get('parity/font-card');
      if (blockDir === undefined) {
        throw new Error('expected the font-card fixture');
      }
      const fontDir = join(blockDir, 'assets/fonts');
      mkdirSync(fontDir, { recursive: true });
      copyFileSync(
        join(REPO_ROOT, 'assets/fonts/Vazirmatn-Bold.ttf'),
        join(fontDir, 'Vazirmatn-Bold.ttf'),
      );
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      const block = discovered.blocks.find((candidate) => candidate.name === 'parity/font-card');
      if (block?.manifest === undefined) {
        throw new Error('expected the font-card manifest');
      }
      const blockSource: LayerBlockSource = {
        manifest: block.manifest,
        directory: block.directory,
      };
      const stageDir = join(workspaceDir, 'stage');
      const generated = generateLayerPage({
        layer: 'front',
        width: 640,
        height: 360,
        rate: { num: 30, den: 1 },
        totalFrames: 30,
        cues: [
          {
            block: 'parity/font-card',
            layer: 'front',
            startFrame: toFrame(0),
            endFrame: toFrame(30),
            cueIndex: 0,
          },
        ],
        blocks: new Map([['parity/font-card', blockSource]]),
        fontsDir: join(REPO_ROOT, 'assets/fonts'),
        stageDir,
      });
      const page = readFileSync(generated.pageFile, 'utf8');
      expect(page).toContain('@font-face');
      expect(page).toContain('fonts/Vazirmatn-Bold.ttf');
      expect(findRemoteFontReferences(page)).toEqual([]);
      let runnerCalls = 0;
      const localized = await localizeStageFonts(stageDir, () => {
        runnerCalls += 1;
        return Promise.resolve({ status: 'ran', html: '<html></html>' });
      });
      expect(localized.filesLocalized).toEqual([]);
      expect(runnerCalls).toBe(0);
      expect(existsSync(join(stageDir, 'fonts/Vazirmatn-Bold.ttf'))).toBe(true);

      await withHeavyProcessGuards(async (runGuarded) => {
        const previewDir = join(workspaceDir, 'preview');
        prepareDevPreviewStaging(block, previewDir);
        const stills = await snapshotProjectStills({
          projectDir: previewDir,
          timesSeconds: [0.5],
          outDir: join(workspaceDir, 'stills'),
        });
        const still = stills.get('at-0.5s.png');
        if (still === undefined) {
          throw new Error('expected a font still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir, {
          x: 40,
          y: 130,
          width: 300,
          height: 80,
        });
        expect(rgb.red).toBeGreaterThan(28);
        expect(rgb.green).toBeGreaterThan(34);
      });
    });
  }, 600_000);
});
