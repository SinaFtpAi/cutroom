import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Logger, NodeKind, Plan, PortType } from '@cutwright/core';
import { NodeKindRegistry, executePlan, outputAssetKey } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AlignParamsSchema, createAlignNode } from '../src/align.js';
import { TranscribeParamsSchema, createTranscribeNode } from '../src/transcribe.js';
import { VoiceCleanParamsSchema, createVoiceCleanNode } from '../src/voice-clean.js';
import { VoiceEnhanceParamsSchema, createVoiceEnhanceNode } from '../src/voice-enhance.js';

/**
 * Executor-level regression tests for the four Python-backed nodes
 * (R5b P2 finding 1): a successful tool run publishes into the tool's
 * `out_dir`, so every node must stage that folder inside its
 * `ctx.tmpDir`. The executor refuses outputs outside the node's
 * temporary directory, so running each kind through `executePlan` with
 * a fake bridge runner (which, like the real Python tools, writes its
 * finished output into `outDir`) proves the staging and the publish
 * transaction agree.
 */

/** Silent logger handed to executor runs. */
const silentLogger: Logger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/** Fake locks that resolve immediately, so executor tests never contend. */
const fakeLocks = {
  acquireHeavy: (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

let testDirectory = '';

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), 'cutwright-python-nodes-executor-'));
});

afterEach(() => {
  rmSync(testDirectory, { recursive: true, force: true });
});

/**
 * Builds one input asset backed by a real scratch file.
 *
 * @param name - File name for the asset payload.
 * @returns The asset, with the hash the executor feeds cache keys.
 */
function scratchAsset(name: string): Asset {
  const path = join(testDirectory, name);
  writeFileSync(path, `${name} bytes`);
  return {
    key: `${name}-key`,
    type: name.endsWith('.json') ? 'words' : 'audio',
    path,
    sha256: 'a'.repeat(64),
    bytes: 10,
    producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
  };
}

/**
 * Builds a fake bridge runner that mimics a Python tool: it writes its
 * finished output into the request's `outDir` and reports that path.
 *
 * @param outputName - Output port name the tool reports.
 * @param fileName - File name written into `outDir`.
 * @returns The fake runner function.
 */
function fakeToolRunner(
  outputName: string,
  fileName: string,
): (options: RunBridgeOptions) => Promise<BridgeResponse> {
  return (options: RunBridgeOptions): Promise<BridgeResponse> => {
    mkdirSync(options.outDir, { recursive: true });
    const outputPath = join(options.outDir, fileName);
    writeFileSync(outputPath, `${fileName} payload`);
    return Promise.resolve({
      protocol: 1,
      ok: true,
      outputs: { [outputName]: outputPath },
      findings: [],
      tool_version: '0.1.0',
    });
  };
}

/**
 * Runs one single-node plan for `kind` through the executor.
 *
 * @param kind - Node kind under test, built around a fake bridge runner.
 * @param params - Parsed node params for the plan spec.
 * @param inputs - Plan inputs by port name (asset keys).
 * @param inputAssets - Supplied assets by key.
 * @returns The published output asset of the node's first output port.
 */
async function runSingleNode<P, O extends Record<string, PortType>>(
  kind: NodeKind<P, O>,
  params: P,
  inputs: Record<string, string>,
  inputAssets: Record<string, Asset>,
): Promise<Asset> {
  const nodeId = 'only-node';
  const plan: Plan = {
    nodes: [{ id: nodeId, kind: kind.kind, params, inputs }],
    edges: [],
    targets: [nodeId],
  };
  const workDir = join(testDirectory, 'work');
  const outcome = await executePlan(plan, {
    registry: new NodeKindRegistry([kind]),
    editDir: join(testDirectory, 'edit'),
    workDir,
    inputAssets,
    jobs: 1,
    memoryBudgetMb: 20_000,
    rate: { num: 30, den: 1 },
    log: silentLogger,
    locks: fakeLocks,
  });
  expect(outcome.exitCode).toBe(0);
  const outputPort = Object.keys(kind.outputs)[0] ?? '';
  const published = outcome.assets[outputAssetKey(nodeId, outputPort)];
  if (published === undefined) {
    throw new Error('executor published no output asset');
  }
  expect(existsSync(published.path)).toBe(true);
  return published;
}

describe('Python-backed nodes through the executor (R5b P2 finding 1)', () => {
  it('transcribe stages its output inside tmpDir and publishes', async () => {
    const audio = scratchAsset('take.wav');
    const kind = createTranscribeNode(fakeToolRunner('transcript', 'transcript.json'));
    const published = await runSingleNode(
      kind,
      TranscribeParamsSchema.parse({}),
      { audio: audio.key },
      { [audio.key]: audio },
    );
    expect(published.type).toBe('words');
    expect(readFileSync(published.path, 'utf8')).toBe('transcript.json payload');
  });

  it('align stages its output inside tmpDir and publishes', async () => {
    const audio = scratchAsset('take.wav');
    const transcript = scratchAsset('transcript.json');
    const kind = createAlignNode(fakeToolRunner('words', 'words.json'));
    const published = await runSingleNode(
      kind,
      AlignParamsSchema.parse({}),
      { audio: audio.key, transcript: transcript.key },
      { [audio.key]: audio, [transcript.key]: transcript },
    );
    expect(published.type).toBe('words');
    expect(readFileSync(published.path, 'utf8')).toBe('words.json payload');
  });

  it('voice-clean stages its output inside tmpDir and publishes', async () => {
    const audio = scratchAsset('take.wav');
    const kind = createVoiceCleanNode(fakeToolRunner('cleaned', 'clean.wav'));
    const published = await runSingleNode(
      kind,
      VoiceCleanParamsSchema.parse({}),
      { audio: audio.key },
      { [audio.key]: audio },
    );
    expect(published.type).toBe('audio');
    expect(readFileSync(published.path, 'utf8')).toBe('clean.wav payload');
  });

  it('voice-enhance stages its output inside tmpDir and publishes', async () => {
    const audio = scratchAsset('take.wav');
    const kind = createVoiceEnhanceNode(fakeToolRunner('enhanced', 'enhanced.wav'));
    const published = await runSingleNode(
      kind,
      VoiceEnhanceParamsSchema.parse({}),
      { audio: audio.key },
      { [audio.key]: audio },
    );
    expect(published.type).toBe('audio');
    expect(readFileSync(published.path, 'utf8')).toBe('enhanced.wav payload');
  });
});
