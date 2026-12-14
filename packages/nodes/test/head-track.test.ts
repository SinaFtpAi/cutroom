import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HeadTrackParams } from '../src/head-track.js';
import {
  HEAD_TRACK_MEMORY_MB,
  HeadTrackParamsSchema,
  createHeadTrackNode,
  headTrackNode,
} from '../src/head-track.js';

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
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-head-track-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Builds one video asset backed by a real file in the temp folder.
 *
 * @returns The fake input asset.
 */
function fakeVideoAsset(): Asset {
  const inputPath = join(tempDirectory, 'base.mp4');
  writeFileSync(inputPath, 'base-video-bytes');
  return {
    key: 'base-asset-key',
    type: 'video',
    path: inputPath,
    sha256: 'a'.repeat(64),
    bytes: 16,
    producedBy: { node: 'base', kind: 'base', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured logs and findings.
 *
 * @param params - Validated head-track params.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its log and finding sinks fill.
 */
function fakeContext(
  params: HeadTrackParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<HeadTrackParams>; findings: Finding[] } {
  const findings: Finding[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
  const context: NodeContext<HeadTrackParams> = {
    params,
    inputs,
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
    rate: { num: 25, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
  return { context, findings };
}

/**
 * Builds a successful bridge response that writes a head JSON into outDir.
 *
 * @param options - The bridge options the fake runner received.
 * @param body - File text to write as `head.json`.
 * @returns The bridge response naming the written file.
 */
function headResponse(options: RunBridgeOptions, body: string): BridgeResponse {
  const headPath = join(options.outDir, 'head.json');
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(headPath, body);
  return {
    protocol: 1,
    ok: true,
    outputs: { head: headPath },
    findings: [],
    tool_version: '0.1.0',
  };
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

describe('HeadTrackParamsSchema', () => {
  it('defaults to MediaPipe every second frame with a five-frame window', () => {
    expect(HeadTrackParamsSchema.parse({})).toEqual({
      engine: 'mediapipe-face',
      sampleEvery: 2,
      smoothingWindow: 5,
    });
  });

  it('keeps the matte-based engine selectable', () => {
    expect(HeadTrackParamsSchema.parse({ engine: 'matte-head' }).engine).toBe('matte-head');
  });

  it('rejects an even smoothing window and unknown params', () => {
    expect(() => HeadTrackParamsSchema.parse({ smoothingWindow: 4 })).toThrow();
    expect(() => HeadTrackParamsSchema.parse({ engine: 'rvm' })).toThrow();
  });
});

describe('createHeadTrackNode', () => {
  it('runs the headtrack tool on the video and hashes its head JSON', async () => {
    const input = fakeVideoAsset();
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      return Promise.resolve(headResponse(options, '{"version":1}'));
    };
    const node = createHeadTrackNode(runner);
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const result = await node.execute(context);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe('headtrack');
    expect(calls[0]?.operation).toBe('track');
    expect(calls[0]?.params).toEqual({ sample_every: 2, smoothing_window: 5 });
    expect(calls[0]?.inputs).toEqual({ video: input.path });
    expect(calls[0]?.memoryMb).toBe(HEAD_TRACK_MEMORY_MB);
    expect(result.video).toBe(input);
    expect(result.head.type).toBe('json');
    expect(result.head.sha256).toBe(
      createHash('sha256').update(readFileSync(result.head.path)).digest('hex'),
    );
    expect(result.head.producedBy).toEqual({
      node: 'head-track',
      kind: 'head-track',
      kindVersion: '1',
      inputs: [input.key],
    });
  });

  it('keeps the matte-based head as the matte tool head operation', async () => {
    const input = fakeVideoAsset();
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      return Promise.resolve(headResponse(options, '{"frames":[]}'));
    };
    const node = createHeadTrackNode(runner);
    const params = HeadTrackParamsSchema.parse({ engine: 'matte-head' });
    const { context } = fakeContext(params, { video: input });

    await node.execute(context);

    expect(calls[0]?.tool).toBe('matte');
    expect(calls[0]?.operation).toBe('head');
    expect(calls[0]?.params).toEqual({});
    expect(calls[0]?.inputs).toEqual({ alpha: input.path });
  });

  it('fails with CR-E2110 when no video is wired', async () => {
    const node = createHeadTrackNode(() => Promise.reject(new Error('must not run')));
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), {});
    const error = await captureCutroomError(node.execute(context));
    expect(error.finding.code).toBe('CR-E2110');
  });

  it('forwards the tool finding and throws when the tool fails', async () => {
    const input = fakeVideoAsset();
    const toolFinding: Finding = {
      code: 'CR-E2111',
      severity: 'error',
      message: 'The model file is missing.',
      hint: 'Run cutroom doctor --fix.',
    };
    const node = createHeadTrackNode(() =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [toolFinding],
        tool_version: '0.1.0',
        stderrTail: ['boom'],
      }),
    );
    const { context, findings } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const error = await captureCutroomError(node.execute(context));

    expect(findings).toContainEqual(toolFinding);
    expect(error.finding.code).toBe('CR-E2111');
  });

  it('declares the video-in, video-and-head-out contract at its memory cap', () => {
    expect(headTrackNode.kind).toBe('head-track');
    expect(headTrackNode.inputs).toEqual({ video: 'video' });
    expect(headTrackNode.outputs).toEqual({ video: 'video', head: 'json' });
    expect(headTrackNode.resources.memoryMb).toBe(HEAD_TRACK_MEMORY_MB);
  });
});
