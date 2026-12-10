import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import type { SetupCheckOutput } from '../src/index.js';

import {
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

/**
 * Builds one setup.sh `--check-only --json` tool record for fake runs.
 *
 * @param overrides - Fields to set for this tool.
 * @returns The tool record as setup.sh prints it.
 */
function toolRecord(overrides: {
  ok: boolean;
  version: string | null;
  minimum: string;
  installHint: string;
  required: boolean;
}): Record<string, unknown> {
  return { ...overrides };
}

/**
 * Builds a fake setup-check runner returning one canned JSON document.
 *
 * @param overallOk - The document's top-level `ok` flag.
 * @param tools - Tool records keyed by tool name.
 * @returns The runner to inject into `CliIO`.
 */
function fakeSetupCheck(
  overallOk: boolean,
  tools: Record<string, Record<string, unknown>>,
): () => Promise<SetupCheckOutput> {
  const stdout = `${JSON.stringify({ ok: overallOk, tools })}\n`;
  return (): Promise<SetupCheckOutput> =>
    Promise.resolve({ exitCode: overallOk ? 0 : 1, stdout, stderr: '' });
}

/** A fully healthy machine: every required tool present, GPU present too. */
const healthyRunner = fakeSetupCheck(true, {
  node: toolRecord({
    ok: true,
    version: '22.22.3',
    minimum: '22.0.0',
    installHint: 'Install Node 22: see docs/setup.md',
    required: true,
  }),
  ffmpeg: toolRecord({
    ok: true,
    version: '7.1',
    minimum: '6.0',
    installHint: 'sudo apt install -y ffmpeg',
    required: true,
  }),
});

/** The same machine without a GPU: optional tools fail, required pass. */
const noGpuRunner = fakeSetupCheck(true, {
  node: toolRecord({
    ok: true,
    version: '22.22.3',
    minimum: '22.0.0',
    installHint: 'Install Node 22: see docs/setup.md',
    required: true,
  }),
  'nvidia-smi': toolRecord({
    ok: false,
    version: null,
    minimum: '535.0.0',
    installHint: 'Install the NVIDIA driver for GPU tools; the CPU fallback needs nothing.',
    required: false,
  }),
});

/** A machine missing Node: a required tool below its minimum. */
const missingNodeRunner = fakeSetupCheck(false, {
  node: toolRecord({
    ok: false,
    version: null,
    minimum: '22.0.0',
    installHint: 'Install Node 22 LTS, for example with nvm or the NodeSource package.',
    required: true,
  }),
});

describe('cutroom doctor (stub over setup.sh --check-only --json)', () => {
  it('envelopes a healthy machine with no findings', async () => {
    const captured = captureCli({ runSetupCheck: healthyRunner });
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('doctor');
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toEqual([]);
    const result = resultRecord(capturedEnvelope);
    expect(result.ok).toBe(true);
    const tools = asRecord(result.tools, 'doctor tools');
    expect(asRecord(tools.node, 'node tool')).toMatchObject({ ok: true, version: '22.22.3' });
  });

  it('reports a missing optional GPU tool as info, not failure', async () => {
    const captured = captureCli({ runSetupCheck: noGpuRunner });
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toHaveLength(1);
    const optionalFinding = capturedEnvelope.findings[0];
    expect(optionalFinding?.code).toBe('CR-I9001');
    expect(optionalFinding?.severity).toBe('info');
    expect(optionalFinding?.data?.tool).toBe('nvidia-smi');
    expect(optionalFinding?.hint).toContain('NVIDIA driver');
  });

  it('reports a missing required tool as an error with its install hint', async () => {
    const captured = captureCli({ runSetupCheck: missingNodeRunner });
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    const requiredFinding = capturedEnvelope.findings.find((item) => item.code === 'CR-E9001');
    expect(requiredFinding).toBeDefined();
    expect(requiredFinding?.data?.tool).toBe('node');
    expect(requiredFinding?.data?.minimum).toBe('22.0.0');
    expect(requiredFinding?.hint).toContain('NodeSource');
    expect(requiredFinding?.message).toContain('node');
  });

  it('maps a setup check that cannot run to CR-E9002', async () => {
    const captured = captureCli({
      runSetupCheck: (): Promise<SetupCheckOutput> =>
        Promise.reject(new Error('spawn bash ENOENT')),
    });
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E9002']);
  });

  it('maps unparseable setup output to CR-E9002', async () => {
    const captured = captureCli({
      runSetupCheck: (): Promise<SetupCheckOutput> =>
        Promise.resolve({
          exitCode: 0,
          stdout: 'this is not json\n',
          stderr: '',
        }),
    });
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E9002']);
  });

  it('says --fix repairs nothing in this stub', async () => {
    const captured = captureCli({ runSetupCheck: healthyRunner });
    const exitCode = await runCli(['doctor', '--fix', '--json'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-I9002']);
  });

  it('maps malformed setup documents to CR-E9002', async () => {
    const malformedOutputs = [
      '{"ok":true}\n',
      '{"ok":true,"tools":{"node":{"ok":"yes","version":null,"minimum":"22","installHint":"x","required":true}}}\n',
      '{"ok":true,"tools":{"node":"broken"}}\n',
    ];
    for (const stdout of malformedOutputs) {
      const captured = captureCli({
        runSetupCheck: (): Promise<SetupCheckOutput> =>
          Promise.resolve({ exitCode: 0, stdout, stderr: '' }),
      });
      const exitCode = await runCli(['doctor', '--json'], captured.io);
      expect(exitCode, stdout).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(
        capturedEnvelope.findings.map((item) => item.code),
        stdout,
      ).toEqual(['CR-E9002']);
    }
  });

  it('spawns the real setup.sh from the checkout root by default', async () => {
    const fakeRepoDir = makeTempDir();
    try {
      const toolJson =
        '{"node":{"ok":true,"version":"22.22.3","minimum":"22.0.0","installHint":"install node","required":true}}';
      writeTextFile(
        join(fakeRepoDir, 'setup.sh'),
        `#!/usr/bin/env bash\nprintf '%s\\n' '{"ok":true,"tools":${toolJson}}'\n`,
      );
      const captured = captureCli({ repoRoot: fakeRepoDir });
      const exitCode = await runCli(['doctor', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.ok).toBe(true);
      const tools = asRecord(resultRecord(capturedEnvelope).tools, 'spawned tools');
      expect(asRecord(tools.node, 'spawned node tool').ok).toBe(true);
    } finally {
      removeTempDir(fakeRepoDir);
    }
  });

  it('exits 130 when the run is interrupted during the check', async () => {
    const controller = new AbortController();
    controller.abort();
    const captured = captureCli({
      runSetupCheck: (): Promise<SetupCheckOutput> =>
        Promise.reject(new Error('AbortError: the operation was aborted')),
    });
    captured.io.signal = controller.signal;
    const exitCode = await runCli(['doctor', '--json'], captured.io);
    expect(exitCode).toBe(130);
    expect(parseEnvelopeJson(captured.stdoutText()).findings.map((item) => item.code)).toEqual([
      'CR-E9002',
    ]);
  });

  it('prints the missing tool and its install command in human mode', async () => {
    const captured = captureCli({ runSetupCheck: missingNodeRunner });
    const exitCode = await runCli(['doctor'], captured.io);
    expect(exitCode).toBe(1);
    const output = captured.stdoutText();
    expect(output).toContain('CR-E9001');
    expect(output).toContain('NodeSource');
    expect(output).toContain('doctor: failed');
  });
});
