import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeLogLine, BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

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
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-music-'));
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
  rate: { num: number; den: number } = { num: 30, den: 1 },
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
    rate,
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

  it('rejects a section whose end does not follow its start', () => {
    expect(() =>
      MusicParamsSchema.parse({ sectionStartSeconds: 5, sectionEndSeconds: 2 }),
    ).toThrow();
    expect(() =>
      MusicParamsSchema.parse({ sectionStartSeconds: 5, sectionEndSeconds: 5 }),
    ).toThrow();
    expect(MusicParamsSchema.parse({ sectionEndSeconds: 0.5 }).sectionStartSeconds).toBe(0);
  });

  it('pins the wire schema the bridge mirror and Python model enforce', () => {
    // Parity guard (review P6.02): the bridge package may not import
    // this schema (architecture section 2 direction), so its contract
    // test pins a hand mirror against the Python model while this
    // golden pins the TS schema itself. Editing a bound, default or
    // type on either side alone now fails one of the two tests; a
    // deliberate change updates both. The section-order refine is
    // invisible to JSON Schema, so it stays pinned behaviourally in
    // the test above.
    expect(z.toJSONSchema(MusicParamsSchema)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        sectionStartSeconds: { default: 0, type: 'number', minimum: 0 },
        sectionEndSeconds: { type: 'number', exclusiveMinimum: 0 },
        durationSeconds: { type: 'number', exclusiveMinimum: 0 },
        beatsPerBar: { default: 4, type: 'integer', minimum: 2, maximum: 16 },
        crossfadeSeconds: { default: 0.01, type: 'number', exclusiveMinimum: 0 },
        kickThreshold: { default: 0.3, type: 'number', minimum: 0, maximum: 1 },
        fps: { default: 30, type: 'number', exclusiveMinimum: 0 },
      },
      required: ['sectionStartSeconds', 'beatsPerBar', 'crossfadeSeconds', 'kickThreshold', 'fps'],
      additionalProperties: false,
    });
  });
});

describe('music node kind', () => {
  it('declares the build operation ports and deterministic resources', () => {
    expect(musicNode.kind).toBe('music');
    expect(musicNode.version).toBe('1');
    expect(musicNode.inputs).toEqual({ audio: 'audio' });
    expect(musicNode.outputs).toEqual({ bed: 'audio', hits: 'json' });
    expect(musicNode.deterministic).toBe(true);
    expect(musicNode.resources).toEqual({ heavy: true, memoryMb: 2048 });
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

  it('stamps hit frames at the context rate, not the params fps', async () => {
    const input = fakeInputAsset();
    const params = MusicParamsSchema.parse({
      sectionStartSeconds: 12.657,
      sectionEndSeconds: 38.071,
      durationSeconds: 93.8,
      beatsPerBar: 8,
      fps: 24,
    });
    const { context } = fakeContext(params, { audio: input }, { num: 30000, den: 1001 });
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      writeFileSync(join(options.outDir, 'bed.wav'), 'bed-audio-bytes');
      writeFileSync(join(options.outDir, 'music-hits.json'), '{"kicks":[[0,1]]}');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {
          bed: join(options.outDir, 'bed.wav'),
          hits: join(options.outDir, 'music-hits.json'),
        },
        findings: [],
        tool_version: '0.1.0',
      });
    };

    await createMusicNode(runner).execute(context);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ fps: 30000 / 1001 });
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

    const error = await captureCutwrightError(createMusicNode(runner).execute(context));

    expect(error.finding).toEqual(failure);
    // Like the sibling bridge nodes, error findings are thrown, not sunk:
    // only non-error findings reach the context sink.
    expect(findings).toEqual([]);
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

    const error = await captureCutwrightError(createMusicNode(runner).execute(context));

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
    const bedError = await captureCutwrightError(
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
    const hitsError = await captureCutwrightError(
      createMusicNode(runnerWithoutHits).execute(context),
    );
    expect(hitsError.finding.code).toBe('CR-E2001');
    expect(hitsError.finding.message).toContain('hits');
  });
});
