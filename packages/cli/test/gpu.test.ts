import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { finding } from '@cutwright/core';
import type { LockHandle, Locks } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { COMMANDS, runCli } from '../src/index.js';
import { gpuDrainCommand } from '../src/commands/gpu.js';
import type { ToolBridgeOptions, ToolBridgeResult } from '../src/render.js';

import {
  asArray,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Tests for `cutwright gpu submit|status|drain` (task P8.14, features
 * F-12/F-13): a sandboxed submit writes one validated allowlisted job
 * request to the workspace queue file, the host drain executes it
 * under the GPU lock through the bridge runner seam and writes the
 * result back, and unsafe payloads are refused with the registered
 * `CR-E9230` finding before anything runs.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';

beforeEach(() => {
  workspaceDir = makeTempDir('cutwright-gpu-cli-');
  writeWorkspaceFixture(workspaceDir);
});

afterEach(() => {
  removeTempDir(workspaceDir);
});

/** Queue file path inside the scratch workspace. */
function queueFilePath(): string {
  return join(workspaceDir, '.cutwright', 'gpu-queue.jsonl');
}

/**
 * Fake machine locks recording whether the GPU lock is held, so a
 * drain test can prove bridge execution happens only inside it.
 */
class FakeLocks implements Locks {
  /** True between GPU lock acquisition and release. */
  gpuHeld = false;

  /**
   * Takes the fake heavy lock (never used by the gpu queue).
   *
   * @returns A no-op held lock.
   */
  acquireHeavy(): Promise<LockHandle> {
    return Promise.resolve({ path: 'fake-heavy.lock', release: () => Promise.resolve() });
  }

  /**
   * Takes the fake GPU lock and marks it held until release.
   *
   * @returns The held fake GPU lock.
   */
  acquireGpu(): Promise<LockHandle> {
    this.gpuHeld = true;
    return Promise.resolve({
      path: 'fake-gpu.lock',
      release: (): Promise<void> => {
        this.gpuHeld = false;
        return Promise.resolve();
      },
    });
  }

  /**
   * Takes a fake run lock (never used by the gpu queue).
   *
   * @returns A no-op held lock.
   */
  acquireRunLock(): Promise<LockHandle> {
    return Promise.resolve({ path: 'fake-run.lock', release: () => Promise.resolve() });
  }
}

/**
 * Runs one `gpu` subcommand in `--json` mode and returns its exit
 * code and validated envelope.
 *
 * @param args - Arguments after `cutwright gpu`.
 * @returns The exit code and the parsed envelope.
 */
async function runGpuJson(args: readonly string[]): Promise<{
  exitCode: number;
  envelope: ReturnType<typeof parseEnvelopeJson>;
}> {
  const capture = captureCli({ cwd: workspaceDir });
  const exitCode = await runCli(['gpu', ...args, '--json'], capture.io);
  return { exitCode, envelope: parseEnvelopeJson(capture.stdoutText()) };
}

describe('cutwright gpu command data', () => {
  it('records the gpu submit, status and drain flags', () => {
    const submit = COMMANDS.find((command) => command.name === 'gpu submit');
    const status = COMMANDS.find((command) => command.name === 'gpu status');
    const drain = COMMANDS.find((command) => command.name === 'gpu drain');
    expect(submit?.args).toBe('<matte|transcribe|depth|segment>');
    expect(submit?.flags.map((flag) => flag.name)).toEqual([
      '--input',
      '--param',
      '--output-dir',
      '--queue',
      '--memory-mb',
    ]);
    expect(submit?.flags.find((flag) => flag.name === '--input')?.multiple).toBe(true);
    expect(status?.flags.map((flag) => flag.name)).toEqual(['--queue']);
    expect(drain?.flags.map((flag) => flag.name)).toEqual(['--queue']);
  });
});

describe('cutwright gpu submit and status', () => {
  it('writes a validated allowlisted job request that status reads back as pending', async () => {
    const submitted = await runGpuJson([
      'submit',
      'matte',
      '--input',
      'video=footage/reel.mp4',
      '--param',
      'device=auto',
      '--param',
      'maxFrames=120',
      '--output-dir',
      'gpu-out/matte',
    ]);

    expect(submitted.exitCode).toBe(0);
    expect(submitted.envelope.ok).toBe(true);
    const result = resultRecord(submitted.envelope);
    const job = result.job as Record<string, unknown>;
    expect(job.kind).toBe('matte');
    expect(job.inputs).toEqual({ video: 'footage/reel.mp4' });
    expect(job.params).toEqual({ device: 'auto', maxFrames: 120 });

    expect(existsSync(queueFilePath())).toBe(true);
    const lines = readFileSync(queueFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe('submit');

    const status = await runGpuJson(['status']);
    expect(status.exitCode).toBe(0);
    const jobs = asArray(resultRecord(status.envelope).jobs, 'gpu status jobs');
    expect(jobs).toHaveLength(1);
    const firstJob = jobs[0] as Record<string, unknown>;
    expect(firstJob.kind).toBe('matte');
    expect(firstJob.status).toBe('pending');
  });

  it('refuses a non-allowlisted kind with CR-E9230 and writes no queue file', async () => {
    const refused = await runGpuJson([
      'submit',
      'encode',
      '--input',
      'video=footage/reel.mp4',
      '--output-dir',
      'gpu-out/encode',
    ]);

    expect(refused.exitCode).not.toBe(0);
    expect(refused.envelope.findings.map((item) => item.code)).toContain('CR-E9230');
    expect(existsSync(queueFilePath())).toBe(false);
  });

  it('refuses an escaping input path with CR-E9230 and writes no queue file', async () => {
    const refused = await runGpuJson([
      'submit',
      'matte',
      '--input',
      'video=../outside.mp4',
      '--output-dir',
      'gpu-out/matte',
    ]);

    expect(refused.exitCode).not.toBe(0);
    expect(refused.envelope.findings.map((item) => item.code)).toContain('CR-E9230');
    expect(existsSync(queueFilePath())).toBe(false);
  });
});

describe('cutwright gpu drain', () => {
  it('executes the queued job under the GPU lock through the bridge seam and records done', async () => {
    const submitted = await runGpuJson([
      'submit',
      'matte',
      '--input',
      'video=footage/reel.mp4',
      '--param',
      'device=auto',
      '--output-dir',
      'gpu-out/matte',
    ]);
    expect(submitted.exitCode).toBe(0);

    const locks = new FakeLocks();
    const seenOptions: ToolBridgeOptions[] = [];
    const heldDuringCalls: boolean[] = [];
    const toolRunner = (options: ToolBridgeOptions): Promise<ToolBridgeResult> => {
      seenOptions.push(options);
      heldDuringCalls.push(locks.gpuHeld);
      return Promise.resolve({
        ok: true,
        outputs: { alpha: join(options.outDir, 'alpha.mp4') },
        findings: [],
      });
    };

    const outcome = await gpuDrainCommand(
      {},
      { cwd: workspaceDir, env: {}, repoRoot: workspaceDir, locks, toolRunner },
    );

    expect(outcome.findings).toEqual([]);
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.tool).toBe('mattehq');
    expect(seenOptions[0]?.operation).toBe('matte');
    expect(seenOptions[0]?.inputs).toEqual({ video: join(workspaceDir, 'footage/reel.mp4') });
    expect(seenOptions[0]?.params).toEqual({ device: 'auto' });
    expect(seenOptions[0]?.outDir).toBe(join(workspaceDir, 'gpu-out/matte'));
    expect(seenOptions[0]?.memoryMb).toBe(4096);
    expect(heldDuringCalls).toEqual([true]);
    expect(locks.gpuHeld).toBe(false);

    const result = outcome.result as Record<string, unknown>;
    const drainedJobs = asArray(result.drained, 'gpu drained jobs');
    expect(drainedJobs).toHaveLength(1);
    expect((drainedJobs[0] as Record<string, unknown>).status).toBe('done');

    const status = await runGpuJson(['status']);
    const jobs = asArray(resultRecord(status.envelope).jobs, 'gpu status jobs');
    expect((jobs[0] as Record<string, unknown>).status).toBe('done');
  });

  it('forwards a --memory-mb override submitted through the CLI to the bridge runner', async () => {
    const submitted = await runGpuJson([
      'submit',
      'matte',
      '--input',
      'video=footage/reel.mp4',
      '--output-dir',
      'gpu-out/matte',
      '--memory-mb',
      '6144',
    ]);
    expect(submitted.exitCode).toBe(0);
    expect((resultRecord(submitted.envelope).job as Record<string, unknown>).memoryMb).toBe(6144);

    const locks = new FakeLocks();
    const seenOptions: ToolBridgeOptions[] = [];
    const toolRunner = (options: ToolBridgeOptions): Promise<ToolBridgeResult> => {
      seenOptions.push(options);
      return Promise.resolve({ ok: true, outputs: {}, findings: [] });
    };

    const outcome = await gpuDrainCommand(
      {},
      { cwd: workspaceDir, env: {}, repoRoot: workspaceDir, locks, toolRunner },
    );

    expect(outcome.findings).toEqual([]);
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.memoryMb).toBe(6144);
  });

  it('records a failed result and surfaces the tool finding when the bridge call fails', async () => {
    const submitted = await runGpuJson([
      'submit',
      'transcribe',
      '--input',
      'audio=audio/take.wav',
      '--output-dir',
      'gpu-out/transcribe',
    ]);
    expect(submitted.exitCode).toBe(0);

    const locks = new FakeLocks();
    const toolRunner = (): Promise<ToolBridgeResult> =>
      Promise.resolve({
        ok: false,
        outputs: {},
        findings: [
          finding('CR-E2001', {
            message: 'The transcribe tool failed.',
            data: { reason: 'tool-failed' },
          }),
        ],
      });

    const outcome = await gpuDrainCommand(
      {},
      { cwd: workspaceDir, env: {}, repoRoot: workspaceDir, locks, toolRunner },
    );

    expect(outcome.findings.map((item) => item.code)).toContain('CR-E2001');
    const result = outcome.result as Record<string, unknown>;
    const drainedJobs = asArray(result.drained, 'gpu drained jobs');
    expect((drainedJobs[0] as Record<string, unknown>).status).toBe('failed');

    const status = await runGpuJson(['status']);
    const jobs = asArray(resultRecord(status.envelope).jobs, 'gpu status jobs');
    expect((jobs[0] as Record<string, unknown>).status).toBe('failed');
  });

  it('never executes a rogue entry written straight into the queue file', async () => {
    const submitted = await runGpuJson([
      'submit',
      'depth',
      '--input',
      'video=footage/reel.mp4',
      '--param',
      'cueRanges=[{"startFrame":0,"endFrame":90}]',
      '--output-dir',
      'gpu-out/depth',
    ]);
    expect(submitted.exitCode).toBe(0);

    const rogueLine = JSON.stringify({
      type: 'submit',
      job: {
        id: 'job-rogue-1',
        kind: 'shell',
        inputs: { video: 'footage/reel.mp4' },
        params: { command: 'id' },
        outputDir: 'gpu-out/shell',
        createdAt: '2026-12-17T00:00:00.000Z',
      },
    });
    writeFileSync(queueFilePath(), `${rogueLine}\n`, { flag: 'a' });

    const locks = new FakeLocks();
    const seenTools: string[] = [];
    const seenParams: Record<string, unknown>[] = [];
    const toolRunner = (options: ToolBridgeOptions): Promise<ToolBridgeResult> => {
      seenTools.push(options.tool);
      seenParams.push(options.params);
      return Promise.resolve({ ok: true, outputs: { depth: 'depth.mp4' }, findings: [] });
    };

    const outcome = await gpuDrainCommand(
      {},
      { cwd: workspaceDir, env: {}, repoRoot: workspaceDir, locks, toolRunner },
    );

    expect(seenTools).toEqual(['depth']);
    expect(seenParams).toEqual([{ cueRanges: [{ startFrame: 0, endFrame: 90 }] }]);
    expect(outcome.findings.map((item) => item.code)).toContain('CR-E9230');
  });
});
