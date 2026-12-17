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
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-bridge-spawn-'));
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

    const outcome = await spawnCaptured(command, baseOptions({ timeoutMs: 100 }));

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

  it('kills the whole process group when the signal aborts a child that spawned a subprocess', async () => {
    const pidPath = join(tempDirectory, 'grandchild.pid');
    const script = [
      `import { spawn } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
      `writeFileSync(${JSON.stringify(pidPath)}, String(grandchild.pid));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n');
    const command = writeFake('group-parent', script);
    const controller = new AbortController();
    let grandchildPid = 0;
    const poll = setInterval(() => {
      try {
        const text = readFileSync(pidPath, 'utf8').trim();
        if (text !== '') {
          grandchildPid = Number(text);
          controller.abort();
        }
      } catch {
        // The pid file has not landed yet.
      }
    }, 10);
    try {
      const outcome = await spawnCaptured(
        command,
        baseOptions({ signal: controller.signal, killGraceMs: 200 }),
      );
      expect(outcome.aborted).toBe(true);
      expect(grandchildPid).toBeGreaterThan(0);
      // The grandchild must be gone before spawnCaptured resolves, so
      // the caller can release its locks at once.
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      clearInterval(poll);
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already gone, which is the passing case.
        }
      }
    }
  });

  it('waits out a grandchild that ignores SIGTERM until the SIGKILL escalation', async () => {
    const pidPath = join(tempDirectory, 'stubborn-grandchild.pid');
    const readyPath = join(tempDirectory, 'stubborn-grandchild.ready');
    const grandchildScript =
      `process.on('SIGTERM', () => {});` +
      `require('fs').writeFileSync(${JSON.stringify(readyPath)}, 'ready');` +
      `setInterval(() => {}, 1000);`;
    const script = [
      `import { spawn } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });`,
      `writeFileSync(${JSON.stringify(pidPath)}, String(grandchild.pid));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n');
    const command = writeFake('group-stubborn-parent', script);
    const controller = new AbortController();
    let grandchildPid = 0;
    const poll = setInterval(() => {
      try {
        grandchildPid = Number(readFileSync(pidPath, 'utf8').trim());
        readFileSync(readyPath, 'utf8');
        controller.abort();
      } catch {
        // The grandchild has not installed its SIGTERM handler yet.
      }
    }, 10);
    try {
      const outcome = await spawnCaptured(
        command,
        baseOptions({ signal: controller.signal, killGraceMs: 300 }),
      );
      expect(outcome.aborted).toBe(true);
      expect(grandchildPid).toBeGreaterThan(0);
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      // Resolving waited for the group to empty: the stubborn
      // grandchild was SIGKILLed by the escalation, not abandoned.
      expect(alive).toBe(false);
    } finally {
      clearInterval(poll);
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already gone, which is the passing case.
        }
      }
    }
  }, 30_000);

  it('ignores a second terminate() while the SIGKILL grace window runs', async () => {
    const readyPath = join(tempDirectory, 'ignore-term.ready');
    const command = writeFake(
      'ignore-term',
      [
        `import { writeFileSync } from 'node:fs';`,
        `process.on('SIGTERM', () => {});`,
        `writeFileSync(${JSON.stringify(readyPath)}, 'ready');`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );
    const controller = new AbortController();
    const outcomePromise = spawnCaptured(
      command,
      baseOptions({ signal: controller.signal, timeoutMs: 400, killGraceMs: 900 }),
    );
    // Abort only after the child has installed its SIGTERM handler
    // (signalled via the ready file), so the first terminate is
    // genuinely absorbed by the child and the timeout's terminate
    // is the second, no-op one.
    await new Promise<void>((resolvePoll) => {
      const poll = setInterval(() => {
        if (existsSync(readyPath)) {
          clearInterval(poll);
          controller.abort();
          resolvePoll();
        }
      }, 10);
    });
    const outcome = await outcomePromise;
    // The abort terminated first; the later timeout terminate is a
    // no-op, and the original SIGKILL escalation ends the child.
    expect(outcome.aborted).toBe(true);
    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
  }, 30_000);

  it('aborts a spawn whose executable does not exist without a process group', async () => {
    const controller = new AbortController();
    const outcomePromise = spawnCaptured(
      { executable: join(tempDirectory, 'no-such-executable'), args: [] },
      baseOptions({ signal: controller.signal, killGraceMs: 50 }),
    );
    controller.abort();
    const outcome = await outcomePromise;
    expect(outcome.aborted).toBe(true);
    expect(outcome.spawnError).not.toBeNull();
  }, 30_000);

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
