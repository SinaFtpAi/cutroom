import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import { createAgyAdapter } from '../src/adapters/agy.js';
import { createClaudeAdapter } from '../src/adapters/claude.js';
import { createCodexAdapter } from '../src/adapters/codex.js';
import { defaultCliRunner } from '../src/adapters/cli.js';
import { createOpencodeAdapter } from '../src/adapters/opencode.js';
import {
  captionJob,
  fakeRunner,
  fixCaptionInSandbox,
  makeCaptionSandbox,
  removeDir,
} from './cli-test-helpers.js';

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

  it('kills grandchildren in the process group on timeout, not only the leader', async () => {
    // The leader spawns a grandchild in its own group that ignores
    // SIGTERM and writes a marker after 2.5 s. The runner times out at
    // 250 ms, SIGTERMs the group, then SIGKILLs it after the 2 s grace
    // — before the marker write. Killing only the leader would let
    // the grandchild survive and write its marker.
    const dir = await mkdtemp(join(tmpdir(), 'cutroom-grandchild-'));
    const marker = join(dir, 'grandchild-survived.txt');
    try {
      await writeFile(
        join(dir, 'grandchild.cjs'),
        [
          "process.on('SIGTERM', () => undefined);",
          "setTimeout(() => { require('node:fs').writeFileSync(process.env.GC_MARKER, 'alive\\n'); }, 2500);",
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(dir, 'leader.cjs'),
        [
          "const { spawn } = require('node:child_process');",
          "const path = require('node:path');",
          "spawn(process.execPath, [path.join(__dirname, 'grandchild.cjs')], { env: process.env, stdio: 'ignore' });",
          'setTimeout(() => undefined, 60000);',
          '',
        ].join('\n'),
        'utf8',
      );
      const outcome = await defaultCliRunner({
        binary: process.execPath,
        args: [join(dir, 'leader.cjs')],
        cwd: dir,
        env: { GC_MARKER: marker },
        signal: new AbortController().signal,
        timeoutMs: 250,
      });
      expect(outcome.spawnError).toBe('timeout');
      // Wait past the grandchild's 2.5 s write (the group SIGKILL
      // lands at about 2.25 s), then prove no marker appeared.
      await new Promise((resolve) => {
        setTimeout(resolve, 3200);
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      await removeDir(dir);
    }
  }, 15_000);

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

/**
 * Failure-summary mapping in `executeCliJob`, exercised through one
 * real adapter with a fake runner: timeout, mid-run abort and a
 * killed process each produce their own credential-free sentence.
 */
describe('CLI failure summaries (P12.02)', () => {
  it('rejects a blank binary name with CR-E1104 in every adapter factory', () => {
    const factories = [
      createClaudeAdapter,
      createCodexAdapter,
      createAgyAdapter,
      createOpencodeAdapter,
    ];
    for (const factory of factories) {
      let caught: unknown;
      try {
        factory({ binary: '   ' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CutroomError);
      expect((caught as CutroomError).finding.code).toBe('CR-E1104');
    }
  });

  it('summarizes a timeout from the fake runner', async () => {
    const sandboxDir = await makeCaptionSandbox();
    try {
      const { runner, calls } = fakeRunner(() => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        spawnError: 'timeout',
      }));
      const adapter = createOpencodeAdapter({ runner });
      const result = await adapter.run(
        captionJob(sandboxDir, { maxSeconds: 60 }),
        new AbortController().signal,
      );
      expect(result.outcome).toBe('failed');
      expect(result.changedFiles).toEqual([]);
      expect(result.summary).toBe('The OpenCode run timed out after 60 seconds.');
      expect(calls).toHaveLength(1);
    } finally {
      await removeDir(sandboxDir);
    }
  });

  it('summarizes a mid-run abort from the fake runner', async () => {
    const sandboxDir = await makeCaptionSandbox();
    try {
      const controller = new AbortController();
      const { runner } = fakeRunner(async (call) => {
        // The job runner aborts mid-run; the edit made before the
        // abort must not count, because the run failed.
        await fixCaptionInSandbox(call.cwd);
        controller.abort();
        return { exitCode: null, stdout: '', stderr: '', spawnError: 'aborted' };
      });
      const adapter = createOpencodeAdapter({ runner });
      const result = await adapter.run(captionJob(sandboxDir), controller.signal);
      expect(result.outcome).toBe('failed');
      expect(result.changedFiles).toEqual([]);
      expect(result.summary).toBe('The OpenCode run was aborted.');
    } finally {
      await removeDir(sandboxDir);
    }
  });

  it('summarizes a killed process (null exit code) from the fake runner', async () => {
    const sandboxDir = await makeCaptionSandbox();
    try {
      const { runner } = fakeRunner(() => ({
        exitCode: null,
        stdout: '',
        stderr: '',
      }));
      const adapter = createOpencodeAdapter({ runner });
      const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
      expect(result.outcome).toBe('failed');
      expect(result.changedFiles).toEqual([]);
      expect(result.summary).toBe('The OpenCode run was killed before it finished.');
    } finally {
      await removeDir(sandboxDir);
    }
  });
});
