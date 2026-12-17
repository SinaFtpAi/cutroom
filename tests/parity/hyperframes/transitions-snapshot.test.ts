import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { discoverBlocks, prepareDevPreviewStaging } from '../../../packages/graphics/src/index.js';
import {
  createSystemHyperframesRunner,
  renderLayer,
  snapshotProjectStills,
} from '../../../packages/render/src/index.js';

import {
  averageRgbOfStill,
  expectGoldenStill,
  listSnapshotStills,
  parseEnvelope,
  prepareWorkspaceBlocks,
  psnrAverageDb,
  requireString,
  runCutwrightCli,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity rows for snapshot through `cutwright blocks dev --snapshot`
 * (golden still comparison), a WebGL shader transition block, the
 * authored page motion-blur switch and a media-treatment overlay
 * block, each rendered and measured through Cutwright's staging.
 */

describe('hyperframes parity: snapshot and visual capabilities', () => {
  it('captures a snapshot still through cutwright blocks dev and matches its golden', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/golden-card']);
      await withHeavyProcessGuards(async (runGuarded) => {
        // The CLI launches HyperFrames snapshot in-process; hold the
        // heavy lock around the CLI call itself (C9).
        const outcome = await runCutwrightCli(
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
        await expectGoldenStill(runGuarded, 'snapshot-golden-card', still);
      });
    });
  }, 300_000);

  it('renders a WebGL shader transition block and measures both endpoint colours', async () => {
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
        const stills = await snapshotProjectStills({
          projectDir: stagingDir,
          timesSeconds: [0, 1],
          outDir: join(workspaceDir, 'stills'),
        });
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
      const installed = prepareWorkspaceBlocks(workspaceDir, ['parity/motion-blur-card']);
      const blockDir = installed.get('parity/motion-blur-card');
      if (blockDir === undefined) {
        throw new Error('expected the motion blur fixture');
      }
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      const block = discovered.blocks.find(
        (candidate) => candidate.name === 'parity/motion-blur-card',
      );
      if (block?.manifest === undefined) {
        throw new Error('expected the motion blur fixture');
      }
      await withHeavyProcessGuards(async (runGuarded) => {
        // The authored data-motion-blur="on" page switch is accepted by
        // Cutwright's block commands (check runs HyperFrames lint and the
        // browser audit; lint checks the manifest).
        const checked = await runCutwrightCli(
          ['blocks', 'check', 'parity/motion-blur-card', '--json'],
          workspaceDir,
        );
        expect(checked.exitCode, checked.stdout + checked.stderr).toBe(0);
        const checkEnvelope = parseEnvelope(checked.stdout);
        const checkFindings = Array.isArray(checkEnvelope.findings)
          ? (checkEnvelope.findings as { severity?: string }[])
          : [];
        expect(checkFindings.filter((finding) => finding.severity === 'error')).toEqual([]);

        const linted = await runCutwrightCli(['blocks', 'lint', '--json'], workspaceDir);
        expect(linted.exitCode, linted.stdout + linted.stderr).toBe(0);

        const rate = { num: 30, den: 1 };
        const runner = createSystemHyperframesRunner();
        const renderFrames = async (
          suffix: string,
          motionBlur?: 'off',
        ): Promise<{ readonly frames: readonly string[]; readonly rendered: number }> => {
          const outputPath = join(workspaceDir, `blur-${suffix}`);
          const result = await renderLayer({
            projectDir: blockDir,
            layer: 'front',
            outputPath,
            spoolDir: join(workspaceDir, `spool-${suffix}`),
            totalFrames: 30,
            rate,
            format: 'png-sequence',
            frameRange: { startFrame: 12, endFrame: 18 },
            workers: 1,
            runner,
            ...(motionBlur === undefined ? {} : { motionBlur }),
            timeoutMs: 180_000,
            memoryMb: 2048,
          });
          const frames = readdirSync(outputPath)
            .filter((name) => name.endsWith('.png'))
            .sort()
            .map((name) => join(outputPath, name));
          return { frames, rendered: result.framesRendered };
        };

        const blurred = await renderFrames('on');
        const plain = await renderFrames('off', 'off');
        expect(blurred.rendered).toBe(6);
        expect(plain.rendered).toBe(6);
        expect(blurred.frames).toHaveLength(6);
        expect(plain.frames).toHaveLength(6);
        const blurredFrame = blurred.frames[3];
        const plainFrame = plain.frames[3];
        if (blurredFrame === undefined || plainFrame === undefined) {
          throw new Error('expected matching motion blur frames');
        }
        // The authored blur changes the rendered frame visibly; turning
        // it off through Cutwright's render request restores the sharp
        // frame, so removing either switch makes the frames identical.
        const psnr = await psnrAverageDb(runGuarded, blurredFrame, plainFrame);
        expect(psnr).toBeLessThan(45);
      });
    });
  }, 600_000);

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
        const stills = await snapshotProjectStills({
          projectDir: stagingDir,
          timesSeconds: [0.4],
          outDir: join(workspaceDir, 'stills'),
        });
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
