import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { discoverBlocks, prepareDevPreviewStaging } from '../../../packages/graphics/src/index.js';
import { snapshotProjectStills } from '../../../packages/render/src/index.js';

import {
  averageRgbOfStill,
  copyBundledGsap,
  copyVendoredRuntime,
  prepareWorkspaceBlocks,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity row: the animation runtimes HyperFrames drives (GSAP, CSS
 * @keyframes, Anime.js, Lottie, Three.js, canvas, WebGL shaders, SVG
 * paths). Each fixture block is staged by Cutwright with default
 * variables, rendered by the pinned HyperFrames CLI and checked by a
 * measured pixel value so dropping a runtime from the pipeline fails.
 */

interface RuntimeCase {
  /** Fixture block name. */
  block: string;
  /** Assertion on the rendered still's average colour. */
  check: (rgb: { red: number; green: number; blue: number }) => void;
}

const RUNTIME_CASES: readonly RuntimeCase[] = [
  {
    block: 'parity/runtime-gsap',
    check: (rgb) => {
      expect(rgb.green).toBeGreaterThan(rgb.red + 30);
      expect(rgb.green).toBeGreaterThan(rgb.blue + 15);
    },
  },
  {
    block: 'parity/runtime-css',
    check: (rgb) => {
      expect(rgb.blue).toBeGreaterThan(rgb.red + 40);
      expect(rgb.blue).toBeGreaterThan(rgb.green + 20);
    },
  },
  {
    block: 'parity/runtime-lottie',
    check: (rgb) => {
      expect(rgb.red).toBeGreaterThan(rgb.green + 15);
      expect(rgb.blue).toBeGreaterThan(rgb.green + 5);
    },
  },
  {
    block: 'parity/runtime-anime',
    check: (rgb) => {
      expect(rgb.red).toBeGreaterThan(rgb.green + 20);
      expect(rgb.green).toBeGreaterThan(rgb.blue + 30);
    },
  },
  {
    block: 'parity/runtime-three',
    check: (rgb) => {
      expect(rgb.blue).toBeGreaterThan(rgb.red + 40);
      expect(rgb.green).toBeGreaterThan(rgb.red + 10);
    },
  },
  {
    block: 'parity/runtime-canvas',
    check: (rgb) => {
      expect(rgb.blue).toBeGreaterThan(rgb.red + 30);
      expect(rgb.green).toBeGreaterThan(rgb.red + 5);
    },
  },
  {
    block: 'parity/runtime-shader',
    check: (rgb) => {
      expect(rgb.red).toBeGreaterThan(30);
      expect(rgb.blue).toBeGreaterThan(30);
      expect(rgb.green).toBeLessThan(rgb.red + rgb.blue);
    },
  },
  {
    block: 'parity/runtime-svg',
    check: (rgb) => {
      expect(rgb.green).toBeGreaterThan(rgb.red + 8);
      expect(rgb.green).toBeGreaterThan(20);
    },
  },
];

describe('hyperframes parity: runtimes', () => {
  it('renders one block per runtime and measures each still', async () => {
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(
        workspaceDir,
        RUNTIME_CASES.map((entry) => entry.block),
      );
      const gsapBlockDir = installed.get('parity/runtime-gsap');
      if (gsapBlockDir === undefined) {
        throw new Error('expected the GSAP fixture block folder');
      }
      // The pinned HyperFrames package bundles GSAP; copy it into the
      // fixture so the block stays offline without adding a dependency.
      copyBundledGsap(gsapBlockDir);
      const vendoredRuntimes: readonly { block: string; files: readonly string[] }[] = [
        { block: 'parity/runtime-lottie', files: ['lottie_light.min.js'] },
        { block: 'parity/runtime-anime', files: ['anime.iife.min.js'] },
        {
          block: 'parity/runtime-three',
          files: ['three.module.min.js', 'three.core.min.js'],
        },
      ];
      for (const entry of vendoredRuntimes) {
        const blockDir = installed.get(entry.block);
        if (blockDir === undefined) {
          throw new Error(`expected the ${entry.block} fixture block folder`);
        }
        for (const file of entry.files) {
          copyVendoredRuntime(blockDir, file);
        }
      }
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      expect(discovered.findings).toEqual([]);

      await withHeavyProcessGuards(async (runGuarded) => {
        for (const runtimeCase of RUNTIME_CASES) {
          const block = discovered.blocks.find((candidate) => candidate.name === runtimeCase.block);
          if (block === undefined) {
            throw new Error(`missing runtime fixture block ${runtimeCase.block}`);
          }
          const stagingDir = join(workspaceDir, 'stage', runtimeCase.block.replaceAll('/', '-'));
          prepareDevPreviewStaging(block, stagingDir);
          const stills = await snapshotProjectStills({
            projectDir: stagingDir,
            timesSeconds: [0.6],
            outDir: join(workspaceDir, 'stills', runtimeCase.block.replaceAll('/', '-')),
          });
          const still = stills.get('at-0.6s.png');
          if (still === undefined) {
            throw new Error(`no still for ${runtimeCase.block}`);
          }
          const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
          runtimeCase.check(rgb);
        }
      });
    });
  }, 600_000);
});
