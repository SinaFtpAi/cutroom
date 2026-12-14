import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse } from '@cutroom/bridge';
import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import type { MediaProbe } from '@cutroom/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MatteParams } from '../src/matte.js';
import {
  MatteParamsSchema,
  assertMatteFrameCount,
  buildMatteFinishArgs,
  buildMatteRetimeArgs,
  createMatteNode,
} from '../src/matte.js';

/**
 * Tests for the `matte` node kind (task P4.08): preset params, the
 * exact-frame retime, the erode-then-feather finish, and the CR-E3501
 * frame-parity guard.
 */

/**
 * Minimal probe stub carrying only the fields the frame guard reads.
 *
 * @param frames - Frame count the probe reports.
 * @returns A probe object cast to the public probe type.
 */
function probeWithFrames(frames: number): MediaProbe {
  return { durationFrames: frames } as MediaProbe;
}

describe('MatteParamsSchema', () => {
  it('defaults to an enabled mattehq matte with no edge work', () => {
    expect(MatteParamsSchema.parse({})).toEqual({
      enabled: true,
      engine: 'mattehq',
      device: 'auto',
      erodePx: 0,
      featherPx: 0,
    });
  });

  it('rejects an unknown device and a fractional erosion', () => {
    expect(() => MatteParamsSchema.parse({ device: 'metal' })).toThrow();
    expect(() => MatteParamsSchema.parse({ erodePx: 1.5 })).toThrow();
  });
});

describe('buildMatteRetimeArgs', () => {
  it('rewrites timestamps with setpts=N/(FPS*TB) and pins the frame count', () => {
    const args = buildMatteRetimeArgs({
      inputPath: 'take.mp4',
      outputPath: 'retimed.mp4',
      frameRate: { num: 30000, den: 1001 },
      frameCount: 42,
    });
    expect(args).toContain('setpts=N/(FPS*TB)');
    expect(args[args.indexOf('-r') + 1]).toBe('30000/1001');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('42');
    expect(args).toContain('-an');
  });
});

describe('buildMatteFinishArgs', () => {
  it('erodes before it feathers, in one gray pass', () => {
    const args = buildMatteFinishArgs({
      inputPath: 'raw.mp4',
      outputPath: 'alpha.mp4',
      erodePx: 2,
      featherPx: 1.5,
    });
    const filter = args[args.indexOf('-vf') + 1] ?? '';
    expect(filter.indexOf('erosion')).toBeGreaterThan(-1);
    expect(filter.indexOf('gblur')).toBeGreaterThan(filter.indexOf('erosion'));
  });

  it('applies no morphological filter when both widths are zero', () => {
    const args = buildMatteFinishArgs({
      inputPath: 'raw.mp4',
      outputPath: 'alpha.mp4',
      erodePx: 0,
      featherPx: 0,
    });
    expect(args[args.indexOf('-vf') + 1]).toBe('format=gray');
  });
});

describe('assertMatteFrameCount', () => {
  it('accepts an alpha with the source frame count', () => {
    expect(() => {
      assertMatteFrameCount({
        sourcePath: 'take.mp4',
        alphaPath: 'alpha.mp4',
        sourceFrames: 42,
        alphaProbe: probeWithFrames(42),
      });
    }).not.toThrow();
  });

  it('throws CR-E3501 with both counts when the alpha drifted', () => {
    let caught: unknown = null;
    try {
      assertMatteFrameCount({
        sourcePath: 'take.mp4',
        alphaPath: 'alpha.mp4',
        sourceFrames: 42,
        alphaProbe: probeWithFrames(29),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E3501');
    expect((caught as CutroomError).finding.data).toMatchObject({
      expectedFrames: 42,
      actualFrames: 29,
    });
  });
});

/** Fake locks that never block a unit test. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Encodes one short synthetic clip with ffmpeg.
 *
 * @param path - Destination file.
 * @param frames - Exact frame count.
 * @param color - lavfi colour name.
 */
function makeClip(path: string, frames: number, color = 'black'): void {
  const result = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=${color}:size=96x64:rate=30`,
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg could not make the fixture: ${result.stderr}`);
  }
}

describe('matteNode.execute', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutroom-matte-node-'));
  const takePath = join(root, 'take.mp4');
  const shortAlpha = join(root, 'short-alpha.mp4');
  const fiveFrameAlpha = join(root, 'alpha-5.mp4');

  beforeAll(() => {
    makeClip(takePath, 5, 'white');
    makeClip(fiveFrameAlpha, 5, 'black');
    makeClip(shortAlpha, 4, 'black');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Builds a node context with the take input wired.
   *
   * @param params - Parsed matte params.
   * @param frameDirectory - Fresh tmp folder for this run.
   * @returns The node context.
   */
  function context(params: MatteParams, frameDirectory: string): NodeContext<MatteParams> {
    const input: Asset = {
      key: 'take-key',
      type: 'video',
      path: takePath,
      sha256: 'a'.repeat(64),
      bytes: 1,
      producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
    };
    return {
      params,
      inputs: { video: input },
      tmpDir: frameDirectory,
      outDir: join(frameDirectory, 'out'),
      rate: { num: 30, den: 1 },
      log: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      signal: new AbortController().signal,
      findings: { add: () => undefined },
      locks: fakeLocks,
    };
  }

  /**
   * Builds a media runner that copies a chosen alpha fixture to the
   * final argument of every ffmpeg call.
   *
   * @param alphaSource - Fixture copied in place of every output.
   * @returns The fake media runner and the argument lists it saw.
   */
  function fakeMedia(alphaSource: string): {
    calls: string[][];
    mediaRun: typeof import('@cutroom/media').run;
  } {
    const calls: string[][] = [];
    const mediaRun = ((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      const output = args[args.length - 1];
      if (output !== undefined) {
        copyFileSync(alphaSource, output);
      }
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '',
        stdoutTruncated: false,
        stderrTail: [],
        argv: [],
      });
    }) as unknown as typeof import('@cutroom/media').run;
    return { calls, mediaRun };
  }

  it('produces an all-black alpha and never calls the bridge when the matte is disabled', async () => {
    const directory = mkdtempSync(join(root, 'disabled-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    let runnerCalls = 0;
    const runner = (): Promise<BridgeResponse> => {
      runnerCalls += 1;
      return Promise.reject(new Error('the disabled matte must not start the bridge'));
    };
    const { calls, mediaRun } = fakeMedia(fiveFrameAlpha);
    const node = createMatteNode(runner, mediaRun);
    const result = await node.execute(
      context(MatteParamsSchema.parse({ enabled: false }), directory),
    );
    expect(runnerCalls).toBe(0);
    expect(calls[0]).toContain('color=black:s=96x64:r=30/1');
    expect(result.alpha.type).toBe('matte');
    expect(result.alpha.bytes).toBeGreaterThan(0);
  });

  it('retimes, mattes, erodes and feathers before stamping the alpha', async () => {
    const directory = mkdtempSync(join(root, 'enabled-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const seen: string[][] = [];
    const runner = (options: {
      outDir: string;
      inputs: Record<string, string>;
    }): Promise<BridgeResponse> => {
      seen.push([options.inputs.video ?? '', options.outDir]);
      mkdirSync(options.outDir, { recursive: true });
      copyFileSync(fiveFrameAlpha, join(options.outDir, 'alpha.mp4'));
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { alpha: join(options.outDir, 'alpha.mp4') },
        findings: [],
        tool_version: '0.1.0',
      });
    };
    const { mediaRun } = fakeMedia(fiveFrameAlpha);
    const node = createMatteNode(runner, mediaRun);
    // The bridge writes into its fake out dir; give it the real file.
    const contextValue = context(
      MatteParamsSchema.parse({ erodePx: 2, featherPx: 1.5 }),
      directory,
    );
    const result = await node.execute(contextValue);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[1]).toContain('bridge-out');
    expect(result.alpha.path.endsWith('alpha.mp4')).toBe(true);
  });

  it('refuses an alpha whose frame count left the take count', async () => {
    const directory = mkdtempSync(join(root, 'short-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const runner = (options: { outDir: string }): Promise<BridgeResponse> => {
      mkdirSync(options.outDir, { recursive: true });
      copyFileSync(shortAlpha, join(options.outDir, 'alpha.mp4'));
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { alpha: join(options.outDir, 'alpha.mp4') },
        findings: [],
        tool_version: '0.1.0',
      });
    };
    const { mediaRun } = fakeMedia(shortAlpha);
    const node = createMatteNode(runner, mediaRun);
    let caught: unknown = null;
    try {
      await node.execute(context(MatteParamsSchema.parse({}), directory));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E3501');
  });
});
