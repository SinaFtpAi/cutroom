import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { GradeParams } from '../src/grade.js';
import { GRADE_MEMORY_MB, GradeParamsSchema, createGradeNode, gradeNode } from '../src/grade.js';

/**
 * Tests for the `grade` node kind (task P4.05): params defaults and
 * bounds, bridge wiring with a fake runner (finding forwarding, asset
 * stamping, failure mapping), and one real-bridge run over a synthetic
 * Rec.709 clip whose skin luma must flag CR-W3401.
 */

/** One log call captured from a fake node context. */
interface CapturedLog {
  /** Logger method name, such as `info`. */
  level: string;
  /** Message passed to the logger. */
  message: string;
  /** Metadata passed to the logger, when any. */
  meta: Record<string, unknown> | undefined;
}

/** Fake locks that resolve immediately, for node contexts in tests. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-grade-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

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
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured logs and findings.
 *
 * @param params - Validated grade params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its log and finding sinks fill.
 */
function fakeContext(
  params: GradeParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<GradeParams>; logs: CapturedLog[]; findings: Finding[] } {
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
  const context: NodeContext<GradeParams> = {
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
 * Runs a promise expected to reject and returns its CutroomError.
 *
 * @param promise - Node execution expected to fail.
 * @returns The caught CutroomError.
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

describe('GradeParamsSchema', () => {
  it('defaults to auto input, no LUT or look, skin check on and a neutral look', () => {
    expect(GradeParamsSchema.parse({})).toEqual({
      input: 'auto',
      lut: null,
      look: null,
      skinCheck: true,
      saturation: 1,
      sCurveGain: 1,
      warmSkin: 0,
      exposureStops: 0,
      denoise: 'auto',
      skinLumaMin: 0.15,
      skinLumaMax: 0.75,
      skinRegion: null,
    });
  });

  it('keeps explicit values and a full skin region', () => {
    expect(
      GradeParamsSchema.parse({
        input: 'apple-log',
        lut: 'looks/base.cube',
        saturation: 0.85,
        exposureStops: 4,
        denoise: 'on',
        skinRegion: { x: 0.4, y: 0.1, width: 0.2, height: 0.25 },
      }),
    ).toMatchObject({
      input: 'apple-log',
      lut: 'looks/base.cube',
      saturation: 0.85,
      exposureStops: 4,
      denoise: 'on',
      skinRegion: { x: 0.4, y: 0.1, width: 0.2, height: 0.25 },
    });
  });

  it('rejects unknown params, a bad input kind and out-of-range numbers', () => {
    expect(() => GradeParamsSchema.parse({ saturationn: 1 })).toThrow();
    expect(() => GradeParamsSchema.parse({ input: 'hdr10' })).toThrow();
    expect(() => GradeParamsSchema.parse({ saturation: 4 })).toThrow();
    expect(() => GradeParamsSchema.parse({ warmSkin: 1.5 })).toThrow();
    expect(() => GradeParamsSchema.parse({ skinLumaMin: 1.2 })).toThrow();
  });

  it('rejects an inverted skin luma range and a skin region outside the frame', () => {
    expect(() => GradeParamsSchema.parse({ skinLumaMin: 0.8, skinLumaMax: 0.2 })).toThrow();
    expect(() =>
      GradeParamsSchema.parse({ skinRegion: { x: 0.8, y: 0, width: 0.5, height: 0.5 } }),
    ).toThrow();
    expect(() =>
      GradeParamsSchema.parse({ skinRegion: { x: 0.8, y: 0, width: 0.5, height: 0.5, z: 1 } }),
    ).toThrow();
  });
});

describe('grade node kind', () => {
  it('declares the grade operation ports and heavy resources', () => {
    expect(gradeNode.kind).toBe('grade');
    expect(gradeNode.version).toBe('1');
    expect(gradeNode.inputs).toEqual({ video: 'video' });
    // The matte port is optional: plans without a matte still run,
    // and a wired matte reaches the bridge as its own input.
    // The matte port is typed 'matte' (architecture section 4), so a
    // plan wiring an ordinary video asset there is rejected instead
    // of silently measuring skin on the wrong stream.
    expect(gradeNode.optionalInputs).toEqual({ matte: 'matte' });
    expect(gradeNode.outputs).toEqual({ graded: 'video' });
    expect(gradeNode.resources.heavy).toBe(true);
    // CPU-only tool: declaring gpu would take the machine GPU lock
    // for the whole grade and block real GPU work (constitution C9).
    expect(gradeNode.resources.gpu).toBeUndefined();
    expect(gradeNode.resources.memoryMb).toBe(GRADE_MEMORY_MB);
    expect(gradeNode.resources.decoders4k).toBe(1);
    expect(gradeNode.deterministic).toBe(true);
  });

  it('documents exposureStops as HLG and Apple Log only in the schema', () => {
    const schemaText = JSON.stringify(z.toJSONSchema(GradeParamsSchema));
    expect(schemaText).toContain('ignored for Rec.709');
  });

  it('runs the grade operation, forwards findings and stamps the graded asset', async () => {
    const input = fakeInputAsset();
    const params = GradeParamsSchema.parse({ saturation: 0.85, skinCheck: true });
    const { context, findings } = fakeContext(params, { video: input });
    const calls: RunBridgeOptions[] = [];
    const skinWarning: Finding = {
      code: 'CR-W3401',
      severity: 'warning',
      message: 'Skin luma 0.12 is below the preset minimum 0.15.',
      hint: 'Raise the exposure or check the face region.',
      data: { skinLuma: 0.12 },
    };
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      const gradedPath = join(options.outDir, 'graded.mp4');
      writeFileSync(gradedPath, 'graded-video-bytes');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { graded: gradedPath },
        findings: [skinWarning],
        tool_version: '0.1.0',
      });
    };

    const assets = await createGradeNode(runner).execute(context);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.tool).toBe('grade');
    expect(call?.operation).toBe('grade');
    expect(call?.inputs).toEqual({ video: input.path });
    expect(call?.params).toEqual(params);
    expect(findings).toEqual([skinWarning]);
    expect(assets.graded.type).toBe('video');
    expect(assets.graded.path).toBe(join(tempDirectory, 'out', 'graded.mp4'));
    expect(assets.graded.bytes).toBe('graded-video-bytes'.length);
    expect(assets.graded.sha256).toHaveLength(64);
    expect(assets.graded.producedBy).toEqual({
      node: 'grade',
      kind: 'grade',
      kindVersion: '1',
      inputs: ['input-asset-key'],
    });
  });

  it('forwards a wired matte input to the bridge and stamps its key', async () => {
    const input = fakeInputAsset();
    const mattePath = join(tempDirectory, 'matte.mp4');
    writeFileSync(mattePath, 'matte-bytes');
    const matteAsset: Asset = {
      key: 'matte-asset-key',
      type: 'matte',
      path: mattePath,
      sha256: 'c'.repeat(64),
      bytes: 11,
      producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
    };
    const params = GradeParamsSchema.parse({ skinCheck: true });
    const { context } = fakeContext(params, { video: input, matte: matteAsset });
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      writeFileSync(join(options.outDir, 'graded.mp4'), 'graded-video-bytes');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { graded: join(options.outDir, 'graded.mp4') },
        findings: [],
        tool_version: '0.1.0',
      });
    };

    const assets = await createGradeNode(runner).execute(context);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.inputs).toEqual({ video: input.path, matte: mattePath });
    expect(assets.graded.producedBy.inputs).toEqual(['input-asset-key', 'matte-asset-key']);
  });

  it('throws the tool error finding when the grade operation fails', async () => {
    const input = fakeInputAsset();
    const { context, findings } = fakeContext(GradeParamsSchema.parse({}), { video: input });
    const toolError: Finding = {
      code: 'CR-E3401',
      severity: 'error',
      message: 'Input colour could not be detected.',
      hint: 'Set grade input explicitly.',
    };
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [toolError],
        tool_version: '0.1.0',
      });

    const error = await captureCutroomError(createGradeNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E3401');
    expect(findings).toEqual([toolError]);
  });

  it('throws CR-E2001 when a successful response names no graded output', async () => {
    const input = fakeInputAsset();
    const { context } = fakeContext(GradeParamsSchema.parse({}), { video: input });
    const runner = (): Promise<BridgeResponse> =>
      Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
      });

    const error = await captureCutroomError(createGradeNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('returned no "graded" output');
  });

  it('throws CR-E2001 without calling the tool when no video input is wired', async () => {
    const { context } = fakeContext(GradeParamsSchema.parse({}), {});
    let called = false;
    const runner = (): Promise<BridgeResponse> => {
      called = true;
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: {},
        findings: [],
        tool_version: '0.1.0',
      });
    };

    const error = await captureCutroomError(createGradeNode(runner).execute(context));

    expect(error.finding.code).toBe('CR-E2001');
    expect(called).toBe(false);
  });
});

/**
 * Scratch folder for the real-bridge synthetic clip, removed after the suite.
 */
let realScratchDir = '';
/** Dark Rec.709 clip: 10 frames of #101010 at 64x64. */
let darkClipPath = '';

beforeAll(() => {
  realScratchDir = mkdtempSync(join(tmpdir(), 'cutroom-grade-real-'));
  darkClipPath = join(realScratchDir, 'dark.mp4');
  const generated = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=#101010:s=64x64:r=25:d=0.4',
      '-vf',
      'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-y',
      darkClipPath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(generated.status, `fixture generation failed: ${generated.stderr}`).toBe(0);
});

afterAll(() => {
  rmSync(realScratchDir, { recursive: true, force: true });
});

describe('grade node with the real bridge', () => {
  it('grades a dark Rec.709 clip and forwards the CR-W3401 skin warning', async () => {
    mkdirSync(join(realScratchDir, 'out'), { recursive: true });
    mkdirSync(join(realScratchDir, 'tmp'), { recursive: true });
    const findings: Finding[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const context: NodeContext<GradeParams> = {
      params: GradeParamsSchema.parse({ skinCheck: true }),
      inputs: {
        video: {
          key: 'dark-clip-key',
          type: 'video',
          path: darkClipPath,
          sha256: 'b'.repeat(64),
          bytes: 10,
          producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
        },
      },
      tmpDir: join(realScratchDir, 'tmp'),
      outDir: join(realScratchDir, 'out'),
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

    // The bridge runner resolves `py/tools/<tool>` from its cwd, so
    // the real run pins the repository root (the align real test's
    // pattern); the default node runner inherits the caller's cwd.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const assets = await createGradeNode((options) =>
      runBridgeNode({ ...options, cwd: repoRoot }),
    ).execute(context);

    expect(existsSync(assets.graded.path)).toBe(true);
    const skinFindings = findings.filter((item) => item.code === 'CR-W3401');
    expect(skinFindings).toHaveLength(3);
    expect(skinFindings[0]?.severity).toBe('warning');
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=color_transfer',
        '-of',
        'csv=p=0',
        assets.graded.path,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(probe.stdout.trim()).toBe('bt709');
  }, 300_000);
});
