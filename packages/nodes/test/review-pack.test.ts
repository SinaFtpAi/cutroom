import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext, NodeKind } from '@cutwright/core';
import {
  CutwrightError,
  NodeKindRegistry,
  buildPlan,
  cacheKey,
  executePlan,
} from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  REVIEW_PACK_MEMORY_MB,
  ReviewPackParamsSchema,
  createReviewPackNode,
  reviewPackNode,
} from '../src/review-pack.js';
import type { ReviewPackManifest, ReviewPackParams } from '../src/review-pack.js';
import { ReviewNotesStore, emptyReviewNotesDocument } from '../../qa/src/review-notes.js';

/**
 * Tests for the `review-pack` node kind (task P6.08): it writes a
 * review pack folder with the final video, stills, findings JSON and
 * notes JSON for the review page, plus a manifest returned as the
 * report asset. The folder replaces an old pack atomically and bad
 * inputs fail with CR-E7403 before anything is left behind.
 */

/** Scratch folders created in one test, removed after it. */
const scratchDirs: string[] = [];

/** Silent logger shared by node contexts and executor runs in tests. */
const silentLogger: Logger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/** Fake locks that resolve immediately, for node contexts and executor runs in tests. */
const instantLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creates one scratch folder for a test.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-review-pack-'));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Creates one scratch folder under the process working directory, so a
 * relative path without `..` segments can point at it.
 *
 * @returns The folder path.
 */
function cwdScratchDir(): string {
  const dir = mkdtempSync(join(process.cwd(), 'cutwright-review-pack-cwd-'));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Builds one file asset pointing at a scratch file.
 *
 * @param dir - Scratch folder holding the file.
 * @param name - File name.
 * @param content - File contents.
 * @param type - Asset port type.
 * @returns The asset plus its written path.
 */
function fileAsset(
  dir: string,
  name: string,
  content: string,
  type: Asset['type'],
): { asset: Asset; path: string } {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return {
    path,
    asset: {
      key: `${name}-key`,
      type,
      path,
      sha256: 'a'.repeat(64),
      bytes: Buffer.byteLength(content),
      producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
    },
  };
}

/**
 * Builds a node context with silent logs and fresh folders.
 *
 * @param params - Parsed review-pack params.
 * @param inputs - Wired input assets by port name.
 * @param root - Scratch root holding tmp and out folders.
 * @returns The context and collected findings.
 */
function makeContext(
  params: ReviewPackParams,
  inputs: Record<string, Asset>,
  root: string,
): { ctx: NodeContext<ReviewPackParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  return {
    findings,
    tmpDir,
    outDir,
    ctx: {
      params,
      inputs,
      tmpDir,
      outDir,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      signal: new AbortController().signal,
      findings: {
        add: (item: Finding): void => {
          findings.push(item);
        },
      },
      locks: instantLocks,
    },
  };
}

/**
 * Runs a closure expected to throw a CutwrightError and returns it.
 *
 * @param run - Call expected to throw, or the rejected promise.
 * @returns The thrown error.
 */
async function thrownError(run: (() => unknown) | Promise<unknown>): Promise<CutwrightError> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

describe('review-pack node (P6.08)', () => {
  it('parses compiler params with defaults and declares its contract', () => {
    expect(ReviewPackParamsSchema.parse({})).toEqual({
      critic: false,
      stills: [],
      findings: [],
    });
    const parsed = ReviewPackParamsSchema.parse({
      critic: true,
      stills: ['cuts', 'anchors', 0.5],
    });
    expect(parsed.stills).toEqual(['cuts', 'anchors', 0.5]);

    expect(reviewPackNode.kind).toBe('review-pack');
    expect(reviewPackNode.version).toBe('1');
    expect(reviewPackNode.deterministic).toBe(true);
    expect(reviewPackNode.outputs).toEqual({ report: 'report' });
    expect(reviewPackNode.inputs).toEqual({ video: 'video' });
    expect(reviewPackNode.optionalInputs).toEqual({
      stills: 'image',
      findings: 'report',
    });
    expect(REVIEW_PACK_MEMORY_MB).toBe(512);
  });

  it('writes the pack folder with final, stills, findings, notes and manifest', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'final-cut.mp4', 'video-bytes', 'video');
    const stillsInput = fileAsset(root, 'contact-sheet.png', 'sheet-bytes', 'image');
    const exportQaFinding: Finding = {
      code: 'CR-E7001',
      severity: 'error',
      message: 'Export QA container or stream check failed.',
      hint: 'Re-export the final.',
    };
    const findingsInput = fileAsset(
      root,
      'export-qa.json',
      JSON.stringify({ findings: [exportQaFinding] }),
      'report',
    );
    const stillsDir = join(root, 'renders', 'stills');
    mkdirSync(stillsDir, { recursive: true });
    writeFileSync(join(stillsDir, 'still-0.png'), 'still-0', 'utf8');
    writeFileSync(join(stillsDir, 'still-15.png'), 'still-15', 'utf8');
    writeFileSync(join(stillsDir, 'notes.txt'), 'ignored', 'utf8');

    const notesPath = join(root, 'review_notes.json');
    const notesStore = new ReviewNotesStore(root);
    writeFileSync(join(root, 'draft.mp4'), 'draft', 'utf8');
    await notesStore.registerDraft({
      draftId: 'pack-draft',
      variantId: 'A',
      videoPath: join(root, 'draft.mp4'),
      rate: { num: 30, den: 1 },
      frameHashes: ['1'.repeat(64), '2'.repeat(64)],
    });
    await notesStore.addNote({ draftId: 'pack-draft', frameIndex: 0, text: 'Pack note' });
    writeFileSync(notesPath, readFileSync(join(root, 'review_notes.json'), 'utf8'), 'utf8');

    const outputDir = join(root, 'packs', 'review-pack');
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, 'stale.txt'), 'old pack', 'utf8');

    const paramFinding: Finding = {
      code: 'CR-W5101',
      severity: 'warning',
      message: 'Word starts late after a pause.',
      hint: 'Check the alignment of the word against the voice onset.',
    };
    const params = ReviewPackParamsSchema.parse({
      critic: true,
      stills: ['cuts', 0.5],
      stillsDir,
      notesPath,
      outputDir,
      findings: [paramFinding],
    });
    const { ctx } = makeContext(
      params,
      { video: video.asset, stills: stillsInput.asset, findings: findingsInput.asset },
      root,
    );
    const result = await createReviewPackNode().execute(ctx);

    const reportPath = result.report.path;
    expect(reportPath.startsWith(ctx.tmpDir)).toBe(true);
    const manifest = JSON.parse(readFileSync(reportPath, 'utf8')) as ReviewPackManifest;
    expect(manifest.version).toBe(1);
    expect(manifest.critic).toBe(true);
    expect(manifest.requestedStills).toEqual(['cuts', 0.5]);
    expect(manifest.final.file).toBe('final.mp4');
    expect(manifest.final.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.final.bytes).toBe(11);
    expect(manifest.stills.map((still) => still.file)).toEqual([
      'stills/contact-sheet.png',
      'stills/still-0.png',
      'stills/still-15.png',
    ]);
    expect(manifest.findings).toEqual({ file: 'findings.json', count: 2 });
    expect(manifest.notes).toEqual({
      file: 'notes.json',
      drafts: 1,
      notes: 1,
      staleNotes: 0,
    });
    expect(result.report.type).toBe('report');
    expect(result.report.producedBy.kind).toBe('review-pack');
    expect(result.report.producedBy.kindVersion).toBe('1');
    expect(result.report.producedBy.inputs).toEqual([
      video.asset.key,
      stillsInput.asset.key,
      findingsInput.asset.key,
    ]);

    expect(readFileSync(join(outputDir, 'final.mp4'), 'utf8')).toBe('video-bytes');
    expect(readFileSync(join(outputDir, 'stills', 'still-15.png'), 'utf8')).toBe('still-15');
    expect(readFileSync(join(outputDir, 'stills', 'contact-sheet.png'), 'utf8')).toBe(
      'sheet-bytes',
    );
    expect(() => readFileSync(join(outputDir, 'stills', 'notes.txt'), 'utf8')).toThrow();
    const storedFindings = JSON.parse(
      readFileSync(join(outputDir, 'findings.json'), 'utf8'),
    ) as Finding[];
    expect(storedFindings).toEqual([paramFinding, exportQaFinding]);
    expect(JSON.parse(readFileSync(join(outputDir, 'notes.json'), 'utf8'))).toEqual(
      JSON.parse(readFileSync(notesPath, 'utf8')),
    );
    expect(readFileSync(join(outputDir, 'manifest.json'), 'utf8')).toBe(
      readFileSync(reportPath, 'utf8'),
    );
    expect(() => readFileSync(join(outputDir, 'stale.txt'), 'utf8')).toThrow();
  });

  it('keys the cache on notes content and stills folder names and content', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'final.mp4', 'video-bytes', 'video');
    const notesPath = join(root, 'review_notes.json');
    const originalNotes =
      '{"schemaVersion":1,"drafts":{},"notes":[],"approvals":{},"latestDraftByVariant":{},"currentSharedBody":null}\n';
    writeFileSync(notesPath, originalNotes, 'utf8');
    const stillsDir = join(root, 'stills');
    mkdirSync(stillsDir, { recursive: true });
    writeFileSync(join(stillsDir, 'still-0.png'), 'still-zero-v1', 'utf8');
    writeFileSync(join(stillsDir, 'notes.txt'), 'ignored', 'utf8');
    const sha256Of = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');
    const keyFor = async (params: ReviewPackParams): Promise<string> => {
      const paramFiles: { path: string; sha256: string }[] = [];
      for (const path of new Set(reviewPackNode.paramFilePaths?.(params) ?? [])) {
        paramFiles.push({ path, sha256: sha256Of(path) });
      }
      const extraInputs = await reviewPackNode.cacheInputHashes?.(params, { video: video.asset });
      return cacheKey({
        kind: reviewPackNode.kind,
        kindVersion: reviewPackNode.version,
        params,
        inputs: [{ portName: 'video', sha256: video.asset.sha256 }],
        ...(extraInputs === undefined ? {} : { extraInputs }),
        tools: {},
        ...(paramFiles.length === 0 ? {} : { paramFiles }),
      });
    };
    const params = ReviewPackParamsSchema.parse({ notesPath, stillsDir });
    expect(reviewPackNode.paramFilePaths?.(params)).toEqual([notesPath]);
    expect(reviewPackNode.paramFilePaths?.({})).toEqual([]);
    expect(reviewPackNode.paramFilePaths?.('garbage')).toEqual([]);
    expect(await reviewPackNode.cacheInputHashes?.(ReviewPackParamsSchema.parse({}), {})).toEqual(
      [],
    );

    const firstKey = await keyFor(params);
    writeFileSync(notesPath, '{"changed":true}\n', 'utf8');
    const notesChangedKey = await keyFor(params);
    expect(notesChangedKey).not.toBe(firstKey);

    writeFileSync(notesPath, originalNotes, 'utf8');
    expect(await keyFor(params)).toBe(firstKey);
    writeFileSync(join(stillsDir, 'still-0.png'), 'still-zero-v2', 'utf8');
    const stillContentChangedKey = await keyFor(params);
    expect(stillContentChangedKey).not.toBe(firstKey);

    writeFileSync(join(stillsDir, 'still-0.png'), 'still-zero-v1', 'utf8');
    rmSync(join(stillsDir, 'still-0.png'));
    writeFileSync(join(stillsDir, 'still-1.png'), 'still-zero-v1', 'utf8');
    const stillRenamedKey = await keyFor(params);
    expect(stillRenamedKey).not.toBe(firstKey);
    expect(stillRenamedKey).not.toBe(stillContentChangedKey);
  });

  it('uses outDir/review-pack by default and writes empty findings and notes', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'final.mkv', 'mkv-bytes', 'video');
    const params = ReviewPackParamsSchema.parse({});
    const { ctx } = makeContext(params, { video: video.asset }, root);
    const result = await reviewPackNode.execute(ctx);
    const packDir = join(ctx.outDir, 'review-pack');
    expect(readFileSync(join(packDir, 'final.mkv'), 'utf8')).toBe('mkv-bytes');
    expect(JSON.parse(readFileSync(join(packDir, 'findings.json'), 'utf8'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(packDir, 'notes.json'), 'utf8'))).toEqual(
      emptyReviewNotesDocument(),
    );
    const manifest = JSON.parse(readFileSync(result.report.path, 'utf8')) as ReviewPackManifest;
    expect(manifest.stills).toEqual([]);
    expect(manifest.findings).toEqual({ file: 'findings.json', count: 0 });
    expect(manifest.notes).toEqual({ file: 'notes.json', drafts: 0, notes: 0, staleNotes: 0 });
  });

  it('resolves a relative outputDir under outDir and a relative stillsDir against cwd', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'final.mp4', 'bytes', 'video');
    const { ctx } = makeContext(ReviewPackParamsSchema.parse({}), { video: video.asset }, root);
    const cwdRoot = cwdScratchDir();
    const stillsDir = join(cwdRoot, 'stills-input');
    mkdirSync(stillsDir, { recursive: true });
    writeFileSync(join(stillsDir, 'one.png'), 'one', 'utf8');
    const params = ReviewPackParamsSchema.parse({
      outputDir: 'pack-out',
      stillsDir: relative(process.cwd(), stillsDir),
    });
    const located = makeContext(params, { video: video.asset }, root);
    await reviewPackNode.execute(located.ctx);
    expect(readFileSync(join(ctx.outDir, 'pack-out', 'stills', 'one.png'), 'utf8')).toBe('one');
  });

  it('keys the executor cache and executes with cwd-relative notes and stills paths', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'final.mp4', 'video-bytes', 'video');
    const cwdRoot = cwdScratchDir();
    const notesPath = join(cwdRoot, 'review_notes.json');
    const originalNotes = `${JSON.stringify(emptyReviewNotesDocument(), null, 2)}\n`;
    const changedNotes = `${JSON.stringify(
      { ...emptyReviewNotesDocument(), currentSharedBody: 'changed notes' },
      null,
      2,
    )}\n`;
    writeFileSync(notesPath, originalNotes, 'utf8');
    const stillsDir = join(cwdRoot, 'stills');
    mkdirSync(stillsDir, { recursive: true });
    writeFileSync(join(stillsDir, 'still-0.png'), 'still-v1', 'utf8');
    const outputDir = join(root, 'pack-out');
    const params = ReviewPackParamsSchema.parse({
      notesPath: relative(process.cwd(), notesPath),
      stillsDir: relative(process.cwd(), stillsDir),
      outputDir,
    });
    let executions = 0;
    const countingNode: NodeKind<ReviewPackParams, { report: 'report' }> = {
      ...reviewPackNode,
      async execute(ctx) {
        executions += 1;
        return reviewPackNode.execute(ctx);
      },
    };
    const registry = new NodeKindRegistry([countingNode]);
    const plan = buildPlan(
      [
        {
          id: 'review-pack-cache',
          kind: 'review-pack',
          params,
          inputs: { video: video.asset.key },
        },
      ],
      registry,
      {
        externalAssets: [{ key: video.asset.key, type: 'video', sha256: video.asset.sha256 }],
      },
    );
    const runPlan = (runId: string) =>
      executePlan(plan, {
        registry,
        editDir: join(root, 'edit'),
        workDir: join(root, 'work', runId),
        runId,
        cacheRootDir: join(root, 'cache'),
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        locks: instantLocks,
        now: () => '2026-12-15T00:00:00.000Z',
        inputAssets: { [video.asset.key]: video.asset },
      });

    const first = await runPlan('run-1');
    expect(first.exitCode).toBe(0);
    expect(executions).toBe(1);
    expect(JSON.parse(readFileSync(join(outputDir, 'notes.json'), 'utf8'))).toEqual(
      JSON.parse(originalNotes),
    );
    expect(readFileSync(join(outputDir, 'stills', 'still-0.png'), 'utf8')).toBe('still-v1');
    const firstKey = first.state.nodes['review-pack-cache']?.cacheKey;
    expect(firstKey).toMatch(/^[0-9a-f]{64}$/);

    const second = await runPlan('run-2');
    expect(second.exitCode).toBe(0);
    expect(executions).toBe(1);
    expect(second.state.nodes['review-pack-cache']?.cacheKey).toBe(firstKey);

    writeFileSync(join(stillsDir, 'still-0.png'), 'still-v2', 'utf8');
    const third = await runPlan('run-3');
    expect(third.exitCode).toBe(0);
    expect(executions).toBe(2);
    const thirdKey = third.state.nodes['review-pack-cache']?.cacheKey;
    expect(thirdKey).not.toBe(firstKey);
    expect(readFileSync(join(outputDir, 'stills', 'still-0.png'), 'utf8')).toBe('still-v2');

    writeFileSync(notesPath, changedNotes, 'utf8');
    const fourth = await runPlan('run-4');
    expect(fourth.exitCode).toBe(0);
    expect(executions).toBe(3);
    expect(fourth.state.nodes['review-pack-cache']?.cacheKey).not.toBe(thirdKey);
    expect(JSON.parse(readFileSync(join(outputDir, 'notes.json'), 'utf8'))).toEqual(
      JSON.parse(changedNotes),
    );
  });

  it('accepts a findings report that is a bare array and ignores an empty findings input', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'array.mp4', 'bytes', 'video');
    const finding: Finding = {
      code: 'CR-E7005',
      severity: 'error',
      message: 'Export QA loudness check failed.',
      hint: 'Re-master the audio.',
    };
    const report = fileAsset(root, 'findings.json', JSON.stringify([finding]), 'report');
    const params = ReviewPackParamsSchema.parse({});
    const { ctx } = makeContext(params, { video: video.asset, findings: report.asset }, root);
    const result = await reviewPackNode.execute(ctx);
    const manifest = JSON.parse(readFileSync(result.report.path, 'utf8')) as ReviewPackManifest;
    expect(manifest.findings.count).toBe(1);
  });

  it('fails with CR-E7403 on missing inputs, bad findings and unwritable packs', async () => {
    const root = scratchDir();
    const video = fileAsset(root, 'bad.mp4', 'bytes', 'video');
    const params = ReviewPackParamsSchema.parse({});
    const missingVideo = makeContext(params, {}, root);
    const noVideo = await thrownError(reviewPackNode.execute(missingVideo.ctx));
    expect(noVideo.finding.code).toBe('CR-E7403');

    const missingStillsDir = makeContext(
      ReviewPackParamsSchema.parse({ stillsDir: 'not-there' }),
      { video: video.asset },
      root,
    );
    const noStills = await thrownError(reviewPackNode.execute(missingStillsDir.ctx));
    expect(noStills.finding.code).toBe('CR-E7403');

    const badReport = fileAsset(root, 'bad-report.json', JSON.stringify({ nope: true }), 'report');
    const badFindings = makeContext(
      params,
      { video: video.asset, findings: badReport.asset },
      root,
    );
    const noFindings = await thrownError(reviewPackNode.execute(badFindings.ctx));
    expect(noFindings.finding.code).toBe('CR-E7403');

    const invalidJson = fileAsset(root, 'broken.json', '{', 'report');
    const brokenFindings = makeContext(
      params,
      { video: video.asset, findings: invalidJson.asset },
      root,
    );
    const broken = await thrownError(reviewPackNode.execute(brokenFindings.ctx));
    expect(broken.finding.code).toBe('CR-E7403');

    const notesPath = join(root, 'missing-notes.json');
    const missingNotes = makeContext(
      ReviewPackParamsSchema.parse({ notesPath }),
      { video: video.asset },
      root,
    );
    const noNotes = await thrownError(reviewPackNode.execute(missingNotes.ctx));
    expect(noNotes.finding.code).toBe('CR-E7401');

    const asFile = join(root, 'blocked');
    writeFileSync(asFile, 'file blocks folder', 'utf8');
    const blocked = makeContext(
      ReviewPackParamsSchema.parse({ outputDir: join(asFile, 'pack') }),
      { video: video.asset },
      root,
    );
    const unwritable = await thrownError(reviewPackNode.execute(blocked.ctx));
    expect(unwritable.finding.code).toBe('CR-E7403');
  });
});
