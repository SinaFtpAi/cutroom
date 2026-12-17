import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  BlockDevRunner,
  CatalogRunner,
  HyperframesCheckRunner,
  RegistryAdder,
} from '@cutwright/graphics';

import {
  blocksAddCommand,
  blocksCheckCommand,
  blocksDevCommand,
  blocksLintCommand,
  blocksListCommand,
  blocksNewCommand,
  blocksSearchCommand,
  createBlockDevRunner,
  createHyperframesCatalogRunner,
  createHyperframesCheckRunner,
  createHyperframesLintRunner,
  createRegistryAdder,
} from '../src/commands/blocks.js';
import type { CommandContext } from '../src/index.js';
import { runCli } from '../src/index.js';

import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  repoRoot,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Builds a command context inside one fixture workspace.
 *
 * @param cwd - Fixture workspace folder.
 * @param repoRootOverride - Checkout root override for built-in blocks.
 * @returns The context the blocks commands run against.
 */
function blocksContext(cwd: string, repoRootOverride?: string): CommandContext {
  return {
    cwd,
    env: {},
    repoRoot: repoRootOverride ?? repoRoot,
  };
}

/** A minimal valid block composition using only the `title` variable. */
const TITLE_COMPOSITION = [
  '<!doctype html>',
  `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Hello"}]'>`,
  '<body>',
  '<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
  '<div id="title" class="clip" data-start="0" data-duration="2" data-track-index="1" data-var-text="title">Hello</div>',
  '</div>',
  '</body>',
  '</html>',
  '',
].join('\n');

/**
 * Writes one valid `series/counter` block into a fixture workspace.
 *
 * @param workspaceDir - Fixture workspace folder.
 */
function writeCounterBlock(workspaceDir: string): void {
  writeTextFile(
    join(workspaceDir, 'blocks/series/counter/block.yaml'),
    [
      'version: 1',
      'name: series/counter',
      'description: Counts from one number to another.',
      'layer: [back, front]',
      'duration: {min_s: 0.6, default: until_segment_end}',
      'variables:',
      '  - id: title',
      '    type: string',
      '    default: Hello',
      '  - id: from',
      '    type: number',
      '    default: 0',
      'composition: index.html',
      '',
    ].join('\n'),
  );
  writeTextFile(
    join(workspaceDir, 'blocks/series/counter/index.html'),
    TITLE_COMPOSITION.replace('</div>\n</body>', '<p data-var-text="from">0</p>\n</div>\n</body>'),
  );
}

describe('cutwright blocks list', () => {
  it('lists workspace blocks with name, description, layers, and variables', () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const outcome = blocksListCommand(blocksContext(fixtureDir));
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks list result');
      const allBlocks = asArray(result.blocks, 'blocks').map((entry) => asRecord(entry, 'block'));
      // Built-in starter blocks from the checkout list beside the workspace
      // block, so filter to the workspace source this test pins.
      const blocks = allBlocks.filter((block) => block.source === 'workspace');
      expect(blocks).toHaveLength(1);
      const [counter] = blocks;
      expect(counter?.name).toBe('series/counter');
      expect(counter?.description).toBe('Counts from one number to another.');
      expect(asArray(counter?.layers, 'layers')).toEqual(['back', 'front']);
      expect(asArray(counter?.variables, 'variables')).toHaveLength(2);
      expect(counter?.source).toBe('workspace');
      expect(outcome.humanLines?.join('\n')).toContain('series/counter');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('includes built-in blocks from the checkout root', () => {
    const fixtureDir = makeTempDir();
    const builtinRoot = makeTempDir('cutwright-builtin-');
    try {
      writeWorkspaceFixture(fixtureDir);
      writeTextFile(
        join(builtinRoot, 'blocks/captions/band/block.yaml'),
        [
          'version: 1',
          'name: captions/band',
          'description: Band captions.',
          'layer: [front]',
          'duration: {min_s: 0.6, default: 2}',
          'variables:',
          '  - id: title',
          '    type: string',
          '    default: Hello',
          'composition: index.html',
          '',
        ].join('\n'),
      );
      writeTextFile(join(builtinRoot, 'blocks/captions/band/index.html'), TITLE_COMPOSITION);
      const outcome = blocksListCommand(blocksContext(fixtureDir, builtinRoot));
      expect(outcome.findings).toEqual([]);
      const blocks = asArray(asRecord(outcome.result, 'result').blocks, 'blocks').map((entry) =>
        asRecord(entry, 'block'),
      );
      expect(blocks.map((block) => block.name)).toEqual(['captions/band']);
      expect(blocks[0]?.source).toBe('builtin');
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(builtinRoot);
    }
  });

  it('answers through the CLI envelope and exit code', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['blocks', 'list', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('blocks list');
      expect(envelope.ok).toBe(true);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a broken manifest instead of hiding it', () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeTextFile(
        join(fixtureDir, 'blocks/series/counter/block.yaml'),
        'version: 1\nbogus: true\n',
      );
      writeTextFile(join(fixtureDir, 'blocks/series/counter/index.html'), TITLE_COMPOSITION);
      const outcome = blocksListCommand(blocksContext(fixtureDir));
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E1101');
      // The broken workspace block stays unlisted; built-in starter blocks
      // from the checkout still list beside it.
      const blocks = asArray(asRecord(outcome.result, 'result').blocks, 'blocks').map((entry) =>
        asRecord(entry, 'block'),
      );
      expect(blocks.filter((block) => block.source === 'workspace')).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright blocks new', () => {
  it('scaffolds a block inside the workspace blocks folder', () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const outcome = blocksNewCommand({ name: 'series/counter' }, blocksContext(fixtureDir));
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks new result');
      expect(result.name).toBe('series/counter');
      expect(pathExists(String(result.manifest))).toBe(true);
      expect(pathExists(String(result.composition))).toBe(true);
      expect(readTextFile(String(result.manifest))).toContain('name: series/counter');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('rejects an invalid block name with a usage finding', () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const outcome = blocksNewCommand({ name: '../escape' }, blocksContext(fixtureDir));
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E8001']);
      expect(outcome.findings[0]?.hint).toContain('<group>/<name>');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a second scaffold over an existing block', () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      expect(blocksNewCommand({ name: 'counter' }, blocksContext(fixtureDir)).findings).toEqual([]);
      const second = blocksNewCommand({ name: 'counter' }, blocksContext(fixtureDir));
      expect(second.findings.map((item) => item.code)).toEqual(['CR-E1104']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('requires a workspace', () => {
    const fixtureDir = makeTempDir();
    try {
      const outcome = blocksNewCommand({ name: 'counter' }, blocksContext(fixtureDir));
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E8002');
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright blocks lint', () => {
  it('passes a scaffolded block through the real CLI including hyperframes lint', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const newCaptured = captureCli({ cwd: fixtureDir });
      expect(await runCli(['blocks', 'new', 'series/counter', '--json'], newCaptured.io)).toBe(0);
      const lintCaptured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['blocks', 'lint', '--json'], lintCaptured.io);
      const envelope = parseEnvelopeJson(lintCaptured.stdoutText());
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.command).toBe('blocks lint');
      expect(envelope.findings).toEqual([]);
      const result = asRecord(envelope.result, 'blocks lint result');
      // Exact pin (P5.11 review finding 8): this test is the one place the
      // real hyperframes lint runner covers the shipped starter set, so it
      // pins the exact checked set rather than a lower bound. The twenty
      // P5.11 names are pinned in the graphics starter-blocks test; P5.15
      // adds the reusable map block beside them.
      const starterNames = [
        'starter/bar-chart',
        'starter/callout-card',
        'starter/chapter-title',
        'starter/checklist-card',
        'starter/comment-bubble',
        'starter/compare-card',
        'starter/donut-chart',
        'starter/logo-reveal',
        'starter/lt-accent-rule',
        'starter/lt-clean-bar',
        'starter/lt-dark-card',
        'starter/lt-kicker-name',
        'starter/map-route',
        'starter/poll-card',
        'starter/progress-bar',
        'starter/question-card',
        'starter/quote-card',
        'starter/stat-counter',
        'starter/steps-row',
        'starter/subscribe-cta',
        'starter/trend-card',
      ];
      // The checkout also ships the P3.06 story caption block, the P5.06
      // series band caption block, the five P5.05 caption styles, the
      // P5.10 transition blocks, and the P6.07 cover block, which the real
      // lint covers here too.
      const captionStyleNames = [
        'captions/band',
        'captions/bold-stack',
        'captions/highlight',
        'captions/karaoke-box',
        'captions/minimal',
        'captions/pop',
      ];
      const transitionNames = [
        'transitions/blur',
        'transitions/cut',
        'transitions/fade',
        'transitions/shader-wipe',
        'transitions/slide',
        'transitions/wipe',
        'transitions/zoom',
      ];
      const seriesPropNames = [
        'series/3d-bar',
        'series/3d-box',
        'series/3d-card',
        'series/3d-cylinder',
        'series/3d-grid',
        'series/3d-prop',
        'series/3d-ram',
        'series/3d-scatter',
        'series/bar-compare',
        'series/browser',
        'series/check',
        'series/chip',
        'series/counter',
        'series/cross',
        'series/db',
        'series/flow',
        'series/gear',
        'series/magnifier',
        'series/page-glyph',
        'series/panel',
        'series/paper-sheet',
        'series/server',
        'series/spark',
        'series/stream',
        'series/user',
      ];
      const expectedBlocks = [
        ...new Set([
          'captions/story',
          'covers/title',
          ...captionStyleNames,
          ...starterNames,
          ...transitionNames,
          ...seriesPropNames,
          'series/counter',
        ]),
      ].sort();
      expect(result.blocksChecked).toBe(expectedBlocks.length);
      expect(asArray(result.blocks, 'blocks')).toEqual(expectedBlocks);
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 120_000);

  it('gives precise findings for a broken manifest and a variable mismatch', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeTextFile(
        join(fixtureDir, 'blocks/series/counter/block.yaml'),
        [
          'version: 1',
          'name: series/counter',
          'description: Counts.',
          'layer: [front]',
          'duration: {min_s: 0.6, default: 2}',
          'variables: []',
          'composition: index.html',
          'unknown_key: true',
          '',
        ].join('\n'),
      );
      writeTextFile(join(fixtureDir, 'blocks/series/counter/index.html'), TITLE_COMPOSITION);
      const outcome = await blocksLintCommand(blocksContext(fixtureDir), () =>
        Promise.resolve({
          status: 'ran',
          ok: true,
          findings: [],
        }),
      );
      const codes = outcome.findings.map((item) => item.code);
      expect(codes).toContain('CR-E1101');
      // The composition binds `title` but the manifest declares nothing;
      // the schema failure stops composition checks, so assert the schema
      // finding carries the exact key path instead.
      const unknownKey = outcome.findings.find((item) => item.code === 'CR-E1101');
      expect(unknownKey?.location?.keyPath).toBe('unknown_key');
      expect(unknownKey?.location?.file?.endsWith('block.yaml')).toBe(true);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports composition variables the manifest does not declare', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      // Remove the `from` variable from the manifest while the
      // composition still binds it.
      const manifestPath = join(fixtureDir, 'blocks/series/counter/block.yaml');
      writeFileSync(
        manifestPath,
        readTextFile(manifestPath).replace('  - id: from\n    type: number\n    default: 0\n', ''),
        'utf8',
      );
      const outcome = await blocksLintCommand(blocksContext(fixtureDir), () =>
        Promise.resolve({
          status: 'ran',
          ok: true,
          findings: [],
        }),
      );
      const mismatch = outcome.findings.find((item) => item.message.includes("variable 'from'"));
      expect(mismatch?.code).toBe('CR-E1104');
      expect(mismatch?.location?.file?.endsWith('index.html')).toBe(true);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('maps a failing hyperframes runner onto a process finding', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const outcome = await blocksLintCommand(blocksContext(fixtureDir), () =>
        Promise.resolve({
          status: 'failed',
          detail: 'pnpm is not available',
        }),
      );
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E2001');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports the real hyperframes runner as failed when the checkout has no render package', async () => {
    const fixtureDir = makeTempDir();
    try {
      const runner = createHyperframesLintRunner(blocksContext(fixtureDir, fixtureDir));
      const outcome = await runner(join(fixtureDir, 'index.html'));
      expect(outcome.status).toBe('failed');
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 60_000);
});

describe('cutwright blocks add', () => {
  it('wraps a registry install and generates the block manifest', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const adder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(
          join(compositionsDir, `${name}.html`),
          TITLE_COMPOSITION.replace('data-composition-id="main"', 'data-composition-id="lt"'),
          'utf8',
        );
        return Promise.resolve({ status: 'added' });
      };
      const outcome = await blocksAddCommand(
        { name: 'lt-clean-bar' },
        blocksContext(fixtureDir),
        adder,
      );
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks add result');
      expect(result.name).toBe('registry/lt-clean-bar');
      expect(result.kind).toBe('block');
      expect(result.composition).toBe('compositions/lt-clean-bar.html');
      expect(pathExists(String(result.manifest))).toBe(true);
      expect(readTextFile(String(result.manifest))).toContain(
        'composition: compositions/lt-clean-bar.html',
      );
      expect(outcome.humanLines?.join('\n')).toContain('complete');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports the installed kind for a registry component', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const componentAdder: RegistryAdder = (name, targetDir) => {
        const componentsDir = join(targetDir, 'compositions/components');
        mkdirSync(componentsDir, { recursive: true });
        writeFileSync(
          join(componentsDir, `${name}.html`),
          TITLE_COMPOSITION.replace('data-composition-id="main"', 'data-composition-id="shake"'),
          'utf8',
        );
        return Promise.resolve({ status: 'added', installedNames: [name] });
      };
      const outcome = await blocksAddCommand(
        { name: 'camera-shake' },
        blocksContext(fixtureDir),
        componentAdder,
      );
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks add component result');
      expect(result.kind).toBe('component');
      expect(result.composition).toBe('compositions/components/camera-shake.html');
      expect(outcome.humanLines?.join('\n')).toContain('Added registry component');
      expect(outcome.humanLines?.join('\n')).not.toContain('Added registry block');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an adder failure and leaves no partial block behind', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const outcome = await blocksAddCommand(
        { name: 'lt-clean-bar' },
        blocksContext(fixtureDir),
        () =>
          Promise.resolve({
            status: 'failed',
            detail: 'network is down',
          }),
      );
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E2001']);
      expect(existsSync(join(fixtureDir, 'blocks/registry/lt-clean-bar'))).toBe(false);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('rejects a registry name that is not one slug', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const outcome = await blocksAddCommand(
        { name: 'group/name' },
        blocksContext(fixtureDir),
        () => Promise.resolve({ status: 'added' }),
      );
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E8001']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports the real registry adder as failed outside a Cutwright checkout', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const adder = createRegistryAdder(blocksContext(fixtureDir, fixtureDir));
      const outcome = await adder('lt-clean-bar', join(fixtureDir, 'blocks/registry/lt-clean-bar'));
      expect(outcome.status).toBe('failed');
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 60_000);
});

describe('hyperframes process wrappers', () => {
  /**
   * Writes a fake `pnpm` executable whose behaviour the test controls,
   * then returns a context whose PATH finds it first, so the real
   * runner parsing runs against canned HyperFrames output offline.
   *
   * @param fixtureDir - Fixture workspace folder.
   * @param scriptBody - Shell body of the fake `pnpm`.
   * @returns A command context pointing PATH at the fake.
   */
  function contextWithFakePnpm(fixtureDir: string, scriptBody: string): CommandContext {
    const binDir = join(fixtureDir, 'fake-bin');
    mkdirSync(binDir, { recursive: true });
    const pnpmPath = join(binDir, 'pnpm');
    writeFileSync(pnpmPath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
    chmodSync(pnpmPath, 0o755);
    return {
      cwd: fixtureDir,
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      repoRoot,
    };
  }

  it('maps hyperframes JSON findings from the real runner onto block findings', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const context = contextWithFakePnpm(
        fixtureDir,
        `printf '%s' '{"ok":false,"findings":[{"severity":"error","code":"some_rule","message":"Bad thing.","fixHint":"Fix it now.","line":2,"column":3}]}'\nexit 1`,
      );
      const outcome = await blocksLintCommand(context);
      const mapped = outcome.findings.find((item) => item.message.includes('[some_rule]'));
      expect(mapped?.code).toBe('CR-E1104');
      expect(mapped?.hint).toBe('Fix it now.');
      expect(mapped?.location?.line).toBe(2);
      expect(mapped?.location?.column).toBe(3);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('surfaces the runtime error object hyperframes lint prints on stdout', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const context = contextWithFakePnpm(
        fixtureDir,
        `printf '%s' '{"ok":false,"error":{"code":"runtime_error","message":"Chromium failed to launch"},"findings":[]}'\nexit 1`,
      );
      const outcome = await blocksLintCommand(context);
      const runtimeFinding = outcome.findings.find((item) => item.code === 'CR-E2001');
      expect(runtimeFinding?.message).toContain('Chromium failed to launch');
      expect(outcome.findings.map((item) => item.message).join('\n')).not.toContain(
        'without reporting a finding',
      );
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('maps a hanging hyperframes lint onto the timeout finding code', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const context = contextWithFakePnpm(fixtureDir, 'sleep 5');
      const runner = createHyperframesLintRunner(context, { timeoutMs: 150 });
      const outcome = await blocksLintCommand(context, runner);
      const timeoutFinding = outcome.findings.find((item) => item.code === 'CR-E2002');
      expect(timeoutFinding?.message).toContain('timed out');
      expect(timeoutFinding?.message).toContain('150 ms');
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 15_000);

  it('caps the hyperframes child memory and preserves the memory finding', async () => {
    // Regression (finding 9): the HyperFrames subprocess ran with no
    // memory cap, so the child and its descendants could exhaust
    // machine memory before the timeout fired. The runner must wrap
    // the child in Cutwright's capped command (here forced to prlimit
    // so the wrapper is observable) and map a cap kill onto the
    // typed memory finding, while the timeout path above keeps its
    // own CR-E2002 mapping.
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const capEvidenceFile = join(fixtureDir, 'cap-limits.txt');
      const context = contextWithFakePnpm(
        fixtureDir,
        `grep 'Max address space' /proc/self/limits > ${capEvidenceFile}\npython3 -c "bytearray(512 * 1024 * 1024)"`,
      );
      const runner = createHyperframesLintRunner(context, {
        memoryMb: 64,
        memoryCapProbes: {
          systemdRunScopeWorks: () => Promise.resolve(false),
          prlimitWorks: () => Promise.resolve(true),
        },
      });
      const outcome = await blocksLintCommand(context, runner);
      const memoryFinding = outcome.findings.find((item) => item.code === 'CR-E9101');
      expect(memoryFinding?.message).toContain('memory cap');
      expect(readTextFile(capEvidenceFile)).toMatch(
        /Max address space\s+67108864\s+67108864\s+bytes/,
      );
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 15_000);

  it('reports non-JSON hyperframes output as a runner failure', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const context = contextWithFakePnpm(fixtureDir, `printf 'not json at all\\n' >&2\nexit 1`);
      const outcome = await blocksLintCommand(context);
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E2001');
      expect(outcome.findings.map((item) => item.message).join('\n')).toContain('no JSON output');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a failing real registry adder with its stderr tail', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      // The fake pnpm refuses to run unless the adder created the
      // project folder first, pinning the real CLI's --dir contract.
      const context = contextWithFakePnpm(
        fixtureDir,
        `[ -d "$8" ] || { printf 'missing target dir\\n' >&2; exit 9; }\nprintf 'registry unreachable\\n' >&2\nexit 3`,
      );
      const outcome = await blocksAddCommand({ name: 'lt-clean-bar' }, context);
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E2001']);
      expect(outcome.findings[0]?.message).toContain('registry unreachable');
      expect(existsSync(join(fixtureDir, 'blocks/registry/lt-clean-bar'))).toBe(false);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('flags a hanging registry adder as timed out', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const context = contextWithFakePnpm(fixtureDir, 'sleep 5');
      const adder = createRegistryAdder(context, { timeoutMs: 150 });
      const outcome = await adder('lt-clean-bar', join(fixtureDir, 'blocks/registry/lt-clean-bar'));
      expect(outcome.status).toBe('failed');
      if (outcome.status === 'failed') {
        expect(outcome.timedOut).toBe(true);
        expect(outcome.detail).toContain('timed out');
        expect(outcome.detail).toContain('150 ms');
      }
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 15_000);

  it('refuses a tag install reported in the hyperframes add JSON', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const context = contextWithFakePnpm(
        fixtureDir,
        `printf '%s' '{"ok":true,"tag":"effects","installed":["comp-a","comp-b"],"warnings":[],"errors":[]}'\nexit 0`,
      );
      const outcome = await blocksAddCommand({ name: 'effects' }, context);
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E1104']);
      expect(outcome.findings[0]?.message).toContain('several blocks');
      expect(existsSync(join(fixtureDir, 'blocks/registry/effects'))).toBe(false);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('surfaces the JSON error message hyperframes prints on stdout', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const context = contextWithFakePnpm(
        fixtureDir,
        `printf '%s' '{"ok":false,"error":{"code":"runtime_error","message":"Project folder not found: somewhere"}}'\nexit 1`,
      );
      const outcome = await blocksAddCommand({ name: 'lt-clean-bar' }, context);
      expect(outcome.findings[0]?.message).toContain('Project folder not found');
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright blocks search (P5.14)', () => {
  it('searches on the offline words tier unless the user opts into on-device', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const seenOnDevice: boolean[] = [];
      const runner: CatalogRunner = (_query, options) => {
        seenOnDevice.push(options.onDevice);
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
      const wordsOutcome = await blocksSearchCommand(
        { query: 'lower third' },
        blocksContext(fixtureDir),
        runner,
      );
      expect(wordsOutcome.findings).toEqual([]);
      expect(wordsOutcome.humanLines?.join('\n')).toContain('words tier');
      expect(wordsOutcome.humanLines?.join('\n')).toContain('lt-clean-bar');
      const result = asRecord(wordsOutcome.result, 'blocks search result');
      expect(result.tier).toBe('words');
      expect(result.total).toBe(448);
      const deviceOutcome = await blocksSearchCommand(
        { query: 'lower third', onDevice: true },
        blocksContext(fixtureDir),
        runner,
      );
      expect(deviceOutcome.findings).toEqual([]);
      expect(seenOnDevice).toEqual([false, true]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('parses the real catalog runner JSON and keeps telemetry off', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const binDir = join(fixtureDir, 'fake-bin');
      mkdirSync(binDir, { recursive: true });
      const evidenceFile = join(fixtureDir, 'catalog-args.txt');
      const pnpmPath = join(binDir, 'pnpm');
      writeFileSync(
        pnpmPath,
        [
          '#!/bin/sh',
          `printf '%s\\n%s\\n' "$*" "$HYPERFRAMES_NO_TELEMETRY" > ${evidenceFile}`,
          `printf '%s' '{"query":"lower third","tier":"words","total":448,"results":[{"name":"lt-clean-bar","type":"block","title":"Lower Third Clean Bar","description":"A clean lower third.","tags":["lower-third"]}]}'`,
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(pnpmPath, 0o755);
      const context: CommandContext = {
        cwd: fixtureDir,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
        repoRoot,
      };
      const runner = createHyperframesCatalogRunner(context);
      const outcome = await runner('lower third', { onDevice: false });
      expect(outcome.status).toBe('ran');
      if (outcome.status === 'ran') {
        expect(outcome.tier).toBe('words');
        expect(outcome.total).toBe(448);
        expect(outcome.items.map((item) => item.name)).toEqual(['lt-clean-bar']);
        expect(outcome.items[0]?.title).toBe('Lower Third Clean Bar');
      }
      const evidence = readTextFile(evidenceFile);
      expect(evidence).toContain('catalog --query lower third --json');
      expect(evidence).not.toContain('--on-device');
      expect(evidence).toContain('\n1');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('answers an empty query with a usage finding instead of calling the runner', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      let calls = 0;
      const runner: CatalogRunner = () => {
        calls += 1;
        return Promise.resolve({ status: 'ran', tier: 'words', items: [] });
      };
      const outcome = await blocksSearchCommand({ query: '  ' }, blocksContext(fixtureDir), runner);
      expect(calls).toBe(0);
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E1104']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright blocks check (P5.14)', () => {
  it('maps hyperframes check findings onto findings carrying the Fix line', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const runner: HyperframesCheckRunner = () =>
        Promise.resolve({
          status: 'ran',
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
      const outcome = await blocksCheckCommand(
        { name: 'series/counter' },
        blocksContext(fixtureDir),
        runner,
      );
      expect(outcome.findings).toHaveLength(2);
      // The CLI sorts findings, so look each mapped finding up by its
      // rule code rather than by position.
      const overflowFinding = outcome.findings.find((item) =>
        item.message.includes('layout_overflow'),
      );
      expect(overflowFinding?.severity).toBe('error');
      expect(overflowFinding?.hint).toContain('Fix:');
      expect(overflowFinding?.hint).toContain('Shrink the box');
      expect(overflowFinding?.location?.line).toBe(3);
      const safeZoneFinding = outcome.findings.find((item) =>
        item.message.includes('outside_safe_zone'),
      );
      expect(safeZoneFinding?.severity).toBe('warning');
      expect(safeZoneFinding?.hint.length).toBeGreaterThan(0);
      const result = asRecord(outcome.result, 'blocks check result');
      expect(result.blocksChecked).toBe(1);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses an unknown block name before any check runs', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      let calls = 0;
      const runner: HyperframesCheckRunner = () => {
        calls += 1;
        return Promise.resolve({ status: 'ran', ok: true, findings: [] });
      };
      const outcome = await blocksCheckCommand(
        { name: 'series/missing' },
        blocksContext(fixtureDir),
        runner,
      );
      expect(calls).toBe(0);
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E1104']);
      expect(outcome.findings[0]?.message).toContain('series/missing');
      expect(outcome.findings[0]?.hint).toContain('cutwright blocks list');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('suggests the nearest block name for a near miss in blocks check', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const outcome = await blocksCheckCommand(
        { name: 'series/countr' },
        blocksContext(fixtureDir),
        () => Promise.resolve({ status: 'ran', ok: true, findings: [] }),
      );
      expect(outcome.findings[0]?.hint).toContain("Did you mean 'series/counter'?");
      expect(outcome.findings[0]?.data?.suggestions).toContain('series/counter');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('flattens per-section findings from the real check runner JSON', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const binDir = join(fixtureDir, 'fake-bin');
      mkdirSync(binDir, { recursive: true });
      const pnpmPath = join(binDir, 'pnpm');
      writeFileSync(
        pnpmPath,
        [
          '#!/bin/sh',
          `printf '%s' '{"ok":false,"lint":{"findings":[]},"layout":{"findings":[{"severity":"error","code":"layout_overflow","message":"The box overflows.","fixHint":"Shrink the box.","sourceFile":"index.html"}]}}'`,
          'exit 1',
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(pnpmPath, 0o755);
      const context: CommandContext = {
        cwd: fixtureDir,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
        repoRoot,
      };
      const runner = createHyperframesCheckRunner(context);
      const outcome = await blocksCheckCommand({ name: 'series/counter' }, context, runner);
      const overflowFinding = outcome.findings.find((item) =>
        item.message.includes('layout_overflow'),
      );
      expect(overflowFinding?.severity).toBe('error');
      expect(overflowFinding?.hint).toContain('Fix: Shrink the box.');
      expect(overflowFinding?.data?.section).toBe('layout');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('answers through the CLI envelope for an unknown block', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['blocks', 'check', 'series/missing', '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('blocks check');
      expect(exitCode).not.toBe(0);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1104');
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright blocks dev (P5.14)', () => {
  it('previews one staged block and reports the staging folder', async () => {
    const fixtureDir = makeTempDir();
    let stagingDir: string | undefined;
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      let seenMode: string | undefined;
      const runner: BlockDevRunner = (mode, stagedDir) => {
        seenMode = mode;
        expect(existsSync(join(stagedDir, 'index.html'))).toBe(true);
        return Promise.resolve({ status: 'ran', detail: 'preview started' });
      };
      const outcome = await blocksDevCommand(
        { name: 'series/counter' },
        blocksContext(fixtureDir),
        runner,
      );
      expect(outcome.findings).toEqual([]);
      expect(seenMode).toBe('preview');
      const result = asRecord(outcome.result, 'blocks dev result');
      expect(result.mode).toBe('preview');
      stagingDir = String(result.stagingDir);
      expect(existsSync(stagingDir)).toBe(true);
      expect(outcome.humanLines?.join('\n')).toContain('Staging folder:');
      expect(outcome.humanLines?.join('\n')).toContain('preview started');
      expect(outcome.humanLines?.join('\n')).toContain('--stop');
    } finally {
      removeTempDir(fixtureDir);
      if (stagingDir !== undefined) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  });

  it('refuses --snapshot together with --keyframes before staging anything', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      let calls = 0;
      const runner: BlockDevRunner = () => {
        calls += 1;
        return Promise.resolve({ status: 'ran', detail: 'unreachable' });
      };
      const outcome = await blocksDevCommand(
        { name: 'series/counter', snapshot: true, keyframes: true },
        blocksContext(fixtureDir),
        runner,
      );
      expect(calls).toBe(0);
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E1104']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses an unknown block name', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const outcome = await blocksDevCommand(
        { name: 'series/missing' },
        blocksContext(fixtureDir),
        () => Promise.resolve({ status: 'ran', detail: 'unreachable' }),
      );
      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E1104']);
      expect(outcome.findings[0]?.message).toContain('series/missing');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('suggests the nearest block name for a near miss in blocks dev', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const outcome = await blocksDevCommand(
        { name: 'series/countr' },
        blocksContext(fixtureDir),
        () => Promise.resolve({ status: 'ran', detail: 'unreachable' }),
      );
      expect(outcome.findings[0]?.hint).toContain("Did you mean 'series/counter'?");
      expect(outcome.findings[0]?.data?.suggestions).toContain('series/counter');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  /**
   * Writes a fake `pnpm` that records its arguments and telemetry
   * switch, then prints the given HyperFrames stdout, so the real
   * dev runner's argument and output parsing runs against canned
   * pinned-CLI output offline (the catalog/check runner pattern).
   *
   * @param fixtureDir - Fixture workspace folder.
   * @param stdoutPayload - JSON the fake HyperFrames prints.
   * @returns The context and evidence file the fake writes.
   */
  function devContextWithFakePnpm(fixtureDir: string, stdoutPayload: string) {
    const binDir = join(fixtureDir, 'fake-bin');
    mkdirSync(binDir, { recursive: true });
    const evidenceFile = join(fixtureDir, 'dev-args.txt');
    const pnpmPath = join(binDir, 'pnpm');
    writeFileSync(
      pnpmPath,
      [
        '#!/bin/sh',
        `printf '%s\\n%s\\n' "$*" "$HYPERFRAMES_NO_TELEMETRY" > ${evidenceFile}`,
        `printf '%s' '${stdoutPayload}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(pnpmPath, 0o755);
    const context: CommandContext = {
      cwd: fixtureDir,
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      repoRoot,
    };
    return { context, evidenceFile };
  }

  it('surfaces the printed Studio URL from the real preview runner', async () => {
    const fixtureDir = makeTempDir();
    let stagingDir: string | undefined;
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const studioUrl = 'http://127.0.0.1:3002/#project/cutwright-blocks-dev-smoke';
      const { context, evidenceFile } = devContextWithFakePnpm(
        fixtureDir,
        `{"schemaVersion":1,"operation":"start","ok":true,"result":{"state":"started","mode":"background","serverUrl":"http://127.0.0.1:3002","studioUrl":"${studioUrl}","browserOpened":false}}`,
      );
      const outcome = await blocksDevCommand(
        { name: 'series/counter' },
        context,
        createBlockDevRunner(context),
      );
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks dev preview result');
      expect(result.previewUrl).toBe(studioUrl);
      const previewHuman = outcome.humanLines?.join('\n') ?? '';
      expect(previewHuman).toContain(studioUrl);
      expect(previewHuman).toContain(`staging folder at ${String(result.stagingDir)}`);
      expect(previewHuman).not.toContain('staged project');
      expect(previewHuman).not.toContain('project at');
      stagingDir = String(result.stagingDir);
      const stopLine = outcome.humanLines?.find((line) => line.includes('--stop')) ?? '';
      expect(stopLine).toContain('hyperframes preview');
      expect(stopLine).toContain(stagingDir);
      const evidence = readTextFile(evidenceFile);
      expect(evidence).toContain('preview');
      expect(evidence).toContain('--background');
      expect(evidence).toContain('--no-open');
      expect(evidence).toContain('--json');
      expect(evidence).toContain('\n1');
    } finally {
      removeTempDir(fixtureDir);
      if (stagingDir !== undefined) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  });

  it('carries the parsed keyframes payload through the real dev runner', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeCounterBlock(fixtureDir);
      const { context, evidenceFile } = devContextWithFakePnpm(
        fixtureDir,
        `{"project":"smoke","runtime":"all","compositions":[{"composition":"index.html","source":"index.html","tweens":[{"target":"#title","start":0,"duration":1}],"traces":[],"cssKeyframes":[{"name":"pulse"}],"anime":[]}],"_meta":{"version":"0.10.42"}}`,
      );
      const outcome = await blocksDevCommand(
        { name: 'series/counter', keyframes: true },
        context,
        createBlockDevRunner(context),
      );
      expect(outcome.findings).toEqual([]);
      const result = asRecord(outcome.result, 'blocks dev keyframes result');
      const keyframes = asRecord(result.keyframes, 'blocks dev keyframes payload');
      const compositions = asArray(keyframes.compositions, 'keyframes compositions');
      const first = asRecord(compositions[0], 'keyframes composition');
      expect(asArray(first.tweens, 'keyframes tweens')).toHaveLength(1);
      expect(asArray(first.cssKeyframes, 'keyframes cssKeyframes')).toHaveLength(1);
      const human = outcome.humanLines?.join('\n') ?? '';
      expect(human).toContain('index.html');
      expect(human).toContain('1 tweens');
      expect(human).toContain(`staged folder at ${String(result.stagingDir)}`);
      expect(human).not.toContain('staged project');
      expect(human).not.toContain('project at');
      const evidence = readTextFile(evidenceFile);
      expect(evidence).toContain('keyframes');
      expect(evidence).toContain('--json');
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});
