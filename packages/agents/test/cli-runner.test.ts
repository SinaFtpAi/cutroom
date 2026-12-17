import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgyAdapter } from '../src/adapters/agy.js';
import { createClaudeAdapter } from '../src/adapters/claude.js';
import { createCodexAdapter } from '../src/adapters/codex.js';
import { buildChildEnv, defaultCliRunner, isSafeInheritedEnvName } from '../src/adapters/cli.js';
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
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('never leaks server secrets from the process env into the child env', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://cutwright-test-db');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-value');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-value');
    vi.stubEnv('LC_ALL', 'C.UTF-8');
    vi.stubEnv('XDG_CONFIG_HOME', '/tmp/cutwright-xdg-config');
    const outcome = await defaultCliRunner({
      binary: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      cwd: process.cwd(),
      env: { CLAUDE_CONFIG_DIR: '/tmp/cutwright-profile', USER: undefined },
      signal: new AbortController().signal,
      timeoutMs: 15_000,
    });
    expect(outcome.exitCode).toBe(0);
    const childEnv = JSON.parse(outcome.stdout) as Record<string, string>;
    expect(childEnv.DATABASE_URL).toBeUndefined();
    expect(childEnv.OPENROUTER_API_KEY).toBeUndefined();
    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
    // The safe subset and the explicit adapter entries still arrive,
    // and an `undefined` entry unsets an inherited name.
    expect(childEnv.PATH).toBe(process.env.PATH);
    expect(childEnv.LC_ALL).toBe('C.UTF-8');
    expect(childEnv.XDG_CONFIG_HOME).toBe('/tmp/cutwright-xdg-config');
    expect(childEnv.CLAUDE_CONFIG_DIR).toBe('/tmp/cutwright-profile');
    expect(childEnv.USER).toBeUndefined();
  });

  it('builds the child env from the safe subset plus explicit entries only', () => {
    const childEnv = buildChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/operator',
        LANG: 'en_US.UTF-8',
        LC_CTYPE: 'en_US.UTF-8',
        XDG_STATE_HOME: '/home/operator/.local/state',
        NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
        DATABASE_URL: 'postgres://cutwright-test-db',
        OPENROUTER_API_KEY: 'test-openrouter-value',
        ANTHROPIC_API_KEY: 'test-anthropic-value',
        TERM: undefined,
      },
      { HOME: '/home/operator/.agy-work', ANTHROPIC_API_KEY: 'explicit-value', LANG: undefined },
    );
    expect(childEnv).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/operator/.agy-work',
      LC_CTYPE: 'en_US.UTF-8',
      XDG_STATE_HOME: '/home/operator/.local/state',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      ANTHROPIC_API_KEY: 'explicit-value',
    });
    expect(isSafeInheritedEnvName('TMPDIR')).toBe(true);
    expect(isSafeInheritedEnvName('XDG_RUNTIME_DIR')).toBe(true);
    expect(isSafeInheritedEnvName('DATABASE_URL')).toBe(false);
    expect(isSafeInheritedEnvName('CUTWRIGHT_DATABASE_URL')).toBe(false);
    expect(isSafeInheritedEnvName('PATHEXT_SECRET')).toBe(false);
  });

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
      binary: 'cutwright-no-such-binary-p1202',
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
    const dir = await mkdtemp(join(tmpdir(), 'cutwright-grandchild-'));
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
      expect(caught).toBeInstanceOf(CutwrightError);
      expect((caught as CutwrightError).finding.code).toBe('CR-E1104');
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
