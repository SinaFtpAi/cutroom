import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';

import { ALIGN_MEMORY_MB, AlignParamsSchema, alignNode, createAlignNode } from '../src/align.js';
import type { AlignParams } from '../src/align.js';

/**
 * The `align` node kind (task P2.08): a thin bridge caller that runs the
 * Python `align` operation over an `audio` and a `transcript` input and
 * stamps its finished `words.json` as a `words` asset. The bridge runner
 * is injected so these tests exercise the node's own mapping, errors and
 * asset stamping without spawning Python; the real round trip runs under
 * `@real` against reel 15.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder for inputs and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-align-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the input assets the node consumes.
 *
 * @returns Fixed audio and transcript assets pointing at real scratch files.
 */
function inputAssets(): { audio: Asset; transcript: Asset } {
  const dir = scratchDir();
  const audioPath = join(dir, 'take.wav');
  const transcriptPath = join(dir, 'transcript.json');
  writeFileSync(audioPath, 'fake audio');
  writeFileSync(transcriptPath, '{"words":[]}\n');
  const producedBy = { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] };
  return {
    audio: {
      key: 'audio-key',
      type: 'audio',
      path: audioPath,
      sha256: 'a'.repeat(64),
      bytes: 10,
      producedBy,
    },
    transcript: {
      key: 'transcript-key',
      type: 'words',
      path: transcriptPath,
      sha256: 'b'.repeat(64),
      bytes: 14,
      producedBy,
    },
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
 * @param inputs - Input assets by port name.
 * @returns The context plus the recorded log lines and findings.
 */
function makeContext(
  params: AlignParams,
  inputs: Record<string, Asset>,
): {
  ctx: NodeContext<AlignParams>;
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
  const ctx: NodeContext<AlignParams> = {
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
 * A fake bridge runner that records its options and writes one words file.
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
    const wordsPath = join(options.outDir, 'words.json');
    if (response.writeOutput ?? true) {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(wordsPath, '{"words":[]}\n');
    }
    return Promise.resolve({
      protocol: 1,
      ok: response.ok,
      outputs: response.writeOutput === false ? {} : { words: wordsPath },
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
 * Builds one envelope warning finding for bridge responses.
 *
 * @returns A warning finding object.
 */
function envelopeWarning(): Finding {
  return {
    code: 'CR-W5101',
    severity: 'warning',
    message: 'A word starts after the voice envelope onset.',
    hint: 'Listen at the onset and check the word time.',
    location: { seconds: 2.5 },
    data: { lateBySeconds: 0.5 },
  };
}

/**
 * Builds one error finding for bridge responses.
 *
 * @returns An error finding object.
 */
function errorFinding(): Finding {
  return {
    code: 'CR-E5102',
    severity: 'error',
    message: 'The tool failed.',
    hint: 'Fix the tool inputs.',
  };
}

describe('align node kind (P2.08)', () => {
  it('declares the frozen kind shape', () => {
    expect(alignNode.kind).toBe('align');
    expect(alignNode.inputs).toEqual({ audio: 'audio', transcript: 'words' });
    expect(alignNode.outputs).toEqual({ words: 'words' });
    // Forced alignment against a local model is deterministic: the same
    // audio, transcript and model version give the same word times.
    expect(alignNode.deterministic).toBe(true);
    expect(alignNode.resources).toEqual({
      heavy: true,
      gpu: 'optional',
      memoryMb: ALIGN_MEMORY_MB,
    });
    expect(createAlignNode().kind).toBe('align');
  });

  it('defaults params to auto device with CPU fallback allowed', () => {
    expect(AlignParamsSchema.parse({})).toEqual({ device: 'auto', allowCpuFallback: true });
    expect(AlignParamsSchema.parse({ device: 'cpu', allowCpuFallback: false })).toEqual({
      device: 'cpu',
      allowCpuFallback: false,
    });
    expect(() => AlignParamsSchema.parse({ device: 'tpu' })).toThrow();
  });

  it('runs the bridge operation and stamps the words asset', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({ device: 'cuda' });
    const { ctx, logs, tmpDir } = makeContext(params, { audio, transcript });
    const stagingDir = join(tmpDir, 'bridge-out');
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createAlignNode(fake.runner);

    const assets = await node.execute(ctx);

    const options = fake.captured;
    if (options === null) {
      throw new Error('fake runner was not called');
    }
    expect(options.tool).toBe('align');
    expect(options.operation).toBe('align');
    expect(options.params).toEqual({ device: 'cuda', allowCpuFallback: true });
    expect(options.inputs).toEqual({ audio: audio.path, transcript: transcript.path });
    expect(options.outDir).toBe(stagingDir);
    expect(options.memoryMb).toBe(ALIGN_MEMORY_MB);
    expect(options.signal).toBe(ctx.signal);

    const content = readFileSync(join(stagingDir, 'words.json'));
    expect(assets.words.type).toBe('words');
    expect(assets.words.path).toBe(join(stagingDir, 'words.json'));
    expect(assets.words.bytes).toBe(content.byteLength);
    expect(assets.words.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(assets.words.key).toBe(assets.words.sha256);
    expect(assets.words.producedBy).toEqual({
      node: 'align',
      kind: 'align',
      kindVersion: alignNode.version,
      inputs: ['audio-key', 'transcript-key'],
    });
    expect(logs).toEqual([]);
  });

  it('forwards bridge log lines to the context logger by level', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx, logs } = makeContext(params, { audio, transcript });
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createAlignNode((options) => {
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

  it('forwards the envelope warning and still returns the asset', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx, findings } = makeContext(params, { audio, transcript });
    const warning = envelopeWarning();
    const fake = fakeRunner({ ok: true, findings: [warning] });

    const assets = await createAlignNode(fake.runner).execute(ctx);

    expect(findings).toEqual([warning]);
    expect(assets.words.type).toBe('words');
  });

  it('throws the tool error finding when the bridge reports failure', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx } = makeContext(params, { audio, transcript });
    const error = errorFinding();
    const fake = fakeRunner({ ok: false, findings: [error] });
    const node = createAlignNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E5102', message: 'The tool failed.' },
    });
    await expect(node.execute(ctx)).rejects.toBeInstanceOf(CutwrightError);
  });

  it('throws when the audio input asset is missing', async () => {
    const { transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx } = makeContext(params, { transcript });
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createAlignNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    expect(fake.captured).toBeNull();
  });

  it('throws when the transcript input asset is missing', async () => {
    const { audio } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx } = makeContext(params, { audio });
    const fake = fakeRunner({ ok: true, findings: [] });
    const node = createAlignNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    expect(fake.captured).toBeNull();
  });

  it('throws when the bridge response has no words output', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx } = makeContext(params, { audio, transcript });
    const fake = fakeRunner({ ok: true, findings: [], writeOutput: false });
    const node = createAlignNode(fake.runner);

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('throws when the words output cannot be read', async () => {
    const { audio, transcript } = inputAssets();
    const params = AlignParamsSchema.parse({});
    const { ctx, outDir } = makeContext(params, { audio, transcript });
    const node = createAlignNode(() =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { words: join(outDir, 'missing.json') },
        findings: [],
        tool_version: '0.1.0',
      } satisfies BridgeResponse),
    );

    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });
});
