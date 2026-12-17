import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';

import {
  TRANSCRIBE_MEMORY_MB,
  TranscribeParamsSchema,
  createTranscribeNode,
  transcribeNode,
} from '../src/transcribe.js';
import type { TranscribeParams } from '../src/transcribe.js';

/**
 * The `transcribe` node kind (task P2.07): a thin bridge caller that runs
 * the Python `transcribe` operation and stamps its `transcript.json`
 * output as a `words` asset. The bridge runner is injected so these tests
 * exercise the node's own mapping, errors and asset stamping without
 * spawning Python; the real round trip runs under `@real`.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder for transcripts and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-transcribe-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the input audio asset the node consumes.
 *
 * @returns A fixed audio asset pointing at a real scratch file.
 */
function audioAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'take.wav');
  writeFileSync(path, 'fake audio');
  return {
    key: 'audio-key',
    type: 'audio',
    path,
    sha256: 'a'.repeat(64),
    bytes: 10,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * One recorded log call from the context logger stub.
 */
interface RecordedLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  meta: Record<string, unknown> | undefined;
}

/**
 * Builds a node context with recording log and findings sinks.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name, usually the audio asset.
 * @returns The context plus the recorded log lines and findings.
 */
function makeContext(
  params: TranscribeParams,
  inputs: Record<string, Asset>,
): {
  ctx: NodeContext<TranscribeParams>;
  logs: RecordedLog[];
  findings: Finding[];
  tmpDir: string;
  outDir: string;
} {
  const root = scratchDir();
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const logs: RecordedLog[] = [];
  const findings: Finding[] = [];
  const record =
    (level: RecordedLog['level']) =>
    (message: string, meta?: Record<string, unknown>): void => {
      logs.push({ level, message, meta });
    };
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<TranscribeParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: {
      acquireHeavy: lock,
      acquireGpu: lock,
      acquireRunLock: lock,
    },
  };
  return { ctx, logs, findings, tmpDir, outDir };
}

/**
 * A fake bridge runner that records its options and writes one transcript.
 *
 * @param response - Response fields besides the output path it writes.
 * @returns The fake runner plus a getter for the captured options.
 */
function fakeRunner(response: { ok: boolean; findings: Finding[]; writeOutput?: boolean }): {
  runner: (options: RunBridgeOptions) => Promise<BridgeResponse>;
  captured: RunBridgeOptions | null;
} {
  let captured: RunBridgeOptions | null = null;
  const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
    captured = options;
    const transcriptPath = join(options.outDir, 'transcript.json');
    if (response.writeOutput ?? true) {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(transcriptPath, '{"engine":"taraneh"}\n');
    }
    return Promise.resolve({
      protocol: 1,
      ok: response.ok,
      outputs: response.writeOutput === false ? {} : { transcript: transcriptPath },
      findings: response.findings,
      tool_version: '0.1.0',
    });
  };
  return {
    runner,
    get captured(): RunBridgeOptions | null {
      return captured;
    },
  };
}

/**
 * Builds one warning finding for bridge responses.
 *
 * @returns A warning finding object.
 */
function warningFinding(): Finding {
  return {
    code: 'CR-W2001',
    severity: 'warning',
    message: 'A warning from the tool.',
    hint: 'No action needed.',
  };
}

/**
 * Builds one error finding for bridge responses.
 *
 * @returns An error finding object.
 */
function errorFinding(): Finding {
  return {
    code: 'CR-E2001',
    severity: 'error',
    message: 'The tool failed.',
    hint: 'Fix the tool inputs.',
  };
}

describe('transcribe node kind (P2.07)', () => {
  it('declares the frozen kind shape', () => {
    expect(transcribeNode.kind).toBe('transcribe');
    expect(transcribeNode.inputs).toEqual({ audio: 'audio' });
    expect(transcribeNode.outputs).toEqual({ transcript: 'words' });
    // The gemini path talks to a cloud model, so the kind can never promise
    // byte-identical outputs across runs (constitution C3 exception).
    expect(transcribeNode.deterministic).toBe(false);
    expect(transcribeNode.resources).toEqual({
      heavy: true,
      gpu: 'optional',
      memoryMb: TRANSCRIBE_MEMORY_MB,
    });
    expect(createTranscribeNode().kind).toBe('transcribe');
  });

  it('defaults params to the local engine on auto device', () => {
    expect(TranscribeParamsSchema.parse({})).toEqual({
      engine: 'local',
      device: 'auto',
      allowCpuFallback: true,
    });
    expect(
      TranscribeParamsSchema.parse({ engine: 'gemini', model: 'google/gemini-3.8-flash' }),
    ).toEqual({
      engine: 'gemini',
      model: 'google/gemini-3.8-flash',
      device: 'auto',
      allowCpuFallback: true,
    });
    expect(() => TranscribeParamsSchema.parse({ engine: 'whisper' })).toThrow();
    expect(() => TranscribeParamsSchema.parse({ model: '' })).toThrow();
  });

  it('runs the bridge operation and stamps the transcript asset', async () => {
    const audio = audioAsset();
    const params = TranscribeParamsSchema.parse({ engine: 'gemini', model: 'recorded/model' });
    const { ctx, logs, tmpDir } = makeContext(params, { audio });
    const stagingDir = join(tmpDir, 'bridge-out');
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createTranscribeNode(fake.runner);

    const assets = await node.execute(ctx);

    const options = fake.captured;
    if (options === null) {
      throw new Error('fake runner was not called');
    }
    expect(options.tool).toBe('transcribe');
    expect(options.operation).toBe('transcribe');
    expect(options.params).toEqual({
      engine: 'gemini',
      model: 'recorded/model',
      device: 'auto',
      allowCpuFallback: true,
    });
    expect(options.inputs).toEqual({ audio: audio.path });
    expect(options.outDir).toBe(stagingDir);
    expect(options.memoryMb).toBe(TRANSCRIBE_MEMORY_MB);
    expect(options.signal).toBe(ctx.signal);

    const content = readFileSync(join(stagingDir, 'transcript.json'));
    expect(assets.transcript.type).toBe('words');
    expect(assets.transcript.path).toBe(join(stagingDir, 'transcript.json'));
    expect(assets.transcript.bytes).toBe(content.byteLength);
    expect(assets.transcript.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(assets.transcript.key).toBe(assets.transcript.sha256);
    expect(assets.transcript.producedBy).toEqual({
      node: 'transcribe',
      kind: 'transcribe',
      kindVersion: transcribeNode.version,
      inputs: ['audio-key'],
    });
    expect(logs).toEqual([]);
  });

  it('forwards bridge log lines to the context logger by level', async () => {
    const params = TranscribeParamsSchema.parse({});
    const { ctx, logs } = makeContext(params, { audio: audioAsset() });
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createTranscribeNode((options) => {
      options.onLog?.({ level: 'warn', msg: 'careful', detail: 'x' });
      options.onLog?.({ level: 'error', msg: 'broken' });
      options.onLog?.({ level: 'debug', msg: 'trace' });
      options.onLog?.({ level: 'info', msg: 'started' });
      options.onLog?.({ level: 'verbose', msg: 'other' });
      return fake.runner(options);
    });

    await node.execute(ctx);

    expect(logs).toEqual([
      { level: 'warn', message: 'careful', meta: { detail: 'x' } },
      { level: 'error', message: 'broken', meta: undefined },
      { level: 'debug', message: 'trace', meta: undefined },
      { level: 'info', message: 'started', meta: undefined },
      { level: 'info', message: 'other', meta: undefined },
    ]);
  });

  it('omits an unset model from the bridge params', async () => {
    const params = TranscribeParamsSchema.parse({ engine: 'local' });
    const { ctx } = makeContext(params, { audio: audioAsset() });
    const fake = fakeRunner({ ok: true, findings: [] });

    await createTranscribeNode(fake.runner).execute(ctx);

    expect(fake.captured?.params).toEqual({
      engine: 'local',
      device: 'auto',
      allowCpuFallback: true,
    });
    expect(fake.captured?.params).not.toHaveProperty('model');
  });

  it('forwards warning findings and still returns the asset', async () => {
    const params = TranscribeParamsSchema.parse({});
    const { ctx, findings } = makeContext(params, { audio: audioAsset() });
    const warning = warningFinding();
    const fake = fakeRunner({ ok: true, findings: [warning] });

    const assets = await createTranscribeNode(fake.runner).execute(ctx);

    expect(findings).toEqual([warning]);
    expect(assets.transcript.type).toBe('words');
  });

  it('throws the tool error finding when the bridge reports failure', async () => {
    const params = TranscribeParamsSchema.parse({ engine: 'gemini' });
    const { ctx } = makeContext(params, { audio: audioAsset() });
    const error = errorFinding();
    const fake = fakeRunner({ ok: false, findings: [error] });
    const node = createTranscribeNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001', message: 'The tool failed.' },
    });
    await expect(node.execute(ctx)).rejects.toBeInstanceOf(CutwrightError);
  });

  it("surfaces a failing tool's stderr in the thrown error", async () => {
    const params = TranscribeParamsSchema.parse({ engine: 'local' });
    const { ctx } = makeContext(params, { audio: audioAsset() });
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [errorFinding()],
        tool_version: '0.1.0',
        stderrTail: ['loading weights', 'CUDA failed with error out of memory'],
      });

    const caught: unknown = await createTranscribeNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (!(caught instanceof CutwrightError)) {
      throw new Error('Expected the node to throw a CutwrightError.');
    }
    expect(caught.finding.code).toBe('CR-E2001');
    expect(caught.finding.message).toContain('CUDA failed with error out of memory');
    expect(String(caught.finding.data?.detail)).toContain('CUDA failed with error out of memory');
  });

  it('puts stderr in the fallback error when the tool names no error finding', async () => {
    const params = TranscribeParamsSchema.parse({ engine: 'local' });
    const { ctx } = makeContext(params, { audio: audioAsset() });
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
        stderrTail: ['plain stderr failure line'],
      });

    const caught: unknown = await createTranscribeNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (!(caught instanceof CutwrightError)) {
      throw new Error('Expected the node to throw a CutwrightError.');
    }
    expect(caught.finding.code).toBe('CR-E2001');
    expect(caught.finding.message).toContain('plain stderr failure line');
    expect(caught.finding.data?.detail).toBe('plain stderr failure line');
    expect(caught.finding.data?.stderrTail).toEqual(['plain stderr failure line']);
  });

  it('throws when the audio input asset is missing', async () => {
    const params = TranscribeParamsSchema.parse({});
    const { ctx } = makeContext(params, {});
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createTranscribeNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    expect(fake.captured).toBeNull();
  });

  it('throws when the bridge response has no transcript output', async () => {
    const params = TranscribeParamsSchema.parse({});
    const { ctx } = makeContext(params, { audio: audioAsset() });
    const fake = fakeRunner({ ok: true, findings: [], writeOutput: false });
    const node = createTranscribeNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('throws when the transcript output cannot be read', async () => {
    const params = TranscribeParamsSchema.parse({});
    const { ctx, outDir } = makeContext(params, { audio: audioAsset() });
    const node = createTranscribeNode(() =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { transcript: join(outDir, 'missing.json') },
        findings: [],
        tool_version: '0.1.0',
      } satisfies BridgeResponse),
    );

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });
});
