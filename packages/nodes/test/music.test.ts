import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeLogLine, BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MusicParams } from '../src/music.js';
import { MusicParamsSchema, createMusicNode, musicNode } from '../src/music.js';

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
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-music-'));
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
  const inputPath = join(tempDirectory, 'track.wav');
  writeFileSync(inputPath, 'track-audio-bytes');
  return {
    key: 'input-asset-key',
    type: 'audio',
    path: inputPath,
    sha256: 'b'.repeat(64),
    bytes: 17,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured logs and findings.
 *
 * @param params - Validated music params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its log and finding sinks fill.
 */
function fakeContext(
  params: MusicParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<MusicParams>; logs: CapturedLog[]; findings: Finding[] } {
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
  const context: NodeContext<MusicParams> = {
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
 * Builds fake params with the kit defaults spelled out.
 *
 * @returns The validated music params.
 */
function fakeParams(): MusicParams {
  return MusicParamsSchema.parse({
    sectionStartSeconds: 12.657,
    sectionEndSeconds: 38.071,
    durationSeconds: 93.8,
    beatsPerBar: 8,
  });
}

/**
 * Runs a promise expected to reject and returns its CutroomError.
 *
 * @param promise - Node execution expected to fail.
 * @returns The CutroomError the execution threw.
 */
async function captureCutroomError(promise: Promise<unknown>): Promise<CutroomError> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutroomError);
  if (!(caught instanceof CutroomError)) {
    throw new Error('Expected the node execution to throw a CutroomError.');
  }
  return caught;
}

describe('MusicParamsSchema', () => {
  it('defaults to the kit crossfade, kick threshold and 30 fps', () => {
    expect(MusicParamsSchema.parse({})).toEqual({
      sectionStartSeconds: 0,
      beatsPerBar: 4,
      crossfadeSeconds: 0.01,
      kickThreshold: 0.3,
      fps: 30,
    });
  });

  it('rejects unknown params and out-of-range values', () => {
    expect(() => MusicParamsSchema.parse({ beatPerBar: 4 })).toThrow();
    expect(() => MusicParamsSchema.parse({ kickThreshold: 1.5 })).toThrow();
    expect(() => MusicParamsSchema.parse({ beatsPerBar: 1 })).toThrow();
  });
});

describe('music node kind', () => {
  it('declares the build operation ports and deterministic resources', () => {
    expect(musicNode.kind).toBe('music');
    expect(musicNode.version).toBe('1');
    expect(musicNode.inputs).toEqual({ audio: 'audio' });
    expect(musicNode.outputs).toEqual({ bed: 'audio', hits: 'json' });
    expect(musicNode.deterministic).toBe(true);
    expect(musicNode.resources.memoryMb).toBeGreaterThan(0);
  });

  it('runs the music build operation at the context rate and stamps both assets', async () => {
    const input = fakeInputAsset();
    const { context, logs, findings } = fakeContext(fakeParams(), { audio: input });
    const calls: RunBridgeOptions[] = [];
    const warning: Finding = {
      code: 'CR-W0001',
      severity: 'warning',
      message: 'The section is quiet at the head.',
      hint: 'Pick a louder section.',
    };
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      options.onLog?.({ level: 'info', msg: 'Fitting beats.' } satisfies BridgeLogLine);
      writeFileSync(join(options.outDir, 'bed.wav'), 'bed-audio-bytes');
      writeFileSync(join(options.outDir, 'music-hits.json'), '{"kicks":[[0,1]],"beat_s":0.39}');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {
          bed: join(options.outDir, 'bed.wav'),
          hits: join(options.outDir, 'music-hits.json'),
        },
        findings: [warning],
        tool_version: '0.1.0',
      });
    };
    const node = createMusicNode(runner);

    const assets = await node.execute(context);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.tool).toBe('music');
    expect(call?.operation).toBe('build');
    expect(call?.params).toEqual({
      sectionStartSeconds: 12.657,
      sectionEndSeconds: 38.071,
      durationSeconds: 93.8,
      beatsPerBar: 8,
      crossfadeSeconds: 0.01,
      kickThreshold: 0.3,
      fps: 30,
    });
    expect(call?.inputs).toEqual({ audio: input.path });
    const expectedBedSha256 = createHash('sha256')
      .update(readFileSync(join(tempDirectory, 'tmp', 'bridge-out', 'bed.wav')))
      .digest('hex');
    expect(assets.bed).toEqual({
      key: expectedBedSha256,
      type: 'audio',
      path: join(tempDirectory, 'tmp', 'bridge-out', 'bed.wav'),
      sha256: expectedBedSha256,
      bytes: 15,
      producedBy: {
        node: 'music',
        kind: 'music',
        kindVersion: '1',
        inputs: ['input-asset-key'],
      },
    });
    expect(assets.hits.type).toBe('json');
    expect(assets.hits.path).toBe(join(tempDirectory, 'tmp', 'bridge-out', 'music-hits.json'));
    expect(findings).toEqual([warning]);
    expect(logs.some((entry) => entry.message === 'Fitting beats.')).toBe(true);
  });

  it('throws the tool error finding when the operation fails', async () => {
    const input = fakeInputAsset();
    const { context, findings } = fakeContext(fakeParams(), { audio: input });
    const failure: Finding = {
      code: 'CR-E2121',
      severity: 'error',
      message: 'No beat grid could be fitted.',
      hint: 'Pick a section with a clear beat.',
    };
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [failure],
        tool_version: '0.1.0',
      });

    const error = await captureCutroomError(createMusicNode(runner).execute(context));

    expect(error.finding).toEqual(failure);
    expect(findings).toEqual([failure]);
  });

  it('refuses to run without the audio input asset', async () => {
    const { context } = fakeContext(fakeParams(), {});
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

    const error = await captureCutroomError(createMusicNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('audio');
    expect(runnerCalls).toBe(0);
  });

  it('throws when a successful response names no bed or no hits output', async () => {
    const input = fakeInputAsset();
    const { context } = fakeContext(fakeParams(), { audio: input });
    const runnerWithoutBed = (options: RunBridgeOptions): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { hits: join(options.outDir, 'music-hits.json') },
        findings: [],
        tool_version: '0.1.0',
      });
    const bedError = await captureCutroomError(
      createMusicNode(runnerWithoutBed).execute(context),
    );
    expect(bedError.finding.code).toBe('CR-E2001');
    expect(bedError.finding.message).toContain('bed');
    expect(existsSync(join(tempDirectory, 'tmp', 'bridge-out', 'bed.wav'))).toBe(false);

    const runnerWithoutHits = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      writeFileSync(join(options.outDir, 'bed.wav'), 'bed-audio-bytes');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { bed: join(options.outDir, 'bed.wav') },
        findings: [],
        tool_version: '0.1.0',
      });
    };
    const hitsError = await captureCutroomError(
      createMusicNode(runnerWithoutHits).execute(context),
    );
    expect(hitsError.finding.code).toBe('CR-E2001');
    expect(hitsError.finding.message).toContain('hits');
  });
});
