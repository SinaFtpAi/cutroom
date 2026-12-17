import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { agentChildEnvironment, createSpawnRunner } from '../src/runner.js';
import type { CommandRunner } from '../src/runner.js';

/**
 * Runs one runner call expected to refuse and reads its finding code.
 *
 * @param runner - Spawn runner under test.
 * @param cwd - Folder the child would run in.
 * @returns The refusal finding code.
 */
async function refusalCode(runner: CommandRunner, cwd: string): Promise<string> {
  try {
    await runner(['schema', 'edit'], { cwd });
    return expect.unreachable('the runner call must refuse');
  } catch (error) {
    expect(error).toBeInstanceOf(CutwrightError);
    return (error as CutwrightError).finding.code;
  }
}

describe('@cutwright/mcp spawn runner', () => {
  it('refuses with CR-E8104 when the CLI entry prints no JSON envelope', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-runner-'));
    try {
      // An empty root: node cannot find the CLI entry, prints its error
      // to stderr and exits without any stdout envelope.
      const runner = createSpawnRunner({ repoRoot: scratchDir });
      expect(await refusalCode(runner, scratchDir)).toBe('CR-E8104');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses with CR-E8104 when the CLI prints a non-envelope value', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-runner-'));
    try {
      const binDir = join(scratchDir, 'packages', 'cli', 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'cutwright'), 'process.stdout.write(\'{"hello":"world"}\\n\');\n');
      const runner = createSpawnRunner({ repoRoot: scratchDir });
      expect(await refusalCode(runner, scratchDir)).toBe('CR-E8104');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('picks only allowlisted names into the agent child environment', () => {
    expect(
      agentChildEnvironment({
        PATH: '/usr/bin',
        CUTWRIGHT_FIXTURES: '/srv/fixtures',
        CUTWRIGHT_TEST_SECRET: 'do-not-leak',
        AWS_SECRET_ACCESS_KEY: 'do-not-leak-either',
        LANG: 'en_US.UTF-8',
        UNSET_NAME: undefined,
      }),
    ).toEqual({
      PATH: '/usr/bin',
      CUTWRIGHT_FIXTURES: '/srv/fixtures',
      LANG: 'en_US.UTF-8',
    });
  });

  it('never passes an inherited secret value to the CLI child', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-runner-env-'));
    try {
      const binDir = join(scratchDir, 'packages', 'cli', 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'cutwright'),
        [
          'process.stdout.write(JSON.stringify({',
          '  ok: true, command: "schema", version: "0.1.0", durationMs: 0,',
          '  result: {',
          '    secretPresent: typeof process.env.CUTWRIGHT_TEST_SECRET,',
          '    fixturesPresent: typeof process.env.CUTWRIGHT_FIXTURES,',
          '    pathPresent: typeof process.env.PATH,',
          '  },',
          '  findings: [],',
          '}));',
          '',
        ].join('\n'),
      );
      const runner = createSpawnRunner({
        repoRoot: scratchDir,
        env: {
          CUTWRIGHT_TEST_SECRET: 's3cr3t-value',
          CUTWRIGHT_FIXTURES: '/srv/fixtures',
          PATH: '/usr/bin',
        },
      });
      const result = await runner(['schema', 'edit'], { cwd: scratchDir });
      expect(result.result).toEqual({
        secretPresent: 'undefined',
        fixturesPresent: 'string',
        pathPresent: 'string',
      });
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses with CR-E8104 when the child cannot start at all', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-runner-'));
    try {
      const runner = createSpawnRunner({ repoRoot: scratchDir });
      // A missing cwd makes the spawn itself fail before any output.
      expect(await refusalCode(runner, join(scratchDir, 'missing'))).toBe('CR-E8104');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
