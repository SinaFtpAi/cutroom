import { describe, expect, it } from 'vitest';

import { defaultCliRunner } from '../src/adapters/cli.js';

/**
 * The default spawn runner behind every real CLI adapter (P12.02): real
 * processes through `node`, so these tests spawn only the runtime itself.
 */

describe('default CLI runner (P12.02)', () => {
  it('collects exit code and stdout from a real process', async () => {
    const outcome = await defaultCliRunner({
      binary: process.execPath,
      args: ['--version'],
      cwd: process.cwd(),
      env: {},
      signal: new AbortController().signal,
      timeoutMs: 15_000,
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toMatch(/^v\d+\./);
    expect(outcome.spawnError).toBeUndefined();
  });

  it('reports a missing executable as a spawn error instead of throwing', async () => {
    const outcome = await defaultCliRunner({
      binary: 'cutroom-no-such-binary-p1202',
      args: [],
      cwd: process.cwd(),
      env: {},
      signal: new AbortController().signal,
      timeoutMs: 15_000,
    });
    expect(outcome.exitCode).toBeNull();
    // ENOENT on a clean PATH, EACCES when PATH has an empty segment.
    expect(outcome.spawnError).toMatch(/^E[A-Z]+$/);
  });

  it('spawns nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await defaultCliRunner({
      binary: process.execPath,
      args: ['--version'],
      cwd: process.cwd(),
      env: {},
      signal: controller.signal,
      timeoutMs: 15_000,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.stdout).toBe('');
    expect(outcome.spawnError).toBe('aborted');
  });

  it('kills a process that runs past the timeout', async () => {
    const outcome = await defaultCliRunner({
      binary: process.execPath,
      args: ['-e', 'setTimeout(() => undefined, 60000)'],
      cwd: process.cwd(),
      env: {},
      signal: new AbortController().signal,
      timeoutMs: 250,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.spawnError).toBe('timeout');
  });
});
