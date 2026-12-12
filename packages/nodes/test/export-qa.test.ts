import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError, FileLocks, NodeKindRegistry, buildPlan, executePlan } from '@cutroom/core';
import { afterEach, describe, expect, it } from 'vitest';

import { ExportQaParamsSchema, createExportQaNode } from '../src/export-qa.js';
import type { ExportQaBridgeRunner, ExportQaParams } from '../src/export-qa.js';

/**
 * The `export-qa` node kind (task P3.09): a thin bridge caller over the
 * Python export_qa tool. The bridge runner is injected so the node's
 * mapping (report stamping, finding forwarding, QA-failure reporting)
 * is pinned without spawning Python; the real round trip is pinned by
 * the Python tool's own tests, the bridge contract test, and the
 * real-bridge execution test at the end of this file (fix round,
 * finding 10).
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/** Creates one empty scratch folder for assets and outputs. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-export-qa-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the final video asset the node consumes.
 *
 * @returns A fixed video asset pointing at a real scratch file.
 */
function videoAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'final.mp4');
  writeFileSync(path, 'fake video');
  return {
    key: 'video-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 10,
    producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
  };
}

/**
 * Writes one report JSON file the fake tool returns.
 *
 * @param dir - Folder to write the report into.
 * @param passed - Whether the report records a pass.
 * @returns The report file path.
 */
function reportFile(dir: string, passed: boolean): string {
  const path = join(dir, 'export-qa-report.json');
  writeFileSync(path, `${JSON.stringify({ ok: passed, checks: [] })}\n`, 'utf8');
  return path;
}

/**
 * Builds a fake bridge runner answering with one canned response.
 *
 * @param build - Builds the response from the request options.
 * @returns The fake runner.
 */
function fakeRunner(build: (options: RunBridgeOptions) => BridgeResponse): ExportQaBridgeRunner {
  return (options: RunBridgeOptions): Promise<BridgeResponse> => Promise.resolve(build(options));
}

/**
 * Builds a node context with silent logs and fresh folders.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus every finding the node added.
 */
function makeContext(
  params: ExportQaParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<ExportQaParams>; findings: Finding[] } {
  const dir = scratchDir();
  const tmpDir = join(dir, 'tmp');
  const outDir = join(dir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  return {
    findings,
    ctx: {
      params,
      inputs,
      tmpDir,
      outDir,
      rate: { num: 30, den: 1 },
      log: { debug: silent, info: silent, warn: silent, error: silent },
      signal: new AbortController().signal,
      findings: {
        add: (finding: Finding): void => {
          findings.push(finding);
        },
      },
      locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
    },
  };
}

/** Base params of the story delivery profile the compiler emits. */
function baseParams(): ExportQaParams {
  return ExportQaParamsSchema.parse({
    width: 1080,
    height: 1920,
    fps: 30,
    loudness: -14,
    loudnessTolerance: 1,
    truePeakMaxDb: -1,
  });
}

describe('export-qa node (P3.09)', () => {
  it('declares one 4K decoder for its video decode (fix round, finding 15)', () => {
    expect(createExportQaNode().resources.decoders4k).toBe(1);
  });

  it('stamps the report asset the tool wrote', async () => {
    const runner = fakeRunner((options) => ({
      protocol: 1,
      ok: true,
      outputs: { report: reportFile(options.outDir, true) },
      findings: [],
      tool_version: '0.1.0',
    }));
    const { ctx, findings } = makeContext(baseParams(), { video: videoAsset() });
    const result = await createExportQaNode(runner).execute(ctx);
    expect(result.report.type).toBe('report');
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({ ok: true });
    expect(findings).toEqual([]);
  });

  it('returns the report and forwards every finding when QA fails', async () => {
    const failure: Finding = {
      code: 'CR-E7002',
      severity: 'error',
      message: 'Resolution is 640x480 (expected 1080x1920).',
      hint: 'Re-encode the final at the delivery size.',
      data: { check: 'resolution' },
    };
    const runner = fakeRunner((options) => ({
      protocol: 1,
      ok: false,
      outputs: { report: reportFile(options.outDir, false) },
      findings: [failure],
      tool_version: '0.1.0',
    }));
    const { ctx, findings } = makeContext(baseParams(), { video: videoAsset() });
    const result = await createExportQaNode(runner).execute(ctx);
    expect(findings).toEqual([failure]);
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({ ok: false });
  });

  it('throws when the tool reports success without a report', async () => {
    const runner = fakeRunner(() => ({
      protocol: 1,
      ok: true,
      outputs: {},
      findings: [],
      tool_version: '0.1.0',
    }));
    const { ctx } = makeContext(baseParams(), { video: videoAsset() });
    await expect(createExportQaNode(runner).execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('throws when the tool fails without a report', async () => {
    const runner = fakeRunner(() => ({
      protocol: 1,
      ok: false,
      outputs: {},
      findings: [
        {
          code: 'CR-E2001',
          severity: 'error',
          message: 'ffprobe failed.',
          hint: 'Check the video file.',
        },
      ],
      tool_version: '0.1.0',
    }));
    const { ctx } = makeContext(baseParams(), { video: videoAsset() });
    const failure = await createExportQaNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutroomError);
  });

  it('runs the real bridge operation on a synthetic final (finding 10)', async () => {
    // The one execution pin that spawns the real Python tool through
    // the bridge (`uv run --frozen --project py/tools/export-qa
    // python -m export_qa.cutroom_node check`) with real ffmpeg, so
    // the TS node, the bridge envelope and the Python handler are
    // exercised together instead of only against canned responses.
    // Round 3, finding 8: this pins the production invocation with the
    // default runner from a non-repo cwd (an edit-like scratch folder),
    // so the bridge runner itself must resolve the tool project from
    // the repo root instead of relying on the caller's cwd.
    const originalCwd = process.cwd();
    const dir = scratchDir();
    const path = join(dir, 'final.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=30:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-c:a',
        'aac',
        '-ac',
        '2',
        path,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(generated.status, `fixture final failed: ${generated.stderr}`).toBe(0);
    const video: Asset = {
      key: 'video-key',
      type: 'video',
      path,
      sha256: 'b'.repeat(64),
      bytes: 10,
      producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
    };
    const params = ExportQaParamsSchema.parse({
      width: 320,
      height: 240,
      fps: 30,
      loudness: -14,
      loudnessTolerance: 40,
      truePeakMaxDb: 0,
    });
    const { ctx, findings } = makeContext(params, { video });
    try {
      process.chdir(dir);
      const result = await createExportQaNode().execute(ctx);
      expect(findings).toEqual([]);
      expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({ ok: true });
    } finally {
      process.chdir(originalCwd);
    }
  }, 300_000);

  it('publishes a failed QA report through the executor and fails the run findings (codex finding 1)', async () => {
    // The real bridge through executePlan: the Python tool writes
    // into the node's private bridge-out folder, the executor
    // publishes the report from tmpDir, and the failed resolution
    // check rides the outcome findings so the CLI fails while the
    // report survives in the work folder.
    const dir = scratchDir();
    const path = join(dir, 'final.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=30:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-c:a',
        'aac',
        '-ac',
        '2',
        path,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(generated.status, `fixture final failed: ${generated.stderr}`).toBe(0);
    const video: Asset = {
      key: 'video-key',
      type: 'video',
      path,
      sha256: 'b'.repeat(64),
      bytes: 10,
      producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
    };
    const registry = new NodeKindRegistry([createExportQaNode()]);
    const plan = buildPlan(
      [
        {
          id: 'export-qa',
          kind: 'export-qa',
          params: ExportQaParamsSchema.parse({
            width: 1080,
            height: 1920,
            fps: 30,
            loudness: -14,
            loudnessTolerance: 40,
            truePeakMaxDb: 0,
          }),
          inputs: { video: 'video-key' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'video-key', type: 'video', sha256: 'b'.repeat(64) }],
      },
    );
    const silent = (): void => undefined;
    const outcome = await executePlan(plan, {
      registry,
      editDir: join(dir, 'edit'),
      workDir: join(dir, 'work'),
      inputAssets: { 'video-key': video },
      jobs: 1,
      memoryBudgetMb: 4096,
      rate: { num: 30, den: 1 },
      log: { debug: silent, info: silent, warn: silent, error: silent },
      locks: new FileLocks({
        heavyLockPath: join(dir, 'heavy.lock'),
        gpuLockPath: join(dir, 'gpu.lock'),
      }),
    });
    expect(outcome.findings.some((item) => item.code === 'CR-E7002')).toBe(true);
    const report = outcome.assets['export-qa:report'];
    expect(report).toBeDefined();
    expect(existsSync(report?.path ?? '')).toBe(true);
    expect(JSON.parse(readFileSync(report?.path ?? '', 'utf8'))).toMatchObject({ ok: false });
  }, 300_000);

  it('refuses a run without its video input', async () => {
    const { ctx } = makeContext(baseParams(), {});
    await expect(
      createExportQaNode(
        fakeRunner(() => {
          throw new Error('runner must not be called');
        }),
      ).execute(ctx),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });
  });
});
