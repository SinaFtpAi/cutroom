import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import type { MediaProbe, run } from '@cutwright/media';
import { MattePresetSchema } from '@cutwright/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MatteBridgeRunner, MatteParams } from '../src/matte.js';
import {
  MATTE_MEMORY_MB,
  MatteParamsSchema,
  assertMatteFrameCount,
  buildMatteFinishArgs,
  createMatteNode,
  matteNode,
} from '../src/matte.js';

/**
 * Tests for the range-limited `matte` node kind (tasks P4.08 and
 * P8.06): params bounds, the frame-to-seconds bridge mapping for one
 * planned range, the erode-then-feather finish, the empty matte for a
 * disabled preset, the CR-E3501 frame-parity guard, finding forwarding
 * and failure mapping, all with a fake runner.
 */

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-matte-'));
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
 * @param color - lavfi colour name, so two clips can differ in bytes.
 * @returns The clip path.
 */
function syntheticClip(path: string, fps: string, frames: number, color = 'white'): string {
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=64x64:r=${fps}`,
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
 * @returns The rejection as a CutwrightError, asserted by the caller.
 */
async function matteFailure(run: Promise<unknown>): Promise<CutwrightError> {
  let caughtError: unknown = null;
  try {
    await run;
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  return caughtError as CutwrightError;
}

/**
 * Builds a node context with captured findings.
 *
 * @param params - Validated matte params for the context.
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

/** The planned range every valid-params test mattes: 60 frames at 30 fps. */
const RANGE = { rate: { num: 30, den: 1 }, sourceId: 'take-a', startFrame: 85, endFrame: 145 };

/**
 * Valid matte params for one 60-frame range at 30 fps.
 *
 * @param overrides - Preset fields to set on top of the range.
 * @returns The parsed params.
 */
function validParams(overrides: Record<string, unknown> = {}): MatteParams {
  return MatteParamsSchema.parse({ ...RANGE, ...overrides });
}

/**
 * Builds a bridge runner that writes one alpha clip of the given frame
 * count into its out folder and records every call.
 *
 * @param frames - Frame count of the alpha the fake tool writes.
 * @param fps - Rate spelling of that alpha.
 * @returns The runner and the calls it saw.
 */
function alphaRunner(
  frames: number,
  fps = '30',
): { runner: MatteBridgeRunner; calls: RunBridgeOptions[] } {
  const calls: RunBridgeOptions[] = [];
  const runner: MatteBridgeRunner = (options) => {
    calls.push(options);
    mkdirSync(options.outDir, { recursive: true });
    const alphaPath = syntheticClip(join(options.outDir, 'alpha.mp4'), fps, frames, 'black');
    return Promise.resolve({
      protocol: 1,
      tool_version: 'test',
      ok: true,
      outputs: { alpha: alphaPath },
      findings: [],
    });
  };
  return { runner, calls };
}

/**
 * Builds a media runner that copies one fixture to the final argument
 * of every ffmpeg call and records the argument lists. A fixture with
 * other bytes than the raw bridge alpha keeps a deleted finish pass
 * from passing the test.
 *
 * @param outputSource - Fixture copied in place of every ffmpeg output.
 * @returns The fake media runner and the argument lists it saw.
 */
function fakeMedia(outputSource: string): { calls: string[][]; mediaRun: typeof run } {
  const calls: string[][] = [];
  const mediaRun = ((_command: string, args: readonly string[]) => {
    calls.push([...args]);
    const output = args[args.length - 1];
    if (output !== undefined) {
      copyFileSync(outputSource, output);
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '',
      stdoutTruncated: false,
      stderrTail: [],
      argv: [],
    });
  }) as unknown as typeof run;
  return { calls, mediaRun };
}

/**
 * Minimal probe stub carrying only the fields the frame guard reads.
 *
 * @param frames - Frame count the probe reports.
 * @returns A probe object cast to the public probe type.
 */
function probeWithFrames(frames: number): MediaProbe {
  return { durationFrames: frames } as unknown as MediaProbe;
}

describe('MatteParamsSchema', () => {
  it('defaults to an enabled mattehq matte on auto with the CPU fallback and no edge work', () => {
    expect(validParams()).toMatchObject({
      enabled: true,
      engine: 'mattehq',
      device: 'auto',
      allowCpuFallback: true,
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
    expect(validParams({ erodePx: preset.erode_px }).erodePx).toBe(2);
    expect(validParams({ erodePx: 1.4 }).erodePx).toBe(1);
  });

  it('rejects an unknown device', () => {
    expect(() => validParams({ device: 'metal' })).toThrow();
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

  it('shrinks a mask by the preset width on every side when ffmpeg runs the arguments', () => {
    const inputPath = join(tempDirectory, 'mask.png');
    const outputPath = join(tempDirectory, 'eroded.mp4');
    const rawPath = join(tempDirectory, 'eroded.gray');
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
  it('accepts an alpha with the planned range length', () => {
    expect(() => {
      assertMatteFrameCount({
        sourcePath: 'take.mp4',
        alphaPath: 'alpha.mp4',
        startFrame: 10,
        endFrame: 52,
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
        startFrame: 10,
        endFrame: 52,
        alphaProbe: probeWithFrames(29),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E3501');
    expect((caught as CutwrightError).finding.data).toMatchObject({
      startFrame: 10,
      endFrame: 52,
      expectedFrames: 42,
      actualFrames: 29,
    });
  });
});

describe('matte node kind', () => {
  it('declares the planned matte resources and a matte output port', () => {
    expect(matteNode.kind).toBe('matte');
    expect(matteNode.inputs).toEqual({ video: 'video' });
    expect(matteNode.outputs).toEqual({ matte: 'matte' });
    expect(matteNode.resources).toEqual({
      heavy: true,
      memoryMb: MATTE_MEMORY_MB,
      // The Python tool decodes the source itself (constitution C9):
      // the node holds the one 4K decoder slot while it runs.
      decoders4k: 1,
    });
    expect(matteNode.deterministic).toBe(true);
  });

  it('leaves the GPU lock to mattehq so the executor never takes the same flock', () => {
    // The mattehq tool takes the shared GPU flock itself on cuda runs;
    // an executor GPU lock on the same non-reentrant flock would wait
    // on itself until the timeout.
    expect(createMatteNode().resources).not.toHaveProperty('gpu');
  });

  it('mattes only the param range: bridge start and duration come from frames at the rate', async () => {
    const { runner, calls } = alphaRunner(60);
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
    // No edge work: the tool's alpha is stamped in place.
    expect(result.matte.path).toBe(join(tempDirectory, 'tmp', 'out', 'alpha.mp4'));
  }, 60_000);

  it('converts NTSC frames without drifting to a rounded fps', async () => {
    const { runner, calls } = alphaRunner(30, '30000/1001');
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
    expect(calls[0]?.params).toMatchObject({ startSeconds: 1001, durationSeconds: 1001 / 1000 });
  }, 60_000);

  it('erodes and feathers the raw alpha before stamping it', async () => {
    const { runner, calls: bridgeCalls } = alphaRunner(60);
    const finishedAlpha = syntheticClip(join(tempDirectory, 'finished.mp4'), '30', 60, 'red');
    const { calls, mediaRun } = fakeMedia(finishedAlpha);
    const node = createMatteNode(runner, mediaRun);
    const { context } = fakeContext(validParams({ erodePx: 2, featherPx: 1.5 }), {
      video: fakeInputAsset(),
    });
    const result = await node.execute(context);
    expect(bridgeCalls).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const finish = calls[0] ?? [];
    expect(finish[finish.indexOf('-vf') + 1]).toBe(
      'format=gray,erosion=coordinates=255,erosion=coordinates=255,gblur=sigma=1.5',
    );
    expect(finish[finish.indexOf('-i') + 1]).toBe(join(tempDirectory, 'tmp', 'out', 'alpha.mp4'));
    expect(finish.at(-1)).toBe(join(tempDirectory, 'tmp', 'matte.mp4'));
    expect(result.matte.path).toBe(join(tempDirectory, 'tmp', 'matte.mp4'));
    // The finish pass wrote a different clip than the raw bridge alpha,
    // so a deleted finish pass cannot leave the same bytes behind.
    expect(readFileSync(result.matte.path).equals(readFileSync(finishedAlpha))).toBe(true);
  }, 60_000);

  it('writes a black alpha of the range length and never calls the bridge when disabled', async () => {
    let runnerCalls = 0;
    const runner: MatteBridgeRunner = () => {
      runnerCalls += 1;
      return Promise.reject(new Error('the disabled matte must not start the bridge'));
    };
    const emptyAlpha = syntheticClip(join(tempDirectory, 'empty.mp4'), '30', 60, 'black');
    const { calls, mediaRun } = fakeMedia(emptyAlpha);
    const node = createMatteNode(runner, mediaRun);
    const { context } = fakeContext(validParams({ enabled: false }), { video: fakeInputAsset() });
    const result = await node.execute(context);
    expect(runnerCalls).toBe(0);
    expect(calls).toHaveLength(1);
    const empty = calls[0] ?? [];
    expect(empty).toContain('color=black:s=64x64:r=30/1');
    expect(empty[empty.indexOf('-frames:v') + 1]).toBe('60');
    expect(result.matte.type).toBe('matte');
    expect(result.matte.bytes).toBeGreaterThan(0);
  }, 60_000);

  it('refuses an engine the node does not implement before any work starts', async () => {
    let runnerCalls = 0;
    const runner: MatteBridgeRunner = () => {
      runnerCalls += 1;
      return Promise.reject(new Error('an unsupported engine must not start the bridge'));
    };
    const { calls, mediaRun } = fakeMedia(join(tempDirectory, 'unused.mp4'));
    const node = createMatteNode(runner, mediaRun);
    const { context } = fakeContext(validParams({ engine: 'other' }), {
      video: fakeInputAsset(),
    });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.data).toMatchObject({ reason: 'unsupported-engine', engine: 'other' });
    expect(runnerCalls).toBe(0);
    expect(calls).toHaveLength(0);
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
    await expect(node.execute(context)).rejects.toBeInstanceOf(CutwrightError);
    // The source probe finding (CR-I3001) forwards first; the tool's
    // own error finding must still reach the sink among them.
    expect(findings.map((item) => item.code)).toContain('CR-E2113');
  }, 60_000);

  it('refuses a bridge response without an alpha output', async () => {
    const runner: MatteBridgeRunner = () =>
      Promise.resolve({
        protocol: 1,
        tool_version: 'test',
        ok: true,
        outputs: {},
        findings: [],
      } satisfies BridgeResponse);
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset() });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('no "alpha" output');
  }, 60_000);

  it('refuses an alpha output that is not readable media', async () => {
    const runner: MatteBridgeRunner = (options) => {
      mkdirSync(options.outDir, { recursive: true });
      const alphaPath = join(options.outDir, 'alpha.mp4');
      writeFileSync(alphaPath, 'not a media file', 'utf8');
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
    expect(error.finding.code).toBe('CR-E3002');
  }, 60_000);

  it('refuses a source video at a different rate than the planned range rate', async () => {
    // The bridge tool seeks in seconds converted at the params rate,
    // so a source at another rate would matte the wrong frames while
    // still stamping an alpha clip. Refuse before the tool runs.
    const { runner, calls } = alphaRunner(60);
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset('20', 180) });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('rate');
    expect(calls).toHaveLength(0);
  }, 60_000);

  it('refuses an alpha clip whose frame count does not cover the planned range', async () => {
    // The tool returned only 30 frames for the 60-frame range: the
    // short alpha would matte the first half of the range and leave
    // the rest silently wrong. Refuse instead of stamping it.
    const { runner } = alphaRunner(30);
    const node = createMatteNode(runner);
    const { context } = fakeContext(validParams(), { video: fakeInputAsset() });
    const error = await matteFailure(node.execute(context));
    expect(error.finding.code).toBe('CR-E3501');
    expect(error.finding.message).toContain('frames');
    expect(error.finding.data).toMatchObject({ expectedFrames: 60, actualFrames: 30 });
  }, 60_000);

  it('refuses to run without a video input', async () => {
    const node = createMatteNode(() => Promise.reject(new Error('runner must not be called')));
    const { context } = fakeContext(validParams(), {});
    await expect(node.execute(context)).rejects.toBeInstanceOf(CutwrightError);
  });
});
