import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import type { BlockManifest } from '@cutroom/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { CUES_MEMORY_MB, CuesParamsSchema, createCuesNode, cuesNode } from '../src/cues.js';
import type { CuesParams } from '../src/cues.js';

/**
 * The `cues` node kind (task P5.03): resolves edit cues to frames
 * through the graphics cue resolver and stamps `cues.json` as a `cues`
 * asset. Resolution findings reach the context sink all at once, and
 * the node's own error is the first of them.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder for node inputs and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-cues-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the captions asset the node consumes as its graph predecessor.
 *
 * @returns A fixed asset pointing at a real scratch file.
 */
function captionsAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'captions.json');
  writeFileSync(path, '{"captions":[]}\n');
  return {
    key: 'captions-key',
    type: 'captions',
    path,
    sha256: 'b'.repeat(64),
    bytes: 16,
    producedBy: { node: 'captions', kind: 'captions', kindVersion: '1', inputs: [] },
  };
}

/**
 * One recorded log call from the context logger stub.
 */
interface RecordedLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  meta: Record<string, unknown> | undefined;
}

/**
 * Builds a node context with recording log and findings sinks.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @param tmpDirOverride - Temporary folder the node writes under.
 * @returns The context plus recorded logs, findings, and folders.
 */
function makeContext(
  params: CuesParams,
  inputs: Record<string, Asset>,
  tmpDirOverride?: string,
): {
  ctx: NodeContext<CuesParams>;
  logs: RecordedLog[];
  findings: Finding[];
  tmpDir: string;
  outDir: string;
} {
  const root = scratchDir();
  const tmpDir = tmpDirOverride ?? join(root, 'tmp');
  const outDir = join(root, 'out');
  // An override folder stays uncreated so a test can point the node
  // at a folder it cannot create (for example under a regular file).
  if (tmpDirOverride === undefined) {
    mkdirSync(tmpDir, { recursive: true });
  }
  mkdirSync(outDir, { recursive: true });
  const logs: RecordedLog[] = [];
  const findings: Finding[] = [];
  const record =
    (level: RecordedLog['level']) =>
    (message: string, meta?: Record<string, unknown>): void => {
      logs.push({ level, message, meta });
    };
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<CuesParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: {
      acquireHeavy: lock,
      acquireGpu: lock,
      acquireRunLock: lock,
    },
  };
  return { ctx, logs, findings, tmpDir, outDir };
}

/**
 * The counter manifest the node fixtures resolve against.
 *
 * @returns The manifest, as the compiler would carry it in params.
 */
function counterManifest(): BlockManifest {
  return {
    version: 1,
    name: 'series/counter',
    description: 'Counts from one number to another on a spoken word.',
    layer: ['back', 'front'],
    duration: { min_s: 0.6, default: 'until_segment_end' },
    variables: [
      { id: 'from', type: 'number', default: 0 },
      { id: 'to', type: 'number' },
      { id: 'tone', type: 'enum', values: ['bad', 'safe', 'blue', 'brand'], default: 'blue' },
    ],
    safe_zone: true,
    composition: 'index.html',
  };
}

/**
 * Node params resolving the word cue at frame 210 of segment L04.
 *
 * @param overrides - Params fields to replace for one fixture.
 * @returns The params.
 */
function validParams(overrides: Partial<CuesParams> = {}): CuesParams {
  return {
    cues: [
      {
        block: 'series/counter',
        at: { word: '۱۴۰۰', segment: 'L04' },
        layer: 'back',
        vars: { from: 70, to: 1400 },
      },
    ],
    segments: [{ id: 'L04', startFrame: 180, endFrame: 300 }],
    words: [{ segmentId: 'L04', text: '۱۴۰۰', startFrame: 210, endFrame: 225 }],
    markers: [{ name: 'intro', frame: 150 }],
    manifests: [counterManifest()],
    rate: { num: 30, den: 1 },
    ...overrides,
  };
}

describe('cues node kind (P5.03)', () => {
  it('declares the cues ports, memory cap, and determinism', () => {
    const node = createCuesNode();
    expect(node.kind).toBe('cues');
    expect(node.version).toBe('1');
    expect(node.inputs).toEqual({ captions: 'captions' });
    expect(node.outputs).toEqual({ cues: 'cues' });
    expect(node.resources.memoryMb).toBe(CUES_MEMORY_MB);
    expect(node.resources.memoryMb).toBe(512);
    expect(node.deterministic).toBe(true);
    expect(cuesNode.kind).toBe('cues');
  });

  it('parses valid params and rejects unknown keys and bad layers', () => {
    expect(CuesParamsSchema.safeParse(validParams()).success).toBe(true);
    expect(CuesParamsSchema.safeParse({ ...validParams(), extra: 1 }).success).toBe(false);
    const badLayer = validParams({
      cues: [{ block: 'series/counter', at: { frame: 1 }, layer: 'middle' as never }],
    });
    expect(CuesParamsSchema.safeParse(badLayer).success).toBe(false);
    const badFrame = validParams({
      segments: [{ id: 'L04', startFrame: -1, endFrame: 300 }],
    });
    expect(CuesParamsSchema.safeParse(badFrame).success).toBe(false);
  });

  it('resolves cues and stamps cues.json as a cues asset', async () => {
    const { ctx, findings, tmpDir } = makeContext(validParams(), {
      captions: captionsAsset(),
    });
    const result = await createCuesNode().execute(ctx);
    expect(findings).toEqual([]);
    const asset = result.cues;
    expect(asset.type).toBe('cues');
    expect(asset.path).toBe(join(tmpDir, 'cues.json'));
    expect(existsSync(asset.path)).toBe(true);
    const content = readFileSync(asset.path, 'utf8');
    expect(asset.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(asset.bytes).toBe(Buffer.byteLength(content));
    expect(asset.producedBy).toMatchObject({ kind: 'cues', kindVersion: '1' });
    const document = JSON.parse(content) as {
      rate: { num: number; den: number };
      cues: {
        block: string;
        layer: string;
        startFrame: number;
        endFrame: number;
        durationFrames: number;
        vars: Record<string, unknown>;
        anchor: { kind: string; frame: number };
      }[];
    };
    expect(document.rate).toEqual({ num: 30, den: 1 });
    expect(document.cues).toHaveLength(1);
    expect(document.cues[0]).toMatchObject({
      block: 'series/counter',
      layer: 'back',
      startFrame: 210,
      endFrame: 300,
      durationFrames: 90,
      vars: { from: 70, to: 1400, tone: 'blue' },
      anchor: { kind: 'word', frame: 210 },
    });
  });

  it('produces byte-identical output on a second run', async () => {
    const first = makeContext(validParams(), { captions: captionsAsset() });
    const second = makeContext(validParams(), { captions: captionsAsset() });
    const firstResult = await createCuesNode().execute(first.ctx);
    const secondResult = await createCuesNode().execute(second.ctx);
    expect(readFileSync(firstResult.cues.path, 'utf8')).toBe(
      readFileSync(secondResult.cues.path, 'utf8'),
    );
    expect(firstResult.cues.sha256).toBe(secondResult.cues.sha256);
  });

  it('throws a process failure when the captions input is missing', async () => {
    const { ctx } = makeContext(validParams(), {});
    await expect(createCuesNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('sinks every resolution finding and throws the first error', async () => {
    const params = validParams({
      cues: [
        {
          block: 'series/counter',
          at: { word: 'نبود', segment: 'L04' },
          layer: 'back',
          vars: { to: 5 },
        },
        {
          block: 'series/counter',
          at: { frame: 10 },
          layer: 'wall',
          vars: { too: 5 },
        },
      ],
    });
    const { ctx, findings } = makeContext(params, { captions: captionsAsset() });
    let thrown: unknown;
    try {
      await createCuesNode().execute(ctx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CutroomError);
    const thrownFinding = thrown instanceof CutroomError ? thrown.finding : undefined;
    expect(thrownFinding?.code).toBe('CR-E6105');
    expect(findings.map((item) => item.code)).toContain('CR-E6105');
    expect(findings.map((item) => item.code)).toContain('CR-E6111');
    expect(findings.map((item) => item.code)).toContain('CR-E6101');
    expect(findings[0]?.code).toBe(thrownFinding?.code);
  });

  it('throws a process failure when the output folder cannot be created', async () => {
    const filePath = join(scratchDir(), 'not-a-folder');
    writeFileSync(filePath, 'a file, not a folder');
    const { ctx } = makeContext(
      validParams(),
      { captions: captionsAsset() },
      join(filePath, 'tmp'),
    );
    await expect(createCuesNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });
});
