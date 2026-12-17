import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeLogLine, BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { VoiceCleanParams } from '../src/voice-clean.js';
import {
  VoiceCleanParamsSchema,
  createVoiceCleanNode,
  voiceCleanNode,
} from '../src/voice-clean.js';

/**
 * One log call captured from a fake node context.
 */
interface CapturedLog {
  /** Logger method name, such as `info`. */
  level: string;
  /** Message passed to the logger. */
  message: string;
  /** Metadata passed to the logger, when any. */
  meta: Record<string, unknown> | undefined;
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
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-voice-clean-'));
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
 * @param params - Validated voice-clean params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its log and finding sinks fill.
 */
function fakeContext(
  params: VoiceCleanParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<VoiceCleanParams>; logs: CapturedLog[]; findings: Finding[] } {
  const logs: CapturedLog[] = [];
  const findings: Finding[] = [];
  const record =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      logs.push({ level, message, meta });
    };
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  mkdirSync(join(tempDirectory, 'out'), { recursive: true });
  mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
  const context: NodeContext<VoiceCleanParams> = {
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

describe('VoiceCleanParamsSchema', () => {
  it('defaults loudnorm off and keeps an explicit true', () => {
    expect(VoiceCleanParamsSchema.parse({})).toEqual({ loudnorm: false });
    expect(VoiceCleanParamsSchema.parse({ loudnorm: true })).toEqual({ loudnorm: true });
  });

  it('rejects unknown params', () => {
    expect(() => VoiceCleanParamsSchema.parse({ loudnormd: true })).toThrow();
  });
});

describe('voice-clean node kind', () => {
  it('declares the clean operation ports and heavy resources', () => {
    expect(voiceCleanNode.kind).toBe('voice-clean');
    expect(voiceCleanNode.version).toBe('1');
    expect(voiceCleanNode.inputs).toEqual({ audio: 'audio' });
    expect(voiceCleanNode.outputs).toEqual({ cleaned: 'audio' });
    expect(voiceCleanNode.resources.heavy).toBe(true);
    expect(voiceCleanNode.resources.memoryMb).toBeGreaterThan(0);
    expect(voiceCleanNode.deterministic).toBe(true);
  });

  it('runs the voiceclean clean operation and hashes the cleaned file', async () => {
    const input = fakeInputAsset();
    const { context, logs, findings } = fakeContext({ loudnorm: true }, { audio: input });
    const calls: RunBridgeOptions[] = [];
    const warning: Finding = {
      code: 'CR-W0001',
      severity: 'warning',
      message: 'The take is quiet.',
      hint: 'Consider more makeup gain.',
    };
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      options.onLog?.({ level: 'info', msg: 'Cleaning chunks.', chunk: 1 } satisfies BridgeLogLine);
      const cleanedPath = join(options.outDir, 'clean.wav');
      writeFileSync(cleanedPath, 'cleaned-audio-bytes');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { cleaned: cleanedPath },
        findings: [warning],
        tool_version: '0.1.0',
      });
    };
    const node = createVoiceCleanNode(runner);

    const assets = await node.execute(context);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.tool).toBe('voiceclean');
    expect(call?.operation).toBe('clean');
    expect(call?.params).toEqual({ loudnorm: true });
    expect(call?.inputs).toEqual({ audio: input.path });
    expect(call?.outDir).toBe(join(tempDirectory, 'tmp', 'bridge-out'));
    expect(call?.tmpDir).toBe(join(tempDirectory, 'tmp'));
    expect(call?.signal).toBe(context.signal);
    const expectedSha256 = createHash('sha256')
      .update(readFileSync(join(tempDirectory, 'tmp', 'bridge-out', 'clean.wav')))
      .digest('hex');
    expect(assets.cleaned).toEqual({
      key: expectedSha256,
      type: 'audio',
      path: join(tempDirectory, 'tmp', 'bridge-out', 'clean.wav'),
      sha256: expectedSha256,
      bytes: 19,
      producedBy: {
        node: 'voice-clean',
        kind: 'voice-clean',
        kindVersion: '1',
        inputs: ['input-asset-key'],
      },
    });
    expect(findings).toEqual([warning]);
    expect(logs.some((entry) => entry.message === 'Cleaning chunks.')).toBe(true);
  });

  it('throws the tool error finding when the operation fails', async () => {
    const input = fakeInputAsset();
    const { context, findings } = fakeContext({ loudnorm: false }, { audio: input });
    const failure: Finding = {
      code: 'CR-E2001',
      severity: 'error',
      message: 'FFmpeg could not read the audio.',
      hint: 'Fix the input file.',
    };
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [failure],
        tool_version: '0.1.0',
      });

    const error = await captureCutwrightError(createVoiceCleanNode(runner).execute(context));

    expect(error.finding).toEqual(failure);
    expect(findings).toEqual([failure]);
  });

  it('refuses to run without the audio input asset', async () => {
    const { context } = fakeContext({ loudnorm: false }, {});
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

    const error = await captureCutwrightError(createVoiceCleanNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('audio');
    expect(runnerCalls).toBe(0);
  });

  it('throws when a successful response names no cleaned output', async () => {
    const input = fakeInputAsset();
    const { context } = fakeContext({ loudnorm: false }, { audio: input });
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
      });

    const error = await captureCutwrightError(createVoiceCleanNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(existsSync(join(tempDirectory, 'tmp', 'bridge-out', 'clean.wav'))).toBe(false);
  });
});
