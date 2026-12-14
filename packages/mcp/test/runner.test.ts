import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import { createSpawnRunner } from '../src/runner.js';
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
    expect(error).toBeInstanceOf(CutroomError);
    return (error as CutroomError).finding.code;
  }
}

describe('@cutroom/mcp spawn runner', () => {
  it('refuses with CR-E8104 when the CLI entry prints no JSON envelope', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-mcp-runner-'));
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
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-mcp-runner-'));
    try {
      const binDir = join(scratchDir, 'packages', 'cli', 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'cutroom'), 'process.stdout.write(\'{"hello":"world"}\\n\');\n');
      const runner = createSpawnRunner({ repoRoot: scratchDir });
      expect(await refusalCode(runner, scratchDir)).toBe('CR-E8104');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses with CR-E8104 when the child cannot start at all', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-mcp-runner-'));
    try {
      const runner = createSpawnRunner({ repoRoot: scratchDir });
      // A missing cwd makes the spawn itself fail before any output.
      expect(await refusalCode(runner, join(scratchDir, 'missing'))).toBe('CR-E8104');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
