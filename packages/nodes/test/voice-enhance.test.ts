import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { VoiceEnhanceParams } from '../src/voice-enhance.js';
import {
  VoiceEnhanceParamsSchema,
  createVoiceEnhanceNode,
  voiceEnhanceNode,
} from '../src/voice-enhance.js';

/**
 * One log call captured from a fake node context.
 */
interface CapturedLog {
  /** Logger method name, such as `info`. */
  level: string;
  /** Message passed to the logger. */
  message: string;
}

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-voice-enhance-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Builds one input audio asset backed by a real file in the temp folder.
 *
 * @returns The fake input asset.
 */
function fakeInputAsset(): Asset {
  const inputPath = join(tempDirectory, 'take.wav');
  writeFileSync(inputPath, 'raw-audio-bytes');
  return {
    key: 'input-asset-key',
    type: 'audio',
    path: inputPath,
    sha256: 'a'.repeat(64),
    bytes: 15,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured logs and findings.
 *
 * @param params - Validated voice-enhance params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its log and finding sinks fill.
 */
function fakeContext(
  params: VoiceEnhanceParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<VoiceEnhanceParams>; logs: CapturedLog[]; findings: Finding[] } {
  const logs: CapturedLog[] = [];
  const findings: Finding[] = [];
  const record =
    (level: string) =>
    (message: string): void => {
      logs.push({ level, message });
    };
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  mkdirSync(join(tempDirectory, 'out'), { recursive: true });
  mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
  const context: NodeContext<VoiceEnhanceParams> = {
    params,
    inputs,
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
  return { context, logs, findings };
}

/**
 * Runs a promise expected to reject and returns its CutwrightError.
 *
 * @param promise - Node execution expected to fail.
 * @returns The CutwrightError the execution threw.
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
    throw new Error('Expected the node execution to throw a CutwrightError.');
  }
  return caught;
}

describe('VoiceEnhanceParamsSchema', () => {
  it('defaults to the MossFormer2 model and accepts an override', () => {
    expect(VoiceEnhanceParamsSchema.parse({})).toEqual({ model: 'MossFormer2_SE_48K' });
    expect(VoiceEnhanceParamsSchema.parse({ model: 'OtherModel' })).toEqual({
      model: 'OtherModel',
    });
  });

  it('rejects an empty model name and unknown params', () => {
    expect(() => VoiceEnhanceParamsSchema.parse({ model: '' })).toThrow();
    expect(() => VoiceEnhanceParamsSchema.parse({ models: 'x' })).toThrow();
  });
});

describe('voice-enhance node kind', () => {
  it('declares a GPU enhancement that is off in base presets', () => {
    expect(voiceEnhanceNode.kind).toBe('voice-enhance');
    expect(voiceEnhanceNode.version).toBe('1');
    expect(voiceEnhanceNode.inputs).toEqual({ audio: 'audio' });
    expect(voiceEnhanceNode.outputs).toEqual({ enhanced: 'audio' });
    expect(voiceEnhanceNode.resources.heavy).toBe(true);
    expect(voiceEnhanceNode.resources.gpu).toBe('required');
    expect(voiceEnhanceNode.resources.memoryMb).toBeGreaterThan(0);
    expect(voiceEnhanceNode.deterministic).toBe(false);
  });

  it('runs the voiceenhance enhance operation and hashes the output', async () => {
    const input = fakeInputAsset();
    const { context, findings } = fakeContext({ model: 'MossFormer2_SE_48K' }, { audio: input });
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      const enhancedPath = join(options.outDir, 'enhanced.wav');
      writeFileSync(enhancedPath, 'enhanced-bytes');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { enhanced: enhancedPath },
        findings: [],
        tool_version: '0.1.0',
      });
    };

    const assets = await createVoiceEnhanceNode(runner).execute(context);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.tool).toBe('voiceenhance');
    expect(call?.operation).toBe('enhance');
    expect(call?.params).toEqual({ model: 'MossFormer2_SE_48K' });
    expect(call?.inputs).toEqual({ audio: input.path });
    expect(call?.outDir).toBe(join(tempDirectory, 'tmp', 'bridge-out'));
    const expectedSha256 = createHash('sha256')
      .update(readFileSync(join(tempDirectory, 'tmp', 'bridge-out', 'enhanced.wav')))
      .digest('hex');
    expect(assets.enhanced.path).toBe(join(tempDirectory, 'tmp', 'bridge-out', 'enhanced.wav'));
    expect(assets.enhanced.sha256).toBe(expectedSha256);
    expect(assets.enhanced.type).toBe('audio');
    expect(assets.enhanced.producedBy).toEqual({
      node: 'voice-enhance',
      kind: 'voice-enhance',
      kindVersion: '1',
      inputs: ['input-asset-key'],
    });
    expect(findings).toEqual([]);
  });

  it('refuses to run without the audio input asset', async () => {
    const { context } = fakeContext({ model: 'MossFormer2_SE_48K' }, {});
    let runnerCalls = 0;
    const runner = (): Promise<BridgeResponse> => {
      runnerCalls += 1;
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
      });
    };

    const error = await captureCutwrightError(createVoiceEnhanceNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(runnerCalls).toBe(0);
  });
});
