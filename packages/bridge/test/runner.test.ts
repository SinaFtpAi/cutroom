import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BridgeCommand, BridgeLogLine, RunBridgeOptions } from '../src/index.js';
import {
  bridgeToolCommand,
  runBridgeNode,
  sanitizeToolDetail,
  summarizeStderrTail,
} from '../src/index.js';

/**
 * Repository root, resolved from this test file (`packages/bridge/test/`)
 * so the echo round trip can find `py/tools/echo` from any working directory.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Options for one generated fake bridge tool script.
 */
interface FakeToolSpec {
  /** Exit code the fake tool ends with. Defaults to 0. */
  exitCode?: number;
  /** Response object the fake prints as one JSON line, when set. */
  response?: unknown;
  /** Raw stdout text the fake prints instead of a response, when set. */
  stdoutText?: string;
  /** Stderr lines the fake writes before responding, each with a newline. */
  stderrLines?: readonly string[];
  /** Trailing stderr text written without a newline, when set. */
  stderrTailText?: string;
  /** File the fake writes a marker into, to prove whether it ran. */
  markerPath?: string;
  /** File the fake writes its working directory into, to pin the spawn cwd. */
  cwdMarkerPath?: string;
  /** Hang forever instead of responding (for timeout and abort tests). */
  hang?: boolean;
  /** Ignore SIGTERM, so only the SIGKILL escalation can stop the fake. */
  ignoreSigterm?: boolean;
}

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-bridge-runner-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Writes one fake bridge tool as a Node script and returns its command.
 *
 * @param name - Base name of the script file inside the temp directory.
 * @param spec - What the fake prints, writes and exits with.
 * @returns The command that runs the fake with the current Node binary.
 */
function writeFakeTool(name: string, spec: FakeToolSpec): BridgeCommand {
  const scriptPath = join(tempDirectory, `${name}.mjs`);
  const lines: string[] = [];
  if (spec.markerPath !== undefined || spec.cwdMarkerPath !== undefined) {
    lines.push(`import { writeFileSync } from 'node:fs';`);
    if (spec.markerPath !== undefined) {
      lines.push(`writeFileSync(${JSON.stringify(spec.markerPath)}, 'ran');`);
    }
    if (spec.cwdMarkerPath !== undefined) {
      lines.push(`writeFileSync(${JSON.stringify(spec.cwdMarkerPath)}, process.cwd());`);
    }
  }
  if (spec.ignoreSigterm === true) {
    lines.push(`process.on('SIGTERM', () => {});`);
  }
  for (const line of spec.stderrLines ?? []) {
    lines.push(`process.stderr.write(${JSON.stringify(`${line}\n`)});`);
  }
  if (spec.stderrTailText !== undefined) {
    lines.push(`process.stderr.write(${JSON.stringify(spec.stderrTailText)});`);
  }
  if (spec.hang === true) {
    lines.push(`setInterval(() => {}, 1000);`);
  } else if (spec.stdoutText !== undefined) {
    lines.push(`process.stdout.write(${JSON.stringify(spec.stdoutText)});`);
  } else if (spec.response !== undefined) {
    lines.push(`process.stdout.write(JSON.stringify(${JSON.stringify(spec.response)}) + '\\n');`);
  }
  if (spec.hang !== true) {
    lines.push(`process.exit(${String(spec.exitCode ?? 0)});`);
  }
  writeFileSync(scriptPath, lines.join('\n'));
  return { executable: process.execPath, args: [scriptPath] };
}

/**
 * Builds runner options for a fake command inside the temp directory.
 *
 * @param command - Command that runs the fake bridge tool.
 * @param overrides - Per-test option changes (timeouts, signals, params).
 * @returns Runner options with the fake tool and temp output folders.
 */
function fakeOptions(
  command: BridgeCommand,
  overrides: Partial<RunBridgeOptions> = {},
): RunBridgeOptions {
  return {
    tool: 'fake',
    operation: 'fake',
    params: {},
    inputs: {},
    outDir: join(tempDirectory, 'out'),
    tmpDir: join(tempDirectory, 'tmp'),
    command,
    ...overrides,
  };
}

/**
 * Runs a promise expected to reject and returns its CutwrightError.
 *
 * @param promise - Runner promise expected to reject with a CutwrightError.
 * @returns The CutwrightError the runner threw.
 */
async function captureCutwrightError(promise: Promise<unknown>): Promise<CutwrightError> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  if (!(caught instanceof CutwrightError)) {
    throw new Error('Expected runBridgeNode to throw a CutwrightError.');
  }
  return caught;
}

describe('bridgeToolCommand (architecture section 6)', () => {
  it('builds the frozen uv command for a tool operation', () => {
    expect(bridgeToolCommand('echo', 'echo')).toEqual({
      executable: 'uv',
      args: [
        'run',
        '--frozen',
        '--project',
        'py/tools/echo',
        'python',
        '-m',
        'echo.cutwright_node',
        'echo',
      ],
    });
  });

  it('maps a hyphenated tool directory to its Python package name', () => {
    expect(bridgeToolCommand('voice-clean', 'clean')).toEqual({
      executable: 'uv',
      args: [
        'run',
        '--frozen',
        '--project',
        'py/tools/voice-clean',
        'python',
        '-m',
        'voice_clean.cutwright_node',
        'clean',
      ],
    });
  });
});

describe('runBridgeNode with the echo tool', () => {
  it('round trips one request to one response and forwards its log line', async () => {
    const logs: BridgeLogLine[] = [];
    const outDir = join(tempDirectory, 'out');
    const tmpDir = join(tempDirectory, 'tmp');

    const response = await runBridgeNode({
      tool: 'echo',
      operation: 'echo',
      params: { text: 'hello', repeat: 2 },
      inputs: {},
      outDir,
      tmpDir,
      cwd: repoRoot,
      timeoutMs: 180_000,
      env: { CUTWRIGHT_BRIDGE_TEST: '1' },
      onLog: (line) => {
        logs.push(line);
      },
    });

    expect(response.protocol).toBe(1);
    expect(response.ok).toBe(true);
    expect(response.tool_version).toBe('0.1.0');
    expect(response.findings).toEqual([]);
    const outputPath = response.outputs.output;
    expect(outputPath).toBe(join(outDir, 'echo.txt'));
    if (outputPath === undefined) {
      throw new Error('Expected the echo tool to report an output path.');
    }
    expect(readFileSync(outputPath, 'utf8')).toBe('hellohello');
    expect(existsSync(join(tmpDir, 'echo.txt'))).toBe(false);
    expect(logs).toEqual([
      { level: 'info', msg: 'Echo operation running.', operation: 'echo', repeat: 2 },
    ]);
  }, 180_000);
});

describe('runBridgeNode with fake tools', () => {
  it('returns a well-formed response and forwards only JSON log lines', async () => {
    const logs: BridgeLogLine[] = [];
    const command = writeFakeTool('ok', {
      stderrLines: [
        JSON.stringify({ level: 'info', msg: 'fake start', step: 1 }),
        'plain diagnostic text',
        JSON.stringify({ level: 'info' }),
      ],
      response: {
        protocol: 1,
        ok: true,
        outputs: { result: 'r.txt' },
        findings: [],
        tool_version: '9.9.9',
      },
    });

    const response = await runBridgeNode(
      fakeOptions(command, {
        onLog: (line) => {
          logs.push(line);
        },
      }),
    );

    expect(response.ok).toBe(true);
    expect(response.outputs).toEqual({ result: 'r.txt' });
    expect(logs).toEqual([{ level: 'info', msg: 'fake start', step: 1 }]);
  });

  it('returns an ok:false response from exit 1 with its error finding intact', async () => {
    const command = writeFakeTool('tool-failure', {
      exitCode: 1,
      response: {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          {
            code: 'CR-E2001',
            severity: 'error',
            message: 'Fake tool refused the input.',
            hint: 'Fix the fake input.',
          },
        ],
        tool_version: '9.9.9',
      },
    });

    const response = await runBridgeNode(fakeOptions(command));

    expect(response.ok).toBe(false);
    expect(response.findings[0]?.code).toBe('CR-E2001');
    expect(response.findings[0]?.message).toBe('Fake tool refused the input.');
  });

  it('maps a crash exit to CR-E2001 with the stderr tail in data', async () => {
    const command = writeFakeTool('crash', {
      exitCode: 3,
      stderrLines: ['first diagnostic'],
      stderrTailText: 'boom-no-newline',
    });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.exitCode).toBe(3);
    expect(error.finding.data?.stderrTail).toEqual(['first diagnostic', 'boom-no-newline']);
    expect(error.finding.message).toContain('boom-no-newline');
    expect(error.finding.data?.detail).toContain('boom-no-newline');
  });

  it('attaches the stderr tail to an ok:false response for the calling node', async () => {
    const command = writeFakeTool('tool-failure-stderr', {
      exitCode: 1,
      stderrLines: ['plain stderr failure line'],
      response: {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          {
            code: 'CR-E2001',
            severity: 'error',
            message: 'Bridge operation fake failed in the tool.',
            hint: 'Fix the fake tool.',
            data: { error: 'plain stderr failure line' },
          },
        ],
        tool_version: '9.9.9',
      },
    });

    const response = await runBridgeNode(fakeOptions(command));

    expect(response.ok).toBe(false);
    expect(response.stderrTail).toEqual(['plain stderr failure line']);
  });

  it('redacts secret-shaped values when summarizing tool stderr', () => {
    expect(sanitizeToolDetail('failed with api_key=supersecretvalue and sk-abcdefgh1234')).toBe(
      'failed with api_key=[redacted] and [redacted]',
    );
    expect(summarizeStderrTail(['', '  ', 'CUDA failed with error out of memory'])).toBe(
      'CUDA failed with error out of memory',
    );
  });

  it('redacts secrets in structured log lines before forwarding them', async () => {
    const logs: BridgeLogLine[] = [];
    const secret = 'supersecretvalue';
    const command = writeFakeTool('log-secret', {
      stderrLines: [
        JSON.stringify({
          level: 'info',
          msg: `calling upstream with api_key=${secret}`,
          detail: { nested: [`token=${secret}`, { authorization: `Bearer ${secret}` }] },
          other: 'keep-me',
        }),
      ],
      response: {
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '9.9.9',
      },
    });

    await runBridgeNode(
      fakeOptions(command, {
        onLog: (line) => {
          logs.push(line);
        },
      }),
    );

    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(logs[0]?.other).toBe('keep-me');
    expect(JSON.stringify(logs)).toContain('[redacted]');
  });

  it('redacts secrets in finding messages, nested data and the attached stderr tail', async () => {
    const secret = 'supersecretvalue';
    const command = writeFakeTool('finding-secret', {
      exitCode: 1,
      stderrLines: [`upstream replied token=${secret}`],
      response: {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          {
            code: 'CR-E2001',
            severity: 'error',
            message: `Upstream refused api_key=${secret}.`,
            hint: 'Fix the upstream key.',
            data: { nested: { headers: [`Authorization: Bearer ${secret}`] } },
          },
        ],
        tool_version: '9.9.9',
      },
    });

    const response = await runBridgeNode(fakeOptions(command));

    expect(JSON.stringify(response)).not.toContain(secret);
    expect(response.stderrTail?.join('\n')).not.toContain(secret);
    expect(JSON.stringify(response.findings)).toContain('[redacted]');
  });

  it('redacts secrets in crash stderr data and raw stdout snippets', async () => {
    const secret = 'supersecretvalue';
    const crash = writeFakeTool('crash-secret', {
      exitCode: 3,
      stderrLines: [`failed password=${secret}`],
    });
    const crashError = await captureCutwrightError(runBridgeNode(fakeOptions(crash)));
    expect(JSON.stringify(crashError.finding)).not.toContain(secret);

    const badJson = writeFakeTool('bad-json-secret', {
      stdoutText: `not json password=${secret}\n`,
    });
    const jsonError = await captureCutwrightError(runBridgeNode(fakeOptions(badJson)));
    expect(JSON.stringify(jsonError.finding)).not.toContain(secret);
    expect(jsonError.finding.data?.reason).toBe('invalid-json');
  });

  it('maps a missing executable to CR-E2001', async () => {
    const missing = join(tempDirectory, 'missing-tool-binary');

    const error = await captureCutwrightError(
      runBridgeNode(fakeOptions({ executable: missing, args: [] })),
    );

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('spawn-failed');
    expect(String(error.finding.data?.error)).toContain('ENOENT');
  });

  it('maps non-JSON stdout on exit 0 to CR-E2001', async () => {
    const command = writeFakeTool('bad-json', { stdoutText: 'not json\n' });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('invalid-json');
    expect(error.finding.data?.exitCode).toBe(0);
  });

  it('maps extra stdout output after the response to CR-E2001', async () => {
    const valid = JSON.stringify({
      protocol: 1,
      ok: true,
      outputs: {},
      findings: [],
      tool_version: '9.9.9',
    });
    const command = writeFakeTool('extra-stdout', { stdoutText: `${valid}\nextra output\n` });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('invalid-json');
  });

  it('maps a response missing a required field to CR-E2001', async () => {
    const command = writeFakeTool('bad-shape', {
      response: { protocol: 1, ok: true, outputs: {}, findings: [] },
    });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('invalid-response');
    expect(JSON.stringify(error.finding.data?.issues)).toContain('tool_version');
  });

  it('maps exit 0 with ok:false to CR-E2001 as an exit mismatch', async () => {
    const command = writeFakeTool('exit0-okfalse', {
      response: {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [{ code: 'CR-E2001', severity: 'error', message: 'No.', hint: 'Fix it.' }],
        tool_version: '9.9.9',
      },
    });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('exit-mismatch');
    expect(error.finding.data?.exitCode).toBe(0);
  });

  it('maps exit 1 with ok:true to CR-E2001 as an exit mismatch', async () => {
    const command = writeFakeTool('exit1-oktrue', {
      exitCode: 1,
      response: { protocol: 1, ok: true, outputs: {}, findings: [], tool_version: '9.9.9' },
    });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('exit-mismatch');
    expect(error.finding.data?.exitCode).toBe(1);
  });

  it('maps exit 1 with ok:false but no error finding to CR-E2001', async () => {
    const command = writeFakeTool('exit1-warning', {
      exitCode: 1,
      response: {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          { code: 'CR-W2001', severity: 'warning', message: 'Careful.', hint: 'Read it.' },
        ],
        tool_version: '9.9.9',
      },
    });

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command)));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('exit-mismatch');
  });

  it('maps a timeout to CR-E2002', async () => {
    const command = writeFakeTool('hang', { hang: true, stderrLines: ['still running'] });

    const error = await captureCutwrightError(
      runBridgeNode(fakeOptions(command, { timeoutMs: 120, killGraceMs: 60 })),
    );

    expect(error.finding.code).toBe('CR-E2002');
    expect(error.finding.data?.timeoutMs).toBe(120);
    expect(error.finding.data?.stderrTail).toEqual(['still running']);
  });

  it('escalates to SIGKILL when a timed-out tool ignores SIGTERM', async () => {
    const command = writeFakeTool('stubborn', { hang: true, ignoreSigterm: true });

    const error = await captureCutwrightError(
      runBridgeNode(fakeOptions(command, { timeoutMs: 120, killGraceMs: 60 })),
    );

    expect(error.finding.code).toBe('CR-E2002');
  }, 15_000);

  it('maps an abort signal to CR-E2001 naming the abort', async () => {
    const controller = new AbortController();
    const command = writeFakeTool('abort-hang', { hang: true });
    setTimeout(() => {
      controller.abort();
    }, 80);

    const error = await captureCutwrightError(
      runBridgeNode(
        fakeOptions(command, { signal: controller.signal, timeoutMs: 5000, killGraceMs: 60 }),
      ),
    );

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.aborted).toBe(true);
  });

  it('does not spawn the tool when the signal is already aborted', async () => {
    const markerPath = join(tempDirectory, 'marker.txt');
    const controller = new AbortController();
    controller.abort();
    const command = writeFakeTool('already-aborted', {
      markerPath,
      response: { protocol: 1, ok: true, outputs: {}, findings: [], tool_version: '9.9.9' },
    });

    const error = await captureCutwrightError(
      runBridgeNode(fakeOptions(command, { signal: controller.signal })),
    );

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.aborted).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
  });

  it('rejects unserializable params as CR-E2001 before spawning', async () => {
    const markerPath = join(tempDirectory, 'marker.txt');
    const command = writeFakeTool('never-runs', {
      markerPath,
      response: { protocol: 1, ok: true, outputs: {}, findings: [], tool_version: '9.9.9' },
    });
    const params: Record<string, unknown> = {};
    params.self = params;

    const error = await captureCutwrightError(runBridgeNode(fakeOptions(command, { params })));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('unserializable-request');
    expect(existsSync(markerPath)).toBe(false);
  });

  it('maps an oversized stdout response to a typed output-too-large error', async () => {
    const command = writeFakeTool('oversized', {
      stdoutText: 'x'.repeat(100_000),
    });

    const error = await captureCutwrightError(
      runBridgeNode(fakeOptions(command, { stdoutMaxBytes: 1024, timeoutMs: 10_000 })),
    );

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data?.reason).toBe('output-too-large');
    expect(error.finding.data?.limitExceeded).toBe('stdout');
  });

  it('spawns the tool in the repository root when cwd is omitted (round 4, finding 5)', async () => {
    // Every Python kind shares the runner default, so pin it here at
    // the bridge level instead of only through one node's real-bridge
    // test: the frozen uv command names its project repo-relative, so
    // a wrong default cwd breaks every tool run from an edit folder.
    const cwdMarkerPath = join(tempDirectory, 'cwd.txt');
    const command = writeFakeTool('records-cwd', {
      cwdMarkerPath,
      response: {
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '9.9.9',
      },
    });

    const response = await runBridgeNode(fakeOptions(command));

    expect(response.ok).toBe(true);
    expect(readFileSync(cwdMarkerPath, 'utf8')).toBe(repoRoot);
  });

  it('passes a memory cap through to the spawn helper', async () => {
    const command = writeFakeTool('capped', {
      response: { protocol: 1, ok: true, outputs: {}, findings: [], tool_version: '9.9.9' },
    });

    const response = await runBridgeNode(fakeOptions(command, { memoryMb: 16_384 }));

    expect(response.ok).toBe(true);
  });
});
