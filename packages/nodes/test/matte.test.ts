import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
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
 * Makes one small solid-colour clip with ffmpeg's lavfi source at an
 * exact frame count, so the node's probes see a real rate and a real
 * frame count instead of placeholder bytes.
 *
 * @param path - Clip file path to write.
 * @param fps - Frame rate spelling for lavfi, such as `30` or `30000/1001`.
 * @param frames - Exact frame count of the clip.
 * @returns The clip path.
 */
function syntheticClip(path: string, fps: string, frames: number): string {
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=white:s=64x64:r=${fps}`,
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(made.status).toBe(0);
  return path;
}

/**
 * Builds one asset pointing at an existing media file.
 *
 * @param path - Media file path.
 * @param type - Port type stamped on the asset.
 * @returns The fake asset.
 */
function assetForPath(path: string, type: Asset['type']): Asset {
  return {
    key: `key-${path}`,
    type,
    path,
    sha256: 'a'.repeat(64),
    bytes: statSync(path).size,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds one input video asset backed by a real synthetic clip in the
 * temp folder.
 *
 * @param fps - Frame rate spelling for the clip, such as `30`.
 * @param frames - Exact frame count of the clip.
 * @returns The fake input asset.
 */
function fakeInputAsset(fps = '30', frames = 180): Asset {
  return assetForPath(syntheticClip(join(tempDirectory, 'take.mp4'), fps, frames), 'video');
}

/**
 * Runs one matte execution expected to fail and returns the error.
 *
 * @param run - The execution promise expected to reject.
 * @returns The rejection as a CutroomError, asserted by the caller.
 */
async function matteFailure(run: Promise<unknown>): Promise<CutroomError> {
  let caughtError: unknown = null;
  try {
    await run;
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutroomError);
  return caughtError as CutroomError;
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
      // 60 frames at 30 fps: exactly the planned 85-145 range length.
      const alphaPath = syntheticClip(join(options.outDir, 'alpha.mp4'), '30', 60);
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
    expect(result.matte.bytes).toBe(statSync(result.matte.path).size);
    expect(result.matte.bytes).toBeGreaterThan(0);
    expect(existsSync(result.matte.path)).toBe(true);
  }, 60_000);

  it('converts NTSC frames without drifting to a rounded fps', async () => {
    let seenParams: Record<string, unknown> | undefined;
    const runner: MatteBridgeRunner = (options) => {
      seenParams = options.params;
      // 30 frames at the NTSC rate: exactly the planned range length.
      const alphaPath = syntheticClip(join(options.outDir, 'alpha.mp4'), '30000/1001', 30);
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
    const { context } = fakeContext(params, {
      video: fakeInputAsset('30000/1001', 60),
    });
    await node.execute(context);
    // Frame 30000 at 30000/1001 fps is exactly 1001 seconds (not the
    // 1000 s a rounded 30 fps would give); 30 frames are 1.001 s.
    expect(seenParams).toMatchObject({ startSeconds: 1001, durationSeconds: 1001 / 1000 });
  }, 60_000);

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
    // The source probe finding (CR-I3001) forwards first; the tool's
    // own error finding must still reach the sink among them.
    expect(findings.map((item) => item.code)).toContain('CR-E2113');
  }, 60_000);

  it('refuses a source video at a different rate than the planned range rate', async () => {
    // The bridge tool seeks in seconds converted at the params rate,
    // so a source at another rate would matte the wrong frames while
    // still stamping an alpha clip. Refuse before the tool runs.
    let runnerCalled = false;
    const runner: MatteBridgeRunner = (options) => {
      runnerCalled = true;
      const alphaPath = syntheticClip(join(options.outDir, 'alpha.mp4'), '30', 60);
      return Promise.resolve({
        protocol: 1,
        tool_version: 'test',
        ok: true,
        outputs: { alpha: alphaPath },
        findings: [],
      });
    };
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset('20', 180) });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('rate');
    expect(runnerCalled).toBe(false);
  }, 60_000);

  it('refuses an alpha clip whose frame count does not cover the planned range', async () => {
    // The tool returned only 30 frames for the 60-frame range: the
    // short alpha would matte the first half of the range and leave
    // the rest silently wrong. Refuse instead of stamping it.
    const runner: MatteBridgeRunner = (options) => {
      const alphaPath = syntheticClip(join(options.outDir, 'alpha.mp4'), '30', 30);
      return Promise.resolve({
        protocol: 1,
        tool_version: 'test',
        ok: true,
        outputs: { alpha: alphaPath },
        findings: [],
      });
    };
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset() });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('frames');
  }, 60_000);

  it('refuses to run without a video input', async () => {
    const node = createMatteNode(() => Promise.reject(new Error('runner must not be called')));
    const { context } = fakeContext(validParams(), {});
    await expect(node.execute(context)).rejects.toBeInstanceOf(CutroomError);
  });
});
