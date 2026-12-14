import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MatteBridgeRunner, MatteParams } from '../src/matte.js';
import { MATTE_MEMORY_MB, MatteParamsSchema, createMatteNode, matteNode } from '../src/matte.js';

/**
 * Tests for the range-limited `matte` node kind (task P8.06): params
 * bounds, the frame-to-seconds bridge mapping for one planned range,
 * finding forwarding, and failure mapping, all with a fake runner.
 */

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-matte-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/** Fake locks that resolve immediately, for node contexts in tests. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds one input video asset backed by a real file in the temp folder.
 *
 * @returns The fake input asset.
 */
function fakeInputAsset(): Asset {
  const inputPath = join(tempDirectory, 'take.mp4');
  writeFileSync(inputPath, 'raw-video-bytes');
  return {
    key: 'input-asset-key',
    type: 'video',
    path: inputPath,
    sha256: 'a'.repeat(64),
    bytes: 15,
    producedBy: { node: 'base', kind: 'base', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured findings.
 *
 * @param params - Google-validated matte params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the findings array its sink fills.
 */
function fakeContext(
  params: MatteParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<MatteParams>; findings: Finding[] } {
  const findings: Finding[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  const context: NodeContext<MatteParams> = {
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
  return { context, findings };
}

/**
 * Valid matte params for one 60-frame range at 30 fps.
 *
 * @returns The parsed params.
 */
function validParams(): MatteParams {
  return MatteParamsSchema.parse({
    rate: { num: 30, den: 1 },
    sourceId: 'take-a',
    startFrame: 85,
    endFrame: 145,
  });
}

describe('MatteParamsSchema', () => {
  it('defaults device to auto and allows the CPU fallback', () => {
    expect(validParams()).toMatchObject({ device: 'auto', allowCpuFallback: true });
  });

  it('rejects an empty or inverted range and unknown keys', () => {
    expect(() =>
      MatteParamsSchema.parse({
        rate: { num: 30, den: 1 },
        sourceId: 'take-a',
        startFrame: 145,
        endFrame: 145,
      }),
    ).toThrow();
    expect(() =>
      MatteParamsSchema.parse({
        rate: { num: 30, den: 1 },
        sourceId: 'take-a',
        startFrame: 200,
        endFrame: 145,
      }),
    ).toThrow();
    expect(() => MatteParamsSchema.parse({ ...validParams(), ranges: [] })).toThrow();
  });
});

describe('matte node kind', () => {
  it('declares the planned matte resources and a matte output port', () => {
    expect(matteNode.kind).toBe('matte');
    expect(matteNode.inputs).toEqual({ video: 'video' });
    expect(matteNode.outputs).toEqual({ matte: 'matte' });
    expect(matteNode.resources).toEqual({
      heavy: true,
      gpu: 'optional',
      memoryMb: MATTE_MEMORY_MB,
      // The Python tool decodes the source itself (constitution C9):
      // the node holds the one 4K decoder slot while it runs.
      decoders4k: 1,
    });
    expect(matteNode.deterministic).toBe(true);
  });

  it('mattes only the param range: bridge start and duration come from frames at the rate', async () => {
    const calls: RunBridgeOptions[] = [];
    const runner: MatteBridgeRunner = (options) => {
      calls.push(options);
      const alphaPath = join(options.outDir, 'alpha.mp4');
      writeFileSync(alphaPath, 'alpha-bytes');
      const response: BridgeResponse = {
        protocol: 1,
        tool_version: 'test',
        ok: true,
        outputs: { alpha: alphaPath },
        findings: [],
      };
      return Promise.resolve(response);
    };
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset() });
    const result = await node.execute(context);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe('mattehq');
    expect(calls[0]?.operation).toBe('matte');
    expect(calls[0]?.params).toEqual({
      device: 'auto',
      allowCpuFallback: true,
      startSeconds: 85 / 30,
      durationSeconds: 2,
    });
    expect(result.matte.type).toBe('matte');
    expect(result.matte.bytes).toBe(11);
    expect(existsSync(result.matte.path)).toBe(true);
  });

  it('converts NTSC frames without drifting to a rounded fps', async () => {
    let seenParams: Record<string, unknown> | undefined;
    const runner: MatteBridgeRunner = (options) => {
      seenParams = options.params;
      const alphaPath = join(options.outDir, 'alpha.mp4');
      writeFileSync(alphaPath, 'alpha-bytes');
      return Promise.resolve({
        protocol: 1,
        tool_version: 'test',
        ok: true,
        outputs: { alpha: alphaPath },
        findings: [],
      });
    };
    const node = createMatteNode(runner);
    const params = MatteParamsSchema.parse({
      rate: { num: 30000, den: 1001 },
      sourceId: 'take-a',
      startFrame: 30000,
      endFrame: 30030,
    });
    const { context } = fakeContext(params, { video: fakeInputAsset() });
    await node.execute(context);
    // Frame 30000 at 30000/1001 fps is exactly 1001 seconds (not the
    // 1000 s a rounded 30 fps would give); 30 frames are 1.001 s.
    expect(seenParams).toMatchObject({ startSeconds: 1001, durationSeconds: 1001 / 1000 });
  });

  it('throws the tool first error finding on failure', async () => {
    const runner: MatteBridgeRunner = () =>
      Promise.resolve({
        protocol: 1,
        tool_version: 'test',
        ok: false,
        outputs: {},
        findings: [
          {
            code: 'CR-E2113',
            severity: 'error',
            message: 'The matte ML stack is not installed.',
            hint: 'Install the ml extra.',
          },
        ],
      });
    const node = createMatteNode(runner);
    const { context, findings } = fakeContext(validParams(), { video: fakeInputAsset() });
    await expect(node.execute(context)).rejects.toBeInstanceOf(CutroomError);
    expect(findings[0]?.code).toBe('CR-E2113');
  });

  it('refuses to run without a video input', async () => {
    const node = createMatteNode(() => Promise.reject(new Error('runner must not be called')));
    const { context } = fakeContext(validParams(), {});
    await expect(node.execute(context)).rejects.toBeInstanceOf(CutroomError);
  });
});
