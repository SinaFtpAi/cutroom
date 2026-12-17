import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as mediaIndex from '../src/index.js';
import {
  DEFAULT_KILL_GRACE_MS,
  STDERR_TAIL_LINES,
  buildCappedCommand,
  detectMemoryCapKind,
  isOutOfMemoryOutcome,
  resetMemoryCapDetection,
  run,
} from '../src/spawn.js';

/**
 * Tests for task P2.02 (memory-capped process spawning, `spawn.ts`).
 *
 * The child is always the current Node binary running a script file
 * written into a temp directory, in the style of the bridge spawn
 * tests, so no shell quoting is involved. The OpenAI-sized facts this
 * file relies on were verified on the GPU PC before implementation:
 * `systemd-run --user --scope` with `MemoryMax=64M` kills an allocating
 * Node child (SIGKILL), and `prlimit --as` fails a Node allocation past
 * the cap with an allocation-failed error on stderr.
 */

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-media-spawn-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
  resetMemoryCapDetection();
});

/**
 * Writes one Node child script and returns its path argument.
 *
 * @param name - Base name of the script file inside the temp directory.
 * @param body - JavaScript source of the child script.
 * @returns The argument list that runs the script with this Node binary.
 */
function nodeScript(name: string, body: string): string[] {
  const scriptPath = join(tempDirectory, `${name}.mjs`);
  writeFileSync(scriptPath, body);
  return [scriptPath];
}

/**
 * Pauses the test long enough for a child to install its handlers.
 *
 * @param milliseconds - Delay in milliseconds.
 * @returns Resolves after the delay.
 */
async function sleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

/**
 * Awaits a run expected to reject and returns the finding it carried.
 *
 * @param promise - Run promise under test.
 * @returns The finding on the thrown `CutwrightError`.
 */
async function rejectionFinding(promise: Promise<unknown>): Promise<Finding> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding;
    }
    throw new Error(`expected a CutwrightError, got: ${String(error)}`);
  }
  throw new Error('expected the run to reject, but it resolved');
}

/** Child body that allocates retained memory until something stops it. */
const ALLOCATING_BODY = [
  'const chunks = [];',
  'for (;;) {',
  '  chunks.push(Buffer.alloc(16 * 1024 * 1024, 1));',
  '}',
].join('\n');

/** Child body that sleeps forever and honours the default SIGTERM death. */
const SLEEPING_BODY = 'setInterval(() => undefined, 1000);';

/** Child body that sleeps forever and ignores SIGTERM. */
const TERM_IGNORING_BODY = [
  "process.on('SIGTERM', () => undefined);",
  'setInterval(() => undefined, 1000);',
].join('\n');

describe('run basics', () => {
  it('returns stdout, exit code and argv for a successful child', async () => {
    const args = nodeScript('hello', "process.stdout.write('hello-out\\n');");
    const result = await run(process.execPath, args);

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('hello-out\n');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.capKind).toBe('none');
    expect(result.memoryMb).toBeNull();
    expect(result.argv).toEqual([process.execPath, ...args]);
  });

  it('is re-exported from the package index', () => {
    expect(mediaIndex.run).toBe(run);
    expect(typeof mediaIndex.buildCappedCommand).toBe('function');
    expect(typeof mediaIndex.detectMemoryCapKind).toBe('function');
    expect(mediaIndex.STDERR_TAIL_LINES).toBe(STDERR_TAIL_LINES);
    expect(mediaIndex.DEFAULT_KILL_GRACE_MS).toBe(DEFAULT_KILL_GRACE_MS);
    expect(DEFAULT_KILL_GRACE_MS).toBe(10_000);
    expect(STDERR_TAIL_LINES).toBe(200);
  });

  it('passes cwd and feeds input to stdin', async () => {
    const args = nodeScript(
      'echo',
      [
        "let data = '';",
        "process.stdin.on('data', (chunk) => { data += chunk; });",
        "process.stdin.on('end', () => {",
        "  process.stdout.write(process.cwd() + '\\n' + data);",
        '});',
      ].join('\n'),
    );
    const result = await run(process.execPath, args, {
      cwd: tempDirectory,
      input: 'stdin-payload',
    });

    expect(result.stdout).toBe(`${realpathSync(tempDirectory)}\nstdin-payload`);
  });

  it('keeps secrets in the environment only, never in argv', async () => {
    const secret = 'test-secret-value-not-for-argv';
    const args = nodeScript(
      'envy',
      [
        "process.stdout.write('env:' + (process.env.CUTWRIGHT_TEST_SECRET ?? 'missing') + '\\n');",
        "process.stdout.write('argv:' + process.argv.join('|') + '\\n');",
      ].join('\n'),
    );
    const result = await run(process.execPath, args, {
      memoryMb: 512,
      env: { ...process.env, CUTWRIGHT_TEST_SECRET: secret },
    });

    expect(result.stdout).toContain(`env:${secret}`);
    const argvLine = result.stdout.split('\n').find((line) => line.startsWith('argv:'));
    expect(argvLine).toBeDefined();
    expect(argvLine).not.toContain(secret);
    expect(result.argv.join(' ')).not.toContain(secret);
    const capped = buildCappedCommand(process.execPath, args, 512, 'systemd-run');
    expect([capped.executable, ...capped.args].join(' ')).not.toContain(secret);
  });

  it('rejects a non-zero exit with CR-E2001 and the stderr tail in data', async () => {
    const args = nodeScript(
      'fail',
      [
        "process.stderr.write('first problem\\n');",
        "process.stderr.write('second problem\\n');",
        'process.exit(3);',
      ].join('\n'),
    );
    const finding = await rejectionFinding(run(process.execPath, args));

    expect(finding.code).toBe('CR-E2001');
    expect(finding.message).toContain('node');
    expect(finding.data?.exitCode).toBe(3);
    expect(finding.data?.stderrTail).toEqual(['first problem', 'second problem']);
  });

  it('rejects a missing executable with CR-E2001 naming the spawn failure', async () => {
    const finding = await rejectionFinding(
      run(join(tempDirectory, 'no-such-executable'), ['--version']),
    );

    expect(finding.code).toBe('CR-E2001');
    expect(String(finding.data?.spawnError)).toContain('ENOENT');
  });

  it('rejects death by signal with CR-E2001 recording the signal', async () => {
    const args = nodeScript(
      'self-term',
      "process.kill(process.pid, 'SIGTERM'); setInterval(() => undefined, 1000);",
    );
    const finding = await rejectionFinding(run(process.execPath, args));

    expect(finding.code).toBe('CR-E2001');
    expect(finding.data?.signal).toBe('SIGTERM');
  });

  it('rejects invalid caps and grace periods with CR-E4305 before spawning', async () => {
    const args = nodeScript('hello', "process.stdout.write('should not run\\n');");

    const zeroCap = await rejectionFinding(run(process.execPath, args, { memoryMb: 0 }));
    expect(zeroCap.code).toBe('CR-E4305');

    const nanCap = await rejectionFinding(run(process.execPath, args, { memoryMb: Number.NaN }));
    expect(nanCap.code).toBe('CR-E4305');

    const badGrace = await rejectionFinding(run(process.execPath, args, { killGraceMs: -1 }));
    expect(badGrace.code).toBe('CR-E4305');
  });

  it('caps captured stdout rather than growing without bound', async () => {
    const args = nodeScript('loud', "process.stdout.write('x'.repeat(17 * 1024 * 1024));");
    const result = await run(process.execPath, args);

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(16 * 1024 * 1024);
  });
});

describe('stderr tail and lines', () => {
  it('keeps the last 200 stderr lines and streams every line in order', async () => {
    const lines: string[] = [];
    const args = nodeScript(
      'noisy',
      [
        'for (let index = 0; index < 250; index += 1) {',
        "  process.stderr.write('err-' + index + '\\n');",
        '}',
        "process.stderr.write('final-partial');",
      ].join('\n'),
    );
    const result = await run(process.execPath, args, {
      onStderrLine: (line) => {
        lines.push(line);
      },
    });

    expect(lines).toHaveLength(251);
    expect(lines[0]).toBe('err-0');
    expect(lines[250]).toBe('final-partial');
    expect(result.stderrTail).toHaveLength(200);
    expect(result.stderrTail[0]).toBe('err-51');
    expect(result.stderrTail[199]).toBe('final-partial');
  });

  it('never forwards the systemd-run unit announcement as child stderr', async () => {
    const lines: string[] = [];
    const args = nodeScript('hello', "process.stderr.write('real-stderr\\n');");
    const result = await run(process.execPath, args, {
      memoryMb: 512,
      onStderrLine: (line) => {
        lines.push(line);
      },
    });

    expect(lines).toEqual(['real-stderr']);
    expect(result.stderrTail).toEqual(['real-stderr']);
  });
});

describe('memory caps', () => {
  it('kills a Node child allocating past the auto-detected 64 MB cap with CR-E9101', async () => {
    const finding = await rejectionFinding(
      run(process.execPath, nodeScript('allocate', ALLOCATING_BODY), { memoryMb: 64 }),
    );

    expect(finding.code).toBe('CR-E9101');
    expect(finding.hint).toContain('64');
    expect(finding.data?.memoryMb).toBe(64);
    expect(Array.isArray(finding.data?.stderrTail)).toBe(true);
  }, 30_000);

  it('maps a prlimit allocation failure to CR-E9101 with the cap in the hint', async () => {
    const finding = await rejectionFinding(
      run(process.execPath, nodeScript('allocate-prlimit', ALLOCATING_BODY), {
        memoryMb: 1024,
        memoryCap: 'prlimit',
      }),
    );

    expect(finding.code).toBe('CR-E9101');
    expect(finding.hint).toContain('1024');
    expect(finding.data?.memoryMb).toBe(1024);
    expect(finding.data?.capKind).toBe('prlimit');
  }, 30_000);

  it('runs a small child under a forced prlimit cap', async () => {
    const args = nodeScript('hello', "process.stdout.write('capped-ok\\n');");
    const result = await run(process.execPath, args, {
      memoryMb: 2048,
      memoryCap: 'prlimit',
    });

    expect(result.stdout).toBe('capped-ok\n');
    expect(result.capKind).toBe('prlimit');
    expect(result.memoryMb).toBe(2048);
  });

  it('runs under the systemd-run cap when detection found it', async ({ skip }) => {
    if ((await detectMemoryCapKind()) !== 'systemd-run') {
      skip();
    }
    const args = nodeScript('hello', "process.stdout.write('scoped-ok\\n');");
    const result = await run(process.execPath, args, {
      memoryMb: 512,
      memoryCap: 'systemd-run',
    });

    expect(result.stdout).toBe('scoped-ok\n');
    expect(result.capKind).toBe('systemd-run');
    expect(result.argv.slice(0, 8)).toEqual([
      'systemd-run',
      '--user',
      '--scope',
      '-p',
      'MemoryMax=512M',
      '-p',
      'MemorySwapMax=0',
      process.execPath,
    ]);
  });

  it('uses the detected cap kind in auto mode', async () => {
    const detected = await detectMemoryCapKind();
    const args = nodeScript('hello', "process.stdout.write('auto-ok\\n');");
    const result = await run(process.execPath, args, { memoryMb: 512 });

    expect(result.capKind).toBe(detected);
    expect(result.stdout).toBe('auto-ok\n');
  });

  it('refuses a capped run before spawning when no cap mechanism works (finding 4)', async () => {
    const args = nodeScript('hello', "process.stdout.write('must not run\\n');");
    const finding = await rejectionFinding(
      run(process.execPath, args, {
        memoryMb: 512,
        memoryCapProbes: {
          systemdRunScopeWorks: () => Promise.resolve(false),
          prlimitWorks: () => Promise.resolve(false),
        },
      }),
    );

    expect(finding.code).toBe('CR-E2001');
    expect(finding.message).toContain('No memory cap mechanism is available');
    expect(finding.data?.reason).toBe('memory-cap-unavailable');
    expect(finding.data?.memoryMb).toBe(512);
  });

  it('runs uncapped when the cap kind is forced to none', async () => {
    const args = nodeScript('hello', "process.stdout.write('uncapped-ok\\n');");
    const result = await run(process.execPath, args, {
      memoryMb: 512,
      memoryCap: 'none',
    });

    expect(result.capKind).toBe('none');
    expect(result.argv).toEqual([process.execPath, ...args]);
  });
});

describe('cap command building and detection', () => {
  it('builds the systemd-run scope command from architecture section 9', () => {
    expect(buildCappedCommand('/bin/tool', ['a', 'b'], 256, 'systemd-run')).toEqual({
      executable: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '-p',
        'MemoryMax=256M',
        '-p',
        'MemorySwapMax=0',
        '/bin/tool',
        'a',
        'b',
      ],
    });
  });

  it('builds the prlimit fallback command in bytes', () => {
    expect(buildCappedCommand('/bin/tool', ['a'], 256, 'prlimit')).toEqual({
      executable: 'prlimit',
      args: ['--as=268435456', '/bin/tool', 'a'],
    });
  });

  it('builds the plain command when no cap kind applies', () => {
    expect(buildCappedCommand('/bin/tool', ['a'], 256, 'none')).toEqual({
      executable: '/bin/tool',
      args: ['a'],
    });
  });

  it('detects systemd-run first, then prlimit, then none', async () => {
    const systemdWorks = (): Promise<boolean> => Promise.resolve(true);
    const systemdFails = (): Promise<boolean> => Promise.resolve(false);
    const prlimitWorks = (): Promise<boolean> => Promise.resolve(true);
    const prlimitFails = (): Promise<boolean> => Promise.resolve(false);

    await expect(
      detectMemoryCapKind({ systemdRunScopeWorks: systemdWorks, prlimitWorks: prlimitFails }),
    ).resolves.toBe('systemd-run');
    await expect(
      detectMemoryCapKind({ systemdRunScopeWorks: systemdFails, prlimitWorks }),
    ).resolves.toBe('prlimit');
    await expect(
      detectMemoryCapKind({ systemdRunScopeWorks: systemdFails, prlimitWorks: prlimitFails }),
    ).resolves.toBe('none');
  });

  it('detects once and caches the real probe', async () => {
    const firstProbe = detectMemoryCapKind();
    const secondProbe = detectMemoryCapKind();
    expect(secondProbe).toBe(firstProbe);

    const kind = await firstProbe;
    expect(['systemd-run', 'prlimit', 'none']).toContain(kind);
    expect(kind).not.toBe('none');
  });

  it('classifies OOM outcomes from signal, exit code and stderr text', () => {
    expect(isOutOfMemoryOutcome({ exitCode: null, signal: 'SIGKILL', stderrTail: [] })).toBe(true);
    expect(isOutOfMemoryOutcome({ exitCode: 137, signal: null, stderrTail: [] })).toBe(true);
    expect(
      isOutOfMemoryOutcome({
        exitCode: 1,
        signal: null,
        stderrTail: ['FATAL ERROR: JavaScript heap out of memory'],
      }),
    ).toBe(true);
    expect(
      isOutOfMemoryOutcome({
        exitCode: 1,
        signal: null,
        stderrTail: ['RangeError: Array buffer allocation failed'],
      }),
    ).toBe(true);
    expect(isOutOfMemoryOutcome({ exitCode: 1, signal: null, stderrTail: ['MemoryError'] })).toBe(
      true,
    );
    expect(
      isOutOfMemoryOutcome({
        exitCode: 1,
        signal: null,
        stderrTail: ['malloc(): Cannot allocate memory'],
      }),
    ).toBe(true);
    expect(isOutOfMemoryOutcome({ exitCode: 0, signal: null, stderrTail: ['done'] })).toBe(false);
    expect(
      isOutOfMemoryOutcome({ exitCode: null, signal: 'SIGTERM', stderrTail: ['room to grow'] }),
    ).toBe(false);
  });
});

describe('abort handling', () => {
  it('kills a SIGTERM-respecting child promptly on abort', async () => {
    const controller = new AbortController();
    const pending = run(process.execPath, nodeScript('sleep', SLEEPING_BODY), {
      signal: controller.signal,
      killGraceMs: 500,
    });
    await sleep(500);
    const abortedAt = Date.now();
    controller.abort();
    const finding = await rejectionFinding(pending);

    expect(Date.now() - abortedAt).toBeLessThan(5_000);
    expect(finding.code).toBe('CR-E2001');
    expect(finding.data?.aborted).toBe(true);
  }, 30_000);

  it('escalates to SIGKILL after the grace period for a SIGTERM-ignoring child', async () => {
    const controller = new AbortController();
    const pending = run(process.execPath, nodeScript('ignore-term', TERM_IGNORING_BODY), {
      signal: controller.signal,
      killGraceMs: 400,
    });
    await sleep(500);
    const abortedAt = Date.now();
    controller.abort();
    const finding = await rejectionFinding(pending);
    const elapsed = Date.now() - abortedAt;

    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(5_000);
    expect(finding.code).toBe('CR-E2001');
    expect(finding.data?.aborted).toBe(true);
    expect(finding.data?.signal).toBe('SIGKILL');
  }, 30_000);

  it('kills a SIGTERM-ignoring child within 11 s with the default 10 s grace', async () => {
    const controller = new AbortController();
    const pending = run(process.execPath, nodeScript('ignore-term-default', TERM_IGNORING_BODY), {
      signal: controller.signal,
    });
    await sleep(500);
    const abortedAt = Date.now();
    controller.abort();
    const finding = await rejectionFinding(pending);
    const elapsed = Date.now() - abortedAt;

    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(elapsed).toBeLessThan(11_000);
    expect(finding.code).toBe('CR-E2001');
    expect(finding.data?.aborted).toBe(true);
  }, 30_000);

  it('spawns nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const finding = await rejectionFinding(
      run(process.execPath, nodeScript('hello', "process.stdout.write('ran\\n');"), {
        signal: controller.signal,
      }),
    );

    expect(finding.code).toBe('CR-E2001');
    expect(finding.data?.aborted).toBe(true);
  });
});
