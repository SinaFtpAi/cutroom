import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { toFrame } from '../../../packages/core/src/index.js';
import {
  addRegistryBlock,
  discoverBlocks,
  generateLayerPage,
  resolveCaptionStyleComponent,
} from '../../../packages/graphics/src/index.js';
import type { LayerBlockSource } from '../../../packages/graphics/src/index.js';
import { snapshotProjectStills } from '../../../packages/render/src/index.js';

import {
  averageRgbOfStill,
  ensureRuntimeBuilt,
  FIXTURES_DIR,
  parseEnvelope,
  prepareWorkspaceBlocks,
  runCutwrightCli,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity rows for registry authoring: offline catalog search through
 * `cutwright blocks search` (local words tier, telemetry off), and
 * registry components installed by `blocks add` used as a caption
 * style and as cue effects with prefixed element ids.
 */

describe('hyperframes parity: registry authoring', () => {
  it('searches the catalog offline on the words tier through cutwright blocks search', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, []);
      const binDir = join(workspaceDir, 'fake-bin');
      mkdirSync(binDir, { recursive: true });
      const evidenceFile = join(workspaceDir, 'catalog-args.txt');
      const pnpmPath = join(binDir, 'pnpm');
      writeFileSync(
        pnpmPath,
        [
          '#!/bin/sh',
          `printf '%s\\n%s\\n' "$*" "$HYPERFRAMES_NO_TELEMETRY" > ${evidenceFile}`,
          `printf '%s' '{"query":"lower third","tier":"words","total":1,"results":[{"name":"lt-clean-bar","type":"block","title":"Lower Third Clean Bar","description":"A clean lower third.","tags":["lower-third"]}]}'`,
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(pnpmPath, 0o755);
      // Call the public CLI path so the test cannot bypass the package
      // boundary or the envelope the user sees.
      const outcome = await runCutwrightCli(
        ['blocks', 'search', 'lower third', '--json'],
        workspaceDir,
        { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      );
      expect(outcome.exitCode, outcome.stdout + outcome.stderr).toBe(0);
      const envelope = parseEnvelope(outcome.stdout);
      expect(envelope.ok).toBe(true);
      const result = envelope.result as Record<string, unknown>;
      expect(result.tier).toBe('words');
      expect(result.total).toBe(1);
      const items = result.items as { name: string }[];
      expect(items.map((item) => item.name)).toEqual(['lt-clean-bar']);
      const evidence = readFileSync(evidenceFile, 'utf8');
      expect(evidence).toContain('catalog --query lower third --json');
      expect(evidence).toContain('\n1');
    });
  });

  it('accepts a registry component from addRegistryBlock as a component', async () => {
    await withTempDir(async (workspaceDir) => {
      const blocksRoot = join(workspaceDir, 'blocks');
      mkdirSync(blocksRoot, { recursive: true });
      const sourceComposition = join(
        FIXTURES_DIR,
        'blocks/registry/caption-pop/compositions/components/caption-pop.html',
      );
      const added = await addRegistryBlock(blocksRoot, 'caption-pop', (name, targetDir) => {
        mkdirSync(join(targetDir, 'compositions/components'), { recursive: true });
        writeFileSync(
          join(targetDir, `compositions/components/${name}.html`),
          readFileSync(sourceComposition, 'utf8'),
          'utf8',
        );
        return Promise.resolve({ status: 'added' as const, installedNames: [name] });
      });
      expect(added.ok).toBe(true);
      if (added.ok) {
        expect(added.kind).toBe('component');
        expect(added.compositionRelativePath).toBe('compositions/components/caption-pop.html');
        expect(existsSync(added.manifestFile)).toBe(true);
      }
    });
  });

  it('mounts a registry caption component and cue effect in a generated page', async () => {
    ensureRuntimeBuilt();
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['registry/caption-pop', 'registry/camera-shake']);
      const discovered = discoverBlocks({ workspaceBlocksDir: join(workspaceDir, 'blocks') }, {});
      expect(discovered.findings).toEqual([]);
      const caption = discovered.blocks.find(
        (candidate) => candidate.name === 'registry/caption-pop',
      );
      const shake = discovered.blocks.find(
        (candidate) => candidate.name === 'registry/camera-shake',
      );
      if (caption?.manifest === undefined || shake?.manifest === undefined) {
        throw new Error('expected both registry component fixtures');
      }
      const style = resolveCaptionStyleComponent(discovered.blocks, 'caption-pop');
      expect(style?.compositionId).toBe('caption-pop');
      expect(style?.compositionSrc).toBe(
        'blocks/registry/caption-pop/compositions/components/caption-pop.html',
      );
      const sources = new Map<string, LayerBlockSource>([
        ['registry/caption-pop', { manifest: caption.manifest, directory: caption.directory }],
        ['registry/camera-shake', { manifest: shake.manifest, directory: shake.directory }],
      ]);
      const stageDir = join(workspaceDir, 'stage');
      const generated = generateLayerPage({
        layer: 'full',
        width: 640,
        height: 360,
        rate: { num: 30, den: 1 },
        totalFrames: 30,
        cues: [
          {
            block: 'registry/caption-pop',
            layer: 'full',
            startFrame: toFrame(0),
            endFrame: toFrame(30),
            vars: { text: 'Parity caption' },
            cueIndex: 0,
            effects: [
              { component: 'camera-shake', vars: { strength: 9 } },
              { component: 'camera-shake' },
            ],
          },
        ],
        blocks: sources,
        stageDir,
      });
      expect(generated.effects.map((effect) => effect.elementId)).toEqual([
        'cue-0-effect-0-camera-shake',
        'cue-0-effect-1-camera-shake',
      ]);
      const page = readFileSync(generated.pageFile, 'utf8');
      expect(page).toContain('id="cue-0-effect-0-camera-shake"');
      expect(page).toContain('id="cue-0-effect-1-camera-shake"');
      expect(page).toContain(
        'blocks/registry/camera-shake/compositions/components/camera-shake.html',
      );
      await withHeavyProcessGuards(async (runGuarded) => {
        const stills = await snapshotProjectStills({
          projectDir: stageDir,
          timesSeconds: [0.5],
          outDir: join(workspaceDir, 'stills'),
        });
        const still = stills.get('at-0.5s.png');
        if (still === undefined) {
          throw new Error('expected a component still');
        }
        const rgb = await averageRgbOfStill(runGuarded, still, workspaceDir);
        // The camera-shake effect paints a red tint over the caption.
        expect(rgb.red).toBeGreaterThan(rgb.blue);
      });
    });
  }, 600_000);
});
