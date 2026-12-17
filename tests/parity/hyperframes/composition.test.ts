import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { toFrame } from '../../../packages/core/src/index.js';
import { discoverBlocks, generateLayerPage } from '../../../packages/graphics/src/index.js';
import type { LayerBlockSource } from '../../../packages/graphics/src/index.js';
import { snapshotProjectStills } from '../../../packages/render/src/index.js';

import {
  averageRgbOfStill,
  ensureRuntimeBuilt,
  listSnapshotStills,
  parseEnvelope,
  prepareWorkspaceBlocks,
  REPO_ROOT,
  requireString,
  runCutwrightCli,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity rows for compositions/sub-compositions with clip timing and
 * paused timelines, and for HyperFrames-native variables carried by a
 * registry-style block through Cutwright's generator. Both render real
 * stills and measure pixel colour instead of asserting markup alone.
 */

describe('hyperframes parity: composition and native variables', () => {
  it('renders a block with a timed sub-composition through Cutwright blocks dev', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/composition']);
      await withHeavyProcessGuards(async (runGuarded) => {
        // The CLI launches HyperFrames snapshot in-process, so the
        // heavy lock must be held around the CLI call itself (C9).
        const outcome = await runCutwrightCli(
          ['blocks', 'dev', 'parity/composition', '--snapshot', '--json'],
          workspaceDir,
        );
        expect(outcome.exitCode, outcome.stdout + outcome.stderr).toBe(0);
        const envelope = parseEnvelope(outcome.stdout);
        const result = envelope.result as Record<string, unknown>;
        const stagingDir = requireString(result, 'stagingDir');
        const stills = listSnapshotStills(stagingDir);
        expect(stills.length).toBeGreaterThan(0);
        const still = stills[0];
        if (still === undefined) {
          throw new Error('expected a snapshot still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
        // The sub-composition paints a green box over the dark root;
        // the green channel rises above the dark background when the
        // sub-composition mounts and its clip timing shows it.
        expect(rgb.green).toBeGreaterThan(rgb.red + 8);
        expect(rgb.green).toBeGreaterThan(30);
      });
    });
  });

  it('renders a registry block with cue values through native variables', async () => {
    ensureRuntimeBuilt();
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(workspaceDir, ['registry/parity-card']);
      const blocksRoot = join(workspaceDir, 'blocks');
      const discovered = discoverBlocks({ workspaceBlocksDir: blocksRoot }, {});
      expect(discovered.findings).toEqual([]);
      const block = discovered.blocks.find(
        (candidate) => candidate.name === 'registry/parity-card',
      );
      if (block?.manifest === undefined) {
        throw new Error('expected the parity card registry block');
      }
      const blockSource: LayerBlockSource = {
        manifest: block.manifest,
        directory: block.directory,
      };
      const stageDir = join(workspaceDir, 'stage');
      mkdirSync(stageDir, { recursive: true });
      const generated = generateLayerPage({
        layer: 'front',
        width: 640,
        height: 360,
        rate: { num: 30, den: 1 },
        totalFrames: 60,
        cues: [
          {
            block: 'registry/parity-card',
            layer: 'front',
            startFrame: toFrame(0),
            endFrame: toFrame(30),
            vars: { title: 'Cue Alpha', accent: '#ff0000', percent: 100 },
            cueIndex: 0,
          },
          {
            block: 'registry/parity-card',
            layer: 'front',
            startFrame: toFrame(30),
            endFrame: toFrame(60),
            vars: { title: 'Cue Beta', accent: '#0000ff', percent: 50 },
            cueIndex: 1,
          },
        ],
        blocks: new Map([['registry/parity-card', blockSource]]),
        fontsDir: join(REPO_ROOT, 'assets/fonts'),
        stageDir,
      });
      expect(installed.has('registry/parity-card')).toBe(true);
      const page = readFileSync(generated.pageFile, 'utf8');
      expect(page).toContain('data-variable-values=');
      expect(page).toContain('registry/parity-card');

      await withHeavyProcessGuards(async (runGuarded) => {
        const outDir = join(workspaceDir, 'stills');
        const stills = await snapshotProjectStills({
          projectDir: stageDir,
          timesSeconds: [0.5, 1.5],
          outDir,
        });
        const first = stills.get('at-0.5s.png');
        const second = stills.get('at-1.5s.png');
        if (first === undefined || second === undefined) {
          throw new Error('expected both native-variable stills');
        }
        const firstRgb = await averageRgbOfStill(runGuarded, first, workspaceDir);
        const secondRgb = await averageRgbOfStill(runGuarded, second, workspaceDir);
        // Cue 0 sets red, cue 1 sets blue: the mounted registry block
        // reads both cue values through HyperFrames native variables.
        expect(firstRgb.red).toBeGreaterThan(firstRgb.blue + 80);
        expect(secondRgb.blue).toBeGreaterThan(secondRgb.red + 80);
      });
    });
  });
});
