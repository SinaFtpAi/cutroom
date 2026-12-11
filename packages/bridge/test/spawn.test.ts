import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ProcessCommand, SpawnCapturedOptions } from '../src/spawn.js';
import {
  buildBridgeCappedCommand,
  detectBridgeMemoryCapKind,
  spawnCaptured,
} from '../src/spawn.js';

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-bridge-spawn-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Writes one Node fake script and returns a command that runs it.
 *
 * @param name - Base name of the script file inside the temp directory.
 * @param body - JavaScript source of the fake script.
 * @returns The command that runs the fake with the current Node binary.
 */
function writeFake(name: string, body: string): ProcessCommand {
  const scriptPath = join(tempDirectory, `${name}.mjs`);
  writeFileSync(scriptPath, body);
  return { executable: process.execPath, args: [scriptPath] };
}

/**
 * Builds spawn options with generous defaults that tests override.
 *
 * @param overrides - Per-test option changes (timeouts, signals, input).
 * @returns Spawn options with a five-second timeout and a short kill grace.
 */
function baseOptions(overrides: Partial<SpawnCapturedOptions> = {}): SpawnCapturedOptions {
  return {
    input: '',
    timeoutMs: 5000,
    killGraceMs: 60,
    onStderrLine: () => undefined,
    ...overrides,
  };
}

describe('spawnCaptured', () => {
  it('captures stdout, stderr lines and the exit code', async () => {
    const lines: string[] = [];
    const command = writeFake(
      'capture',
      [
        `process.stdout.write('out-line\\n');`,
        `process.stderr.write('one\\n');`,
        `process.stderr.write('two-no-newline');`,
        `process.exit(0);`,
      ].join('\n'),
    );

    const outcome = await spawnCaptured(
      command,
      baseOptions({
        onStderrLine: (line) => {
          lines.push(line);
        },
      }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.signal).toBeNull();
    expect(outcome.stdout).toBe('out-line\n');
    expect(lines).toEqual(['one', 'two-no-newline']);
    expect(outcome.stderrTail).toEqual(['one', 'two-no-newline']);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.aborted).toBe(false);
    expect(outcome.spawnError).toBeNull();
  });

  it('writes the request input to the child stdin', async () => {
    const command = writeFake(
      'echo-stdin',
      [
        `let data = '';`,
        `process.stdin.on('data', (chunk) => { data += chunk; });`,
        `process.stdin.on('end', () => { process.stdout.write(data); });`,
      ].join('\n'),
    );

    const outcome = await spawnCaptured(command, baseOptions({ input: 'hello-stdin' }));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('hello-stdin');
  });

  it('keeps only the last 200 stderr lines in the tail', async () => {
    const body = [
      `for (let index = 1; index <= 205; index += 1) {`,
      `  process.stderr.write('err-' + index + '\\n');`,
      `}`,
      `process.exitCode = 3;`,
    ].join('\n');
    const command = writeFake('noisy', body);

    const outcome = await spawnCaptured(command, baseOptions());

    expect(outcome.exitCode).toBe(3);
    expect(outcome.stderrTail).toHaveLength(200);
    expect(outcome.stderrTail[0]).toBe('err-6');
    expect(outcome.stderrTail[199]).toBe('err-205');
  });

  it('reports a timeout when the child ignores nothing and hangs', async () => {
    const command = writeFake('hang', `setInterval(() => {}, 1000);`);

    const outcome = await spawnCaptured(command, baseOptions({ timeoutMs: 100 }));

    expect(outcome.timedOut).toBe(true);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe('SIGTERM');
  });

  it('escalates to SIGKILL after the grace period when SIGTERM is ignored', async () => {
    const command = writeFake(
      'stubborn',
      [`process.on('SIGTERM', () => {});`, `setInterval(() => {}, 1000);`].join('\n'),
    );

    // 1000 ms so the fake's SIGTERM handler is installed before the
    // timeout under full-suite parallel load.
    const outcome = await spawnCaptured(command, baseOptions({ timeoutMs: 1000 }));

    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
  }, 15_000);

  it('does not spawn at all when the signal is already aborted', async () => {
    const markerPath = join(tempDirectory, 'marker.txt');
    const controller = new AbortController();
    controller.abort();
    const command = writeFake(
      'never',
      [
        `import { writeFileSync } from 'node:fs';`,
        `writeFileSync(${JSON.stringify(markerPath)}, 'ran');`,
      ].join('\n'),
    );

    const outcome = await spawnCaptured(command, baseOptions({ signal: controller.signal }));

    expect(outcome.aborted).toBe(true);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.stdout).toBe('');
    expect(existsSync(markerPath)).toBe(false);
  });

  it('terminates the child when the signal aborts during the run', async () => {
    const controller = new AbortController();
    const command = writeFake('abort-hang', `setInterval(() => {}, 1000);`);
    setTimeout(() => {
      controller.abort();
    }, 80);

    const outcome = await spawnCaptured(command, baseOptions({ signal: controller.signal }));

    expect(outcome.aborted).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.signal).toBe('SIGTERM');
  });

  it('reports a spawn error for a missing executable', async () => {
    const command: ProcessCommand = { executable: join(tempDirectory, 'missing-binary'), args: [] };

    const outcome = await spawnCaptured(command, baseOptions());

    expect(outcome.spawnError).toContain('ENOENT');
    expect(outcome.exitCode).not.toBe(0);
  });

  it('wraps the command with prlimit when that cap kind is forced', async () => {
    const command = writeFake('capped', `process.stdout.write('capped-ok');`);

    const outcome = await spawnCaptured(
      command,
      baseOptions({ memoryMb: 16_384, memoryCap: 'prlimit' }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('capped-ok');
    expect(outcome.spawnError).toBeNull();
    expect(outcome.capKind).toBe('prlimit');
  });

  it('wraps the command in a systemd scope when that cap kind is forced', async ({ skip }) => {
    if ((await detectBridgeMemoryCapKind()) !== 'systemd-run') {
      skip();
    }
    const command = writeFake('scoped', `process.stdout.write('scoped-ok');`);

    const outcome = await spawnCaptured(
      command,
      baseOptions({ memoryMb: 16_384, memoryCap: 'systemd-run' }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('scoped-ok');
    expect(outcome.spawnError).toBeNull();
    expect(outcome.capKind).toBe('systemd-run');
    // The scope announcement is wrapper noise, never child stderr.
    expect(outcome.stderrTail).toEqual([]);
  });

  it('builds the systemd scope command from architecture section 9', () => {
    expect(
      buildBridgeCappedCommand({ executable: '/bin/tool', args: ['a'] }, 256, 'systemd-run'),
    ).toEqual({
      executable: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '-q',
        '-p',
        'MemoryMax=256M',
        '-p',
        'MemorySwapMax=0',
        '/bin/tool',
        'a',
      ],
    });
    expect(
      buildBridgeCappedCommand({ executable: '/bin/tool', args: ['a'] }, 256, 'prlimit'),
    ).toEqual({
      executable: 'prlimit',
      args: [`--as=${String(256 * 1024 * 1024)}`, '/bin/tool', 'a'],
    });
  });

  it('kills a SIGTERM-ignoring descendant on timeout (process group)', async () => {
    const pidPath = join(tempDirectory, 'descendant.pid');
    const descendantPath = join(tempDirectory, 'descendant.mjs');
    writeFileSync(
      descendantPath,
      [
        `process.on('SIGTERM', () => {});`,
        `setInterval(() => {}, 50);`,
        // Self-cleanup bound so a pre-fix runaway descendant cannot
        // outlive the test suite on the unfixed code path.
        `setTimeout(() => process.exit(0), 8000);`,
      ].join('\n'),
    );
    const command = writeFake(
      'parent-of-stubborn',
      [
        `import { spawn } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `const descendant = spawn(process.execPath, [${JSON.stringify(descendantPath)}], { stdio: 'inherit' });`,
        `writeFileSync(${JSON.stringify(pidPath)}, String(descendant.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );

    const startedAt = Date.now();
    const outcome = await spawnCaptured(command, baseOptions({ timeoutMs: 200, killGraceMs: 200 }));

    expect(outcome.timedOut).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    const descendantPid = Number.parseInt(readFileSync(pidPath, 'utf8'), 10);
    expect(Number.isInteger(descendantPid)).toBe(true);
    // Poll briefly: the SIGKILL escalation lands at most one grace
    // period after the timeout, and the descendant must be gone.
    const deadline = Date.now() + 3_000;
    let descendantAlive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(descendantPid, 0);
      } catch {
        descendantAlive = false;
        break;
      }
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });
    }
    expect(descendantAlive).toBe(false);
  }, 15_000);

  it('bounds stdout bytes and reports the exceeded limit', async () => {
    const command = writeFake(
      'loud-stdout',
      [`process.stdout.write('x'.repeat(100_000));`, `setInterval(() => {}, 1000);`].join('\n'),
    );

    const outcome = await spawnCaptured(
      command,
      baseOptions({ stdoutMaxBytes: 1024, timeoutMs: 10_000 }),
    );

    expect(outcome.limitExceeded).toBe('stdout');
    expect(Buffer.byteLength(outcome.stdout, 'utf8')).toBeLessThanOrEqual(1024);
  });

  it('bounds one stderr line and reports the exceeded limit', async () => {
    const command = writeFake(
      'loud-stderr-line',
      [`process.stderr.write('y'.repeat(100_000));`, `setInterval(() => {}, 1000);`].join('\n'),
    );

    const outcome = await spawnCaptured(
      command,
      baseOptions({ stderrLineMaxBytes: 1024, timeoutMs: 10_000 }),
    );

    expect(outcome.limitExceeded).toBe('stderr-line');
  });

  it('bounds retained stderr tail bytes while streaming every line', async () => {
    const lines: string[] = [];
    const body = [
      `for (let index = 0; index < 50; index += 1) {`,
      `  process.stderr.write('line-' + index + '-' + 'z'.repeat(30) + '\\n');`,
      `}`,
    ].join('\n');
    const command = writeFake('chatty-stderr', body);

    const outcome = await spawnCaptured(
      command,
      baseOptions({
        stderrTailMaxBytes: 120,
        onStderrLine: (line) => {
          lines.push(line);
        },
      }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(lines).toHaveLength(50);
    const retainedBytes = Buffer.byteLength(outcome.stderrTail.join('\n'), 'utf8');
    expect(retainedBytes).toBeLessThanOrEqual(120);
    expect(outcome.stderrTail.length).toBeLessThan(50);
  });

  it('detects systemd-run first and falls back to prlimit', async () => {
    await expect(
      detectBridgeMemoryCapKind({ systemdRunScopeWorks: () => Promise.resolve(true) }),
    ).resolves.toBe('systemd-run');
    await expect(
      detectBridgeMemoryCapKind({ systemdRunScopeWorks: () => Promise.resolve(false) }),
    ).resolves.toBe('prlimit');
    await expect(
      detectBridgeMemoryCapKind({
        systemdRunScopeWorks: () => Promise.reject(new Error('no user manager')),
      }),
    ).resolves.toBe('prlimit');
  });
});
