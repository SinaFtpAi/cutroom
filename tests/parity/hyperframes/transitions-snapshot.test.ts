import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { discoverBlocks, prepareDevPreviewStaging } from '../../../packages/graphics/src/index.js';

import {
  averageRgbOfStill,
  expectGoldenStill,
  listSnapshotStills,
  parseEnvelope,
  prepareWorkspaceBlocks,
  requireString,
  runCutroomCli,
  snapshotProject,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity rows for snapshot through `cutroom blocks dev --snapshot`
 * (golden still comparison), a WebGL shader transition block, the
 * authored page motion-blur switch and a media-treatment overlay
 * block, each rendered and measured through Cutroom's staging.
 */

describe('hyperframes parity: snapshot and visual capabilities', () => {
  it('captures a snapshot still through cutroom blocks dev and matches its golden', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/golden-card']);
      const outcome = await runCutroomCli(
        ['blocks', 'dev', 'parity/golden-card', '--snapshot', '--json'],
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
      await withHeavyProcessGuards(async (runGuarded) => {
        await expectGoldenStill(runGuarded, 'snapshot-golden-card', still);
      });
    });
  }, 300_000);

  it('renders a WebGL shader transition block and measures both scene colours', async () => {
    await withTempDir(async (workspaceDir) => {
      const installed = prepareWorkspaceBlocks(workspaceDir, ['parity/shader-transition']);
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      const block = discovered.blocks.find(
        (candidate) => candidate.name === 'parity/shader-transition',
      );
      if (block === undefined) {
        throw new Error('expected the shader transition fixture');
      }
      expect(installed.size).toBe(1);
      const stagingDir = join(workspaceDir, 'stage');
      prepareDevPreviewStaging(block, stagingDir);
      await withHeavyProcessGuards(async (runGuarded) => {
        const stills = await snapshotProject(
          runGuarded,
          stagingDir,
          [0, 1],
          join(workspaceDir, 'stills'),
        );
        const startStill = stills.get('at-0s.png');
        const endStill = stills.get('at-1s.png');
        if (startStill === undefined || endStill === undefined) {
          throw new Error('expected both shader transition stills');
        }
        const startRgb = await averageRgbOfStill(runGuarded, startStill, workspaceDir);
        const endRgb = await averageRgbOfStill(runGuarded, endStill, workspaceDir);
        // The shader wipe moves from blue to red, so the measured
        // channels swing between the two scene colours.
        expect(startRgb.blue).toBeGreaterThan(startRgb.red + 40);
        expect(endRgb.red).toBeGreaterThan(endRgb.blue + 40);
      });
    });
  }, 300_000);

  it('renders an authored motion-blur block and accepts the page switch', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/motion-blur-card']);
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      const block = discovered.blocks.find(
        (candidate) => candidate.name === 'parity/motion-blur-card',
      );
      if (block?.manifest === undefined) {
        throw new Error('expected the motion blur fixture');
      }
      const stagingDir = join(workspaceDir, 'stage');
      prepareDevPreviewStaging(block, stagingDir);
      await withHeavyProcessGuards(async (runGuarded) => {
        const stills = await snapshotProject(
          runGuarded,
          stagingDir,
          [0.5],
          join(workspaceDir, 'stills'),
        );
        const still = stills.get('at-0.5s.png');
        if (still === undefined) {
          throw new Error('expected a motion blur still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
        expect(rgb.red).toBeGreaterThan(25);
        expect(rgb.green).toBeGreaterThan(20);
      });
    });
  }, 300_000);

  it('renders a media-treatment overlay block with its animated HUD colour', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/media-treatment-card']);
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      const block = discovered.blocks.find(
        (candidate) => candidate.name === 'parity/media-treatment-card',
      );
      if (block?.manifest === undefined) {
        throw new Error('expected the media treatment fixture');
      }
      const stagingDir = join(workspaceDir, 'stage');
      prepareDevPreviewStaging(block, stagingDir);
      expect(existsSync(stagingDir)).toBe(true);
      await withHeavyProcessGuards(async (runGuarded) => {
        const stills = await snapshotProject(
          runGuarded,
          stagingDir,
          [0.4],
          join(workspaceDir, 'stills'),
        );
        const still = stills.get('at-0.4s.png');
        if (still === undefined) {
          throw new Error('expected a media treatment still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
        expect(rgb.green).toBeGreaterThan(rgb.red);
        expect(rgb.green).toBeGreaterThan(18);
      });
    });
  }, 300_000);
});
