import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { stringifyYamlValue } from '@cutwright/schema';

import {
  buildBlockMount,
  compositionIdOf,
  manifestDurationSeconds,
  sampleVariableValues,
} from '../src/generator.js';
import {
  findCutwrightVarsUses,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from '../src/manifest.js';
import { createCutwrightContext } from '../runtime/src/index.js';
import type { CatalogRunner, HyperframesCheckRunner, RegistryAdder } from '../src/registry.js';
import {
  addRegistryBlock,
  checkBlock,
  discoverBlocks,
  lintBlock,
  prepareDevPreviewStaging,
  runBlockDev,
  searchCatalog,
} from '../src/registry.js';

import { loadTimelineFromCompositionText } from './starter-vm-harness.js';
import { withHeavyProcessGuards, withTempDir } from './support.js';

/** Repository root, resolved from this test file (`packages/graphics/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Pins the HyperFrames-native variable path (task P5.14): cue variables
 * reach a block only through HyperFrames (`data-variable-values` on the
 * host, `data-var-*`, `var(--id)`, read back with `getVariables()`), so
 * a registry block works unmodified; `window.__CUTWRIGHT__` keeps timing
 * data only and a block still reading the removed vars path fails
 * `blocks lint` with a finding that names the fix; catalog search works
 * offline from the cached manifest (words tier unless the user opts
 * into the on-device tier); `blocks check` maps HyperFrames findings
 * to Cutwright findings carrying the `Fix:` line; `blocks add` accepts
 * components as well as blocks; `blocks dev` previews a block with
 * sample variables.
 */

/** One registry-style composition: native bindings only, no Cutwright host. */
const REGISTRY_COMPOSITION = [
  '<!doctype html>',
  `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Hello"},{"id":"percent","type":"number","label":"Percent","default":10}]'>`,
  '<body>',
  '<div id="root" data-composition-id="reg-card" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
  '<span id="reg-title" data-var-text="title">Hello</span>',
  '<div id="reg-fill"></div>',
  '<span id="reg-label">10%</span>',
  '</div>',
  '<script>',
  'const scopedVars = window.__hyperframes?.getVariables?.() ?? {};',
  'const percentValue = scopedVars.percent ?? 10;',
  'window.__timelines = window.__timelines || {};',
  "window.__timelines['reg-card'] = { duration: () => 2, seek: () => {",
  "  const fill = document.getElementById('reg-fill');",
  "  if (fill) { fill.style.width = String(percentValue) + '%'; }",
  "  const label = document.getElementById('reg-label');",
  "  if (label) { label.textContent = String(percentValue) + '%'; }",
  '} };',
  '</script>',
  '</body>',
  '</html>',
  '',
].join('\n');

/** Manifest matching {@link REGISTRY_COMPOSITION} declarations exactly. */
const REGISTRY_MANIFEST = {
  version: 1,
  name: 'registry/reg-card',
  description: 'Registry card used by the P5.14 native-variables tests.',
  layer: ['front'],
  duration: { min_s: 0.6, default: 2 },
  variables: [
    { id: 'title', type: 'string', default: 'Hello' },
    { id: 'percent', type: 'number', default: 10 },
  ],
  composition: 'compositions/reg-card.html',
};

/**
 * Writes the registry-style block below a blocks root.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param compositionText - Composition source to install.
 */
function writeRegistryBlock(blocksRoot: string, compositionText: string): void {
  const directory = join(blocksRoot, 'registry/reg-card');
  mkdirSync(join(directory, 'compositions'), { recursive: true });
  writeFileSync(join(directory, 'block.yaml'), stringifyYamlValue(REGISTRY_MANIFEST), 'utf8');
  writeFileSync(join(directory, 'compositions/reg-card.html'), compositionText, 'utf8');
}

/**
 * Discovers the one registry block written by {@link writeRegistryBlock}.
 *
 * @param blocksRoot - Folder holding block groups.
 * @returns The discovered registry block.
 */
function discoverRegistryBlock(blocksRoot: string) {
  const [block] = discoverBlocks({ workspaceBlocksDir: blocksRoot }, {}).blocks;
  if (block === undefined) {
    throw new Error('expected the registry test block to be discovered');
  }
  return block;
}

describe('native variables (P5.14)', () => {
  it('keeps timing data only in the runtime context', () => {
    const context = createCutwrightContext({ fps: 30, width: 1080, height: 1920 });
    expect('vars' in context).toBe(false);
    expect(Object.keys(context).sort()).toEqual([
      'camera',
      'fps',
      'frame',
      'height',
      'markers',
      'palette',
      'segments',
      'width',
      'words',
    ]);
  });

  it('renders an unmodified registry block with cue variables (VM harness unit test)', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      writeRegistryBlock(blocksRoot, REGISTRY_COMPOSITION);
      const block = discoverRegistryBlock(blocksRoot);
      // The block as installed lints clean with no Cutwright host at all.
      expect(await lintBlock(block)).toEqual([]);

      // The generator's host mount carries the cue values natively.
      const cueVariables = { title: 'Cue title', percent: 42 };
      const mount = buildBlockMount({
        compositionSrc: 'compositions/reg-card.html',
        compositionId: 'reg-card',
        startSeconds: 0,
        durationSeconds: 2,
        variables: cueVariables,
      });
      expect(mount).toContain('data-composition-src="compositions/reg-card.html"');
      const valuesMatch = /data-variable-values='([^']*)'/.exec(mount);
      expect(valuesMatch).not.toBeNull();
      const hostValues = JSON.parse(valuesMatch?.[1] ?? '{}') as Record<string, unknown>;
      expect(hostValues).toEqual(cueVariables);

      // HyperFrames layers those host values over the declared defaults;
      // the vm harness hands them back through getVariables() exactly as
      // the runtime does, with no __CUTWRIGHT__ installed at all.
      const harness = loadTimelineFromCompositionText(
        REGISTRY_COMPOSITION,
        'registry/reg-card',
        hostValues,
      );
      harness.timeline.seek(harness.timeline.duration());
      expect(harness.elementsById.get('reg-fill')?.style.width).toBe('42%');
      expect(harness.elementsById.get('reg-label')?.textContent).toBe('42%');
    });
  });

  it('fails blocks lint for a block reading the removed vars path, naming the fix', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      const legacyComposition = REGISTRY_COMPOSITION.replace(
        'const percentValue = scopedVars.percent ?? 10;',
        'const percentValue = window.__CUTWRIGHT__?.vars?.percent ?? 10;',
      );
      writeRegistryBlock(blocksRoot, legacyComposition);
      const block = discoverRegistryBlock(blocksRoot);
      const findings = await lintBlock(block);
      const varsFindings = findings.filter((item) => item.message.includes('__CUTWRIGHT__.vars'));
      expect(varsFindings.length).toBeGreaterThan(0);
      expect(varsFindings[0]?.hint).toContain('data-variable-values');
      expect(varsFindings[0]?.hint).toContain('getVariables()');
      expect(varsFindings[0]?.location?.file).toContain('reg-card.html');
    });
  });

  it('finds removed-vars reads in code only, not in comments or strings', () => {
    const text = [
      '<script>',
      '// window.__CUTWRIGHT__.vars inside a comment is prose, not a read',
      'const fromTitle = window.__CUTWRIGHT__.vars.title;',
      'const label = "window.__CUTWRIGHT__.vars inside a string";',
      "const fromPercent = window.__CUTWRIGHT__?.vars?.['percent'];",
      '</script>',
      '',
    ].join('\n');
    const uses = findCutwrightVarsUses(text);
    expect(uses.map((use) => use.line)).toEqual([3, 5]);
  });

  it('scaffolds compositions without the removed vars path', () => {
    const html = scaffoldCompositionHtml('series/counter', scaffoldBlockManifest('series/counter'));
    expect(html).not.toContain('__CUTWRIGHT__.vars');
    expect(html).toContain('data-var-text="title"');
  });

  it('maps hyperframes check findings to findings carrying the Fix line', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      writeRegistryBlock(blocksRoot, REGISTRY_COMPOSITION);
      const block = discoverRegistryBlock(blocksRoot);
      const runner: HyperframesCheckRunner = () =>
        Promise.resolve({
          status: 'ran' as const,
          ok: false,
          findings: [
            {
              severity: 'error',
              code: 'layout_overflow',
              message: 'The box overflows the frame.',
              fixHint: 'Shrink the box or move it inside the frame.',
              section: 'layout',
              file: 'index.html',
              line: 3,
            },
            {
              severity: 'warning',
              code: 'outside_safe_zone',
              message: 'Text sits in the safe zone.',
              section: 'layout',
            },
          ],
        });
      const findings = await checkBlock(block, runner);
      expect(findings).toHaveLength(2);
      expect(findings[0]?.severity).toBe('error');
      expect(findings[0]?.hint).toContain('Fix:');
      expect(findings[0]?.hint).toContain('Shrink the box');
      expect(findings[0]?.location?.line).toBe(3);
      expect(findings[1]?.severity).toBe('warning');
      expect(findings[1]?.hint.length).toBeGreaterThan(0);
    });
  });

  it('rebases relative and staged check finding files into the block folder', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      writeRegistryBlock(blocksRoot, REGISTRY_COMPOSITION);
      const block = discoverRegistryBlock(blocksRoot);
      const compositionInBlock = join(block.directory, 'compositions/reg-card.html');
      let stagedDirSeen = '';
      const runner: HyperframesCheckRunner = (stagedDir) => {
        stagedDirSeen = stagedDir;
        return Promise.resolve({
          status: 'ran' as const,
          ok: false,
          findings: [
            {
              severity: 'error',
              code: 'layout_overflow',
              message: 'Host finding.',
              file: 'index.html',
              line: 3,
            },
            {
              severity: 'error',
              code: 'layout_overflow',
              message: 'Relative composition finding.',
              file: 'compositions/reg-card.html',
              line: 5,
            },
            {
              severity: 'error',
              code: 'layout_overflow',
              message: 'Absolute staged finding.',
              file: join(stagedDir, 'compositions/reg-card.html'),
              line: 7,
            },
          ],
        });
      };
      const findings = await checkBlock(block, runner);
      expect(stagedDirSeen).not.toBe('');
      expect(findings).toHaveLength(3);
      // A finding on the generated staging host points at the
      // composition it mounts, in the block folder...
      expect(findings[0]?.location?.file).toBe(compositionInBlock);
      expect(findings[0]?.location?.line).toBe(3);
      // ...a relative composition path rebases under the block
      // folder, never as a bare path from the staging root...
      expect(findings[1]?.location?.file).toBe(compositionInBlock);
      // ...and an absolute staged path rebases the same way.
      expect(findings[2]?.location?.file).toBe(compositionInBlock);
    });
  });

  it('searches the catalog offline on the words tier unless the user opts in', async () => {
    const seenOptions: { onDevice: boolean }[] = [];
    const runner: CatalogRunner = (_query, options) => {
      seenOptions.push(options);
      return Promise.resolve({
        status: 'ran' as const,
        tier: options.onDevice ? 'on-device' : 'words',
        total: 448,
        items: [
          {
            name: 'lt-clean-bar',
            type: 'block',
            title: 'Lower Third Clean Bar',
            description: 'A clean lower third.',
            tags: ['lower-third'],
          },
        ],
      });
    };
    const wordsResult = await searchCatalog('lower third', runner);
    expect(wordsResult.ok).toBe(true);
    if (wordsResult.ok) {
      expect(wordsResult.tier).toBe('words');
      expect(wordsResult.items.map((item) => item.name)).toEqual(['lt-clean-bar']);
    }
    expect(seenOptions[0]?.onDevice).toBe(false);
    const deviceResult = await searchCatalog('lower third', runner, { onDevice: true });
    expect(deviceResult.ok).toBe(true);
    expect(seenOptions[1]?.onDevice).toBe(true);
  });

  it('adds a registry component as well as a block', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      mkdirSync(blocksRoot, { recursive: true });
      const componentAdder: RegistryAdder = (name, targetDir) => {
        const componentDir = join(targetDir, 'compositions/components');
        mkdirSync(componentDir, { recursive: true });
        writeFileSync(
          join(componentDir, `${name}.html`),
          `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Hi"}]'><body><div data-composition-id="${name}"></div></body></html>\n`,
          'utf8',
        );
        return Promise.resolve({ status: 'added' as const, installedNames: [name] });
      };
      const added = await addRegistryBlock(blocksRoot, 'camera-shake', componentAdder);
      expect(added.ok).toBe(true);
      if (added.ok) {
        expect(added.kind).toBe('component');
        expect(added.compositionRelativePath).toBe('compositions/components/camera-shake.html');
        const manifestText = readFileSync(added.manifestFile, 'utf8');
        expect(manifestText).toContain('compositions/components/camera-shake.html');
      }
    });
  });

  it('stages a dev preview host with sample variables from the manifest', async () => {
    await withTempDir(async (directory) => {
      const blocksRoot = join(directory, 'ws-blocks');
      writeRegistryBlock(blocksRoot, REGISTRY_COMPOSITION);
      const block = discoverRegistryBlock(blocksRoot);
      if (block.manifest === undefined) {
        throw new Error('expected a loaded manifest');
      }
      expect(sampleVariableValues(block.manifest)).toEqual({ title: 'Hello', percent: 10 });
      expect(manifestDurationSeconds(block.manifest)).toBe(2);
      expect(compositionIdOf(REGISTRY_COMPOSITION)).toBe('reg-card');

      const stagingDir = join(directory, 'dev-stage');
      const prepared = prepareDevPreviewStaging(block, stagingDir);
      expect(existsSync(prepared.hostFile)).toBe(true);
      const hostText = readFileSync(prepared.hostFile, 'utf8');
      expect(hostText).toContain('data-variable-values=');
      expect(hostText).toContain('compositions/reg-card.html');
      expect(existsSync(prepared.compositionFile)).toBe(true);

      let seenMode: string | undefined;
      const dev = await runBlockDev(block, 'snapshot', (mode, stagedDir) => {
        seenMode = mode;
        expect(existsSync(join(stagedDir, 'index.html'))).toBe(true);
        return Promise.resolve({ status: 'ran' as const, detail: 'snapshot written' });
      });
      expect(dev.ok).toBe(true);
      expect(seenMode).toBe('snapshot');
    });
  });

  it('settles cue variables into a real HyperFrames snapshot through a buildBlockMount host', async () => {
    // Acceptance (task P5.14): the VM-harness test above is a unit
    // test only. This test mounts the unmodified registry block
    // through the shipped `buildBlockMount` host shape and lets real
    // HyperFrames render it, so a wrong host shape (values the
    // runtime never reads back) fails here instead of passing.
    await withTempDir(async (directory) => {
      /**
       * Writes one snapshot project: the registry composition under
       * `compositions/` and a host root mounting it natively.
       *
       * @param label - Project folder name and stills folder stem.
       * @param variables - Cue values carried on the host mount.
       * @returns The project folder and its stills output folder.
       */
      const writeSnapshotProject = (
        label: string,
        variables: Record<string, unknown>,
      ): { projectDir: string; outDir: string } => {
        const projectDir = join(directory, label);
        const compositionsDir = join(projectDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, 'reg-card.html'), REGISTRY_COMPOSITION, 'utf8');
        const mount = buildBlockMount({
          compositionSrc: 'compositions/reg-card.html',
          compositionId: 'reg-card',
          startSeconds: 0,
          durationSeconds: 2,
          variables,
          trackIndex: 1,
        });
        const hostText = [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8"></head>',
          '<body>',
          `<div id="root" data-composition-id="native-host" data-start="0" data-duration="2" data-width="1080" data-height="1920" data-no-timeline>`,
          `  ${mount}`,
          '</div>',
          '</body>',
          '</html>',
          '',
        ].join('\n');
        writeFileSync(join(projectDir, 'index.html'), hostText, 'utf8');
        return { projectDir, outDir: join(directory, `${label}-stills`) };
      };

      const cueProject = writeSnapshotProject('native-cue', { title: 'Cue title', percent: 42 });
      const defaultProject = writeSnapshotProject('native-default', {
        title: 'Hello',
        percent: 10,
      });

      /**
       * Hashes the single still a snapshot run wrote.
       *
       * @param outDir - Snapshot output folder.
       * @returns The still digest and byte size.
       */
      const digestSingleStill = (outDir: string): { digest: string; bytes: number } => {
        const stills = readdirSync(outDir).filter((name) => name.endsWith('.png'));
        expect(stills).toHaveLength(1);
        const stillFile = join(outDir, stills[0] ?? '');
        const bytes = readFileSync(stillFile);
        expect(bytes.length).toBeGreaterThan(0);
        return { digest: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
      };

      // The heavy browser launch goes through the machine guards
      // (heavy lock, memory-capped runner), exactly like the other
      // real-snapshot tests in this package.
      await withHeavyProcessGuards(async (runGuarded) => {
        for (const project of [cueProject, defaultProject]) {
          const result = await runGuarded(
            'pnpm',
            [
              '--filter',
              '@cutwright/render',
              'exec',
              'hyperframes',
              'snapshot',
              project.projectDir,
              '--at',
              '1.5',
              '--no-end',
              '--keep',
              '-o',
              project.outDir,
              '--no-browser-gpu',
              '--json',
            ],
            {
              cwd: repoRoot,
              timeoutMs: 240_000,
              env: { ...process.env, PRODUCER_DISABLE_GPU: '1', HYPERFRAMES_NO_TELEMETRY: '1' },
            },
          );
          expect(result.exitCode).toBe(0);
        }
      });
      const cueStill = digestSingleStill(cueProject.outDir);
      const defaultStill = digestSingleStill(defaultProject.outDir);
      // Real HyperFrames layered the cue values over the declared
      // defaults and settled them into the frame: the cue still and
      // the default still differ, which no stub `getVariables()` in
      // a harness can prove.
      expect(cueStill.digest).not.toBe(defaultStill.digest);
    });
  }, 600_000);
});
