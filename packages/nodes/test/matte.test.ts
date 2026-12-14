import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse } from '@cutroom/bridge';
import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import type { MediaProbe } from '@cutroom/media';
import { MattePresetSchema } from '@cutroom/schema';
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

  it('accepts a fractional preset erosion and rounds it to whole pixels', () => {
    const preset = MattePresetSchema.parse({
      enabled: true,
      engine: 'mattehq',
      device: 'auto',
      erode_px: 1.5,
      feather_px: 0,
    });
    expect(MatteParamsSchema.parse({ erodePx: preset.erode_px }).erodePx).toBe(2);
    expect(MatteParamsSchema.parse({ erodePx: 1.4 }).erodePx).toBe(1);
  });

  it('rejects an unknown device', () => {
    expect(() => MatteParamsSchema.parse({ device: 'metal' })).toThrow();
  });
});

describe('buildMatteRetimeArgs', () => {
  it('rewrites timestamps with the rate expression and pins the frame count', () => {
    const args = buildMatteRetimeArgs({
      inputPath: 'take.mp4',
      outputPath: 'retimed.mp4',
      frameRate: { num: 30000, den: 1001 },
      frameCount: 42,
    });
    expect(args).toContain('setpts=N/((30000/1001)*TB)');
    expect(args[args.indexOf('-r') + 1]).toBe('30000/1001');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('42');
    expect(args).toContain('-an');
  });
});

describe('buildMatteFinishArgs', () => {
  it('erodes one full-neighbour pass per pixel before it feathers', () => {
    const args = buildMatteFinishArgs({
      inputPath: 'raw.mp4',
      outputPath: 'alpha.mp4',
      erodePx: 2,
      featherPx: 1.5,
    });
    expect(args[args.indexOf('-vf') + 1]).toBe(
      'format=gray,erosion=coordinates=255,erosion=coordinates=255,gblur=sigma=1.5',
    );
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

  it('shrinks a mask by the preset width on every side when ffmpeg runs the arguments', ({
    onTestFinished,
  }) => {
    const directory = mkdtempSync(join(tmpdir(), 'cutroom-matte-erode-'));
    onTestFinished(() => {
      rmSync(directory, { recursive: true, force: true });
    });
    const inputPath = join(directory, 'mask.png');
    const outputPath = join(directory, 'eroded.mp4');
    const rawPath = join(directory, 'eroded.gray');
    const made = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=black:size=64x64:rate=1',
        '-vf',
        'drawbox=x=20:y=20:w=20:h=20:color=white:t=fill',
        '-frames:v',
        '1',
        inputPath,
      ],
      { encoding: 'utf8' },
    );
    if (made.status !== 0) {
      throw new Error(`ffmpeg could not make the erosion fixture: ${made.stderr}`);
    }
    const finished = spawnSync(
      'ffmpeg',
      buildMatteFinishArgs({ inputPath, outputPath, erodePx: 2, featherPx: 0 }),
      { encoding: 'utf8' },
    );
    if (finished.status !== 0) {
      throw new Error(`ffmpeg could not run the finish arguments: ${finished.stderr}`);
    }
    const decoded = spawnSync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', outputPath, '-f', 'rawvideo', '-pix_fmt', 'gray', rawPath],
      { encoding: 'utf8' },
    );
    if (decoded.status !== 0) {
      throw new Error(`ffmpeg could not decode the eroded mask: ${decoded.stderr}`);
    }
    const pixels = readFileSync(rawPath);
    const white = [...pixels.entries()].filter(([, value]) => value > 128).map(([index]) => index);
    const xs = white.map((index) => index % 64);
    const ys = white.map((index) => Math.floor(index / 64));
    expect({ minX: Math.min(...xs), maxX: Math.max(...xs) }).toEqual({ minX: 22, maxX: 37 });
    expect({ minY: Math.min(...ys), maxY: Math.max(...ys) }).toEqual({ minY: 22, maxY: 37 });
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
  const finishedAlpha = join(root, 'alpha-finished.mp4');
  const invalidAlpha = join(root, 'alpha-invalid.mp4');

  beforeAll(() => {
    makeClip(takePath, 5, 'white');
    makeClip(fiveFrameAlpha, 5, 'black');
    makeClip(finishedAlpha, 5, 'red');
    makeClip(shortAlpha, 4, 'black');
    writeFileSync(invalidAlpha, 'not a media file', 'utf8');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('leaves the GPU lock to mattehq and reserves one decoder under the heavy lock', () => {
    const { resources } = createMatteNode();
    expect(resources).toMatchObject({ heavy: true, decoders4k: 1 });
    expect(resources).not.toHaveProperty('gpu');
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
   * Builds a media runner that copies a distinct fixture to the final
   * argument of every ffmpeg call: the retimed source for `retimed.mp4`
   * and the finished source for every other output. Distinct files keep
   * a deleted retime or finish pass from passing the test, because the
   * stamped alpha then has different bytes.
   *
   * @param finalAlphaSource - Fixture copied in place of the finished alpha.
   * @param retimedSource - Fixture copied in place of the retimed clip; defaults to the final one.
   * @returns The fake media runner and the argument lists it saw.
   */
  function fakeMedia(
    finalAlphaSource: string,
    retimedSource: string = finalAlphaSource,
  ): {
    calls: string[][];
    mediaRun: typeof import('@cutroom/media').run;
  } {
    const calls: string[][] = [];
    const mediaRun = ((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      const output = args[args.length - 1];
      if (output !== undefined) {
        copyFileSync(output.endsWith('retimed.mp4') ? retimedSource : finalAlphaSource, output);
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
    const { calls, mediaRun } = fakeMedia(finishedAlpha, takePath);
    const seen: string[][] = [];
    const runner = (options: {
      outDir: string;
      inputs: Record<string, string>;
    }): Promise<BridgeResponse> => {
      const retimedPath = options.inputs.video ?? '';
      seen.push([retimedPath, options.outDir]);
      expect(calls).toHaveLength(1);
      expect(retimedPath).toBe(join(directory, 'retimed.mp4'));
      expect(readFileSync(retimedPath)).toEqual(readFileSync(takePath));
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
    const node = createMatteNode(runner, mediaRun);
    const contextValue = context(
      MatteParamsSchema.parse({ erodePx: 2, featherPx: 1.5 }),
      directory,
    );
    const result = await node.execute(contextValue);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]?.endsWith('retimed.mp4')).toBe(true);
    expect(seen[0]?.[1]).toContain('bridge-out');
    expect(calls).toHaveLength(2);
    const retime = calls[0] ?? [];
    const finish = calls[1] ?? [];
    expect(retime).toContain('setpts=N/(30*TB)');
    expect(retime[retime.indexOf('-frames:v') + 1]).toBe('5');
    expect(retime.at(-1)).toBe(join(directory, 'retimed.mp4'));
    expect(finish[finish.indexOf('-vf') + 1]).toBe(
      'format=gray,erosion=coordinates=255,erosion=coordinates=255,gblur=sigma=1.5',
    );
    expect(finish[finish.indexOf('-i') + 1]).toBe(join(directory, 'bridge-out', 'alpha.mp4'));
    expect(finish.at(-1)).toBe(join(directory, 'alpha.mp4'));
    expect(result.alpha.path).toBe(join(directory, 'alpha.mp4'));
    // The finish pass wrote a different clip than the raw bridge alpha,
    // so a deleted finish pass cannot leave the same bytes behind.
    expect(readFileSync(result.alpha.path).equals(readFileSync(finishedAlpha))).toBe(true);
  });

  it('refuses an engine the node does not implement before any work starts', async () => {
    const directory = mkdtempSync(join(root, 'engine-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    let runnerCalls = 0;
    const runner = (): Promise<BridgeResponse> => {
      runnerCalls += 1;
      return Promise.reject(new Error('an unsupported engine must not start the bridge'));
    };
    const { calls, mediaRun } = fakeMedia(finishedAlpha);
    const node = createMatteNode(runner, mediaRun);
    let caught: unknown = null;
    try {
      await node.execute(context(MatteParamsSchema.parse({ engine: 'other' }), directory));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E2001');
    expect((caught as CutroomError).finding.data).toMatchObject({
      reason: 'unsupported-engine',
      engine: 'other',
    });
    expect(runnerCalls).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses a bridge response without an alpha output', async () => {
    const directory = mkdtempSync(join(root, 'missing-output-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
      });
    const { mediaRun } = fakeMedia(finishedAlpha, fiveFrameAlpha);
    const node = createMatteNode(runner, mediaRun);
    let caught: unknown = null;
    try {
      await node.execute(context(MatteParamsSchema.parse({}), directory));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E2001');
    expect((caught as CutroomError).finding.message).toContain('no "alpha" output');
  });

  it('refuses an alpha output that is not readable media', async () => {
    const directory = mkdtempSync(join(root, 'invalid-output-'));
    mkdirSync(join(directory, 'out'), { recursive: true });
    const runner = (options: { outDir: string }): Promise<BridgeResponse> => {
      mkdirSync(options.outDir, { recursive: true });
      const alphaPath = join(options.outDir, 'alpha.mp4');
      copyFileSync(invalidAlpha, alphaPath);
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { alpha: alphaPath },
        findings: [],
        tool_version: '0.1.0',
      });
    };
    const { mediaRun } = fakeMedia(invalidAlpha, fiveFrameAlpha);
    const node = createMatteNode(runner, mediaRun);
    let caught: unknown = null;
    try {
      await node.execute(context(MatteParamsSchema.parse({}), directory));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E3002');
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
