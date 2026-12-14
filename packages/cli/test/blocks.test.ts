import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RegistryAdder } from '@cutroom/graphics';

import {
  blocksAddCommand,
  blocksLintCommand,
  blocksListCommand,
  blocksNewCommand,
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

describe('cutroom blocks list', () => {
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
    const builtinRoot = makeTempDir('cutroom-builtin-');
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

describe('cutroom blocks new', () => {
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

describe('cutroom blocks lint', () => {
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
      // pins the exact checked set rather than a lower bound. The same
      // twenty names are pinned in the graphics starter-blocks test.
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
        'starter/poll-card',
        'starter/progress-bar',
        'starter/question-card',
        'starter/quote-card',
        'starter/stat-counter',
        'starter/steps-row',
        'starter/subscribe-cta',
        'starter/trend-card',
      ];
      // The checkout also ships the P3.06 story caption block and the
      // P6.07 cover block, which the real lint covers here too.
      const builtInNames = ['captions/story', 'covers/title', ...starterNames];
      expect(result.blocksChecked).toBe(builtInNames.length + 1);
      expect(asArray(result.blocks, 'blocks')).toEqual([...builtInNames, 'series/counter'].sort());
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 60_000);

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

describe('cutroom blocks add', () => {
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

  it('reports the real registry adder as failed outside a Cutroom checkout', async () => {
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
    // the child in Cutroom's capped command (here forced to prlimit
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
