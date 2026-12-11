import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Asset, Finding, NodeContext, NodeKind } from '@cutroom/core';
import {
  CutroomError,
  NodeKindRegistry,
  buildPlan,
  executePlan,
  outputAssetKey,
} from '@cutroom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { PicksParams } from '../src/picks.js';
import { PICKS_MEMORY_MB, PicksParamsSchema, createPicksNode, picksNode } from '../src/picks.js';

/**
 * Tests for the `picks` node kind (task P4.02): the human gate that
 * validates the saved `edit/choices.json` against `takes.yaml` and
 * stamps it as the run's choices asset. The proxy duration probe is
 * injected so no ffprobe runs here; the app server and the CLI gate
 * checks are covered in `@cutroom/takes` and `@cutroom/cli`.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-picks-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The takes document the fixture reel carries. */
const TAKES_YAML = [
  'title: Picks node fixture',
  'key: picks-node-fixture',
  'port: 8768',
  'source: footage/TEST.MOV',
  'proxy: tmp/take-choice/proxy.mp4',
  'transcript: transcripts/TEST.json',
  'handles: 0.4',
  'region_pad: 2',
  'intro: Pick one take per line.',
  'questions:',
  '  - id: layout',
  '    text: Which layout for the graphics?',
  '    options:',
  '      - {id: split, label: "Graphic on top, face below", pick: true}',
  '      - {id: full, label: "Full frame"}',
  'lines:',
  '  - id: 1',
  '    script: "سلام SQLite"',
  '    takes:',
  '      - {start: 12.3, end: 15.8}',
  '      - {start: 20.1, end: 24, pick: true, note: "short fact"}',
  '  - id: "2"',
  '    script: "خط دوم"',
  '    optional: true',
  '    takes: []',
  '',
].join('\n');

/**
 * Writes one fixture reel: `edit/takes.yaml`, a transcript, and (optionally)
 * saved choices.
 *
 * @param choicesText - Choices file content, or undefined for none saved.
 * @returns The reel paths the tests need.
 */
function writeReel(choicesText?: string): {
  takesPath: string;
  choicesPath: string;
  takesAsset: Asset;
} {
  const reelDir = scratchDir();
  const editDir = join(reelDir, 'edit');
  const transcriptDir = join(reelDir, 'transcripts');
  mkdirSync(editDir, { recursive: true });
  mkdirSync(transcriptDir, { recursive: true });
  mkdirSync(join(reelDir, 'tmp', 'take-choice'), { recursive: true });
  const takesPath = join(editDir, 'takes.yaml');
  const choicesPath = join(editDir, 'choices.json');
  writeFileSync(takesPath, TAKES_YAML);
  writeFileSync(join(transcriptDir, 'TEST.json'), JSON.stringify({ words: [] }));
  writeFileSync(join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'), 'proxy');
  if (choicesText !== undefined) {
    writeFileSync(choicesPath, choicesText);
  }
  const takesAsset: Asset = {
    key: 'takes-key',
    type: 'report',
    path: takesPath,
    sha256: 'a'.repeat(64),
    bytes: TAKES_YAML.length,
    producedBy: { node: 'match-takes', kind: 'match-takes', kindVersion: '2', inputs: [] },
  };
  return { takesPath, choicesPath, takesAsset };
}

/**
 * The choices object valid for {@link TAKES_YAML}.
 *
 * @returns The valid choices object.
 */
function validChoices(): Record<string, unknown> {
  return {
    lines: {
      '1': { choice: 'take', take: 2, start: 20.1, end: 24, note: '' },
      '2': { choice: 'skip', note: '' },
    },
    answers: { layout: { options: ['split'], note: '' } },
  };
}

/**
 * Builds a node context with recording sinks.
 *
 * @param params - Already-parsed picks params.
 * @param inputs - Input assets by port name.
 * @returns The context plus recorded findings and output folders.
 */
function makeContext(
  params: PicksParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<PicksParams>; findings: Finding[]; outDir: string; tmpDir: string } {
  const root = scratchDir();
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  // Log lines are not asserted here; the sink only keeps the context valid.
  const record = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<PicksParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: { debug: record, info: record, warn: record, error: record },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, findings, outDir, tmpDir };
}

/**
 * Creates the picks node with a fixed injected proxy duration.
 *
 * @returns The node kind under test.
 */
function testNode() {
  return createPicksNode({
    probeDurationSeconds: () => Promise.resolve(391.29),
  });
}

/**
 * Runs a closure expected to reject with a CutroomError and returns its code.
 *
 * @param run - The rejecting closure.
 * @returns The thrown finding code.
 */
async function thrownCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CutroomError);
    return error instanceof CutroomError ? error.finding.code : 'not-a-cutroom-error';
  }
  throw new Error('expected the closure to throw');
}

describe('picks node kind (P4.02)', () => {
  it('is a human gate named picks with the compiler port sizes', () => {
    expect(picksNode.kind).toBe('picks');
    expect(picksNode.humanGate).toBe(true);
    expect(picksNode.resources.memoryMb).toBe(PICKS_MEMORY_MB);
    expect(picksNode.inputs).toEqual({ takes: 'report' });
    expect(picksNode.outputs).toEqual({ choices: 'json' });
    // The executor lifts the gate when this file exists.
    expect(picksNode.humanGateFile?.({ choicesPath: '/x/choices.json' })).toBe('/x/choices.json');
    expect(PicksParamsSchema.safeParse({ choicesPath: '/x/choices.json' }).success).toBe(true);
    expect(PicksParamsSchema.safeParse({}).success).toBe(false);
  });

  it('refuses to pass the gate before choices are saved', async () => {
    const reel = writeReel();
    const { ctx } = makeContext({ choicesPath: reel.choicesPath }, { takes: reel.takesAsset });
    const code = await thrownCode(() => testNode().execute(ctx));
    expect(code).toBe('CR-E3701');
  });

  it('stamps the validated choices asset once the gate is satisfied', async () => {
    const reel = writeReel(JSON.stringify(validChoices()));
    const { ctx, tmpDir } = makeContext(
      { choicesPath: reel.choicesPath },
      { takes: reel.takesAsset },
    );
    const outputs = await testNode().execute(ctx);
    const asset = outputs.choices;
    expect(asset.type).toBe('json');
    expect(existsSync(join(tmpDir, 'choices.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(tmpDir, 'choices.json'), 'utf8')) as unknown).toEqual(
      validChoices(),
    );
    expect(asset.producedBy.kind).toBe('picks');
    expect(asset.producedBy.inputs).toEqual(['takes-key']);
  });

  it('rejects choices that disagree with the takes', async () => {
    const choices = validChoices();
    (choices.lines as Record<string, Record<string, unknown>>)['1'] = {
      choice: 'take',
      take: 2,
      start: 20.5,
      end: 24,
      note: '',
    };
    const reel = writeReel(JSON.stringify(choices));
    const { ctx } = makeContext({ choicesPath: reel.choicesPath }, { takes: reel.takesAsset });
    expect(await thrownCode(() => testNode().execute(ctx))).toBe('CR-E3701');
  });

  it('rejects a run without the takes input', async () => {
    const reel = writeReel(JSON.stringify(validChoices()));
    const { ctx } = makeContext({ choicesPath: reel.choicesPath }, {});
    expect(await thrownCode(() => testNode().execute(ctx))).toBe('CR-E2001');
  });

  it('resumes past the gate: execute succeeds after choices are saved', async () => {
    const reel = writeReel();
    const first = makeContext({ choicesPath: reel.choicesPath }, { takes: reel.takesAsset });
    expect(await thrownCode(() => testNode().execute(first.ctx))).toBe('CR-E3701');
    // The owner picks takes on the page, then the run continues past the gate.
    writeFileSync(reel.choicesPath, JSON.stringify(validChoices()));
    const second = makeContext({ choicesPath: reel.choicesPath }, { takes: reel.takesAsset });
    const outputs = await testNode().execute(second.ctx);
    expect(outputs.choices.type).toBe('json');
  });

  it('validates the gate without reading the transcript at all', async () => {
    const reel = writeReel(JSON.stringify(validChoices()));
    // The transcript is gone and the takes document still names it:
    // the gate checks choices, never excerpts (finding 4).
    rmSync(join(dirname(dirname(reel.takesPath)), 'transcripts', 'TEST.json'));
    const { ctx } = makeContext({ choicesPath: reel.choicesPath }, { takes: reel.takesAsset });
    const outputs = await testNode().execute(ctx);
    expect(outputs.choices.type).toBe('json');
  });

  it('a run stops at the gate, then resumes past it once choices are saved', async () => {
    const reel = writeReel();
    const root = scratchDir();
    const editDir = join(root, 'edit');
    const workDir = join(root, 'work');
    mkdirSync(editDir, { recursive: true });
    const downstreamExecutions = { count: 0 };
    const afterKind: NodeKind<Record<string, unknown>, { summary: 'json' }> = {
      kind: 'after-picks',
      version: '1',
      params: z.record(z.string(), z.unknown()),
      inputs: { choices: 'json' },
      outputs: { summary: 'json' },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute(ctx: NodeContext<Record<string, unknown>>): Promise<Record<'summary', Asset>> {
        downstreamExecutions.count += 1;
        const choicesAsset = ctx.inputs.choices;
        if (choicesAsset === undefined) {
          return Promise.reject(new Error('after-picks needs its choices input'));
        }
        const summaryPath = join(ctx.tmpDir, 'summary.json');
        writeFileSync(
          summaryPath,
          JSON.stringify({
            echoed: JSON.parse(readFileSync(choicesAsset.path, 'utf8')) as unknown,
          }),
        );
        return Promise.resolve({
          summary: {
            key: outputAssetKey('after-node', 'summary'),
            type: 'json',
            path: summaryPath,
            sha256: '0'.repeat(64),
            bytes: 0,
            producedBy: { node: 'after-node', kind: 'after-picks', kindVersion: '1', inputs: [] },
          },
        });
      },
    };
    const registry = new NodeKindRegistry([testNode(), afterKind]);
    const plan = buildPlan(
      [
        {
          id: 'picks-node',
          kind: 'picks',
          params: { choicesPath: reel.choicesPath },
          inputs: { takes: 'takes-ext' },
        },
        {
          id: 'after-node',
          kind: 'after-picks',
          params: {},
          inputs: { choices: outputAssetKey('picks-node', 'choices') },
        },
      ],
      registry,
      { externalAssets: [{ key: 'takes-ext', type: 'report', sha256: 'b'.repeat(64) }] },
    );
    const inputAssets: Readonly<Record<string, Asset>> = {
      'takes-ext': { ...reel.takesAsset, key: 'takes-ext' },
    };
    const silentLogger = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    };
    const cacheRootDir = join(root, 'cache');
    const runPlan = () =>
      executePlan(plan, {
        registry,
        editDir,
        workDir,
        runId: 'gate-run',
        cacheRootDir,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => '2026-12-10T00:00:00.000Z',
        inputAssets,
      });

    const stopped = await runPlan();
    expect(stopped.exitCode).toBe(3);
    expect(stopped.waitingNodeId).toBe('picks-node');
    expect(stopped.state.nodes['picks-node']?.status).toBe('waiting-human');
    expect(downstreamExecutions.count).toBe(0);

    writeFileSync(reel.choicesPath, JSON.stringify(validChoices()));
    const resumed = await runPlan();
    expect(resumed.exitCode).toBe(0);
    expect(downstreamExecutions.count).toBe(1);
    const summaryAsset = resumed.assets[outputAssetKey('after-node', 'summary')];
    expect(summaryAsset).toBeDefined();
    if (summaryAsset !== undefined) {
      expect(readFileSync(summaryAsset.path, 'utf8')).toContain('20.1');
    }

    // Changed choices must not return the cached picks asset: the gate
    // bypasses the cache, so the downstream node runs again on the new
    // choices even with the same takes input and cache root.
    const changed = validChoices();
    const changedLines = changed.lines as Record<string, Record<string, unknown>>;
    const changedFirstLine = changedLines['1'];
    if (changedFirstLine !== undefined) {
      changedFirstLine.note = 'changed after the first save';
    }
    writeFileSync(reel.choicesPath, JSON.stringify(changed));
    const rerun = await runPlan();
    expect(rerun.exitCode).toBe(0);
    expect(downstreamExecutions.count).toBe(2);
    const rerunSummary = rerun.assets[outputAssetKey('after-node', 'summary')];
    if (rerunSummary !== undefined) {
      expect(readFileSync(rerunSummary.path, 'utf8')).toContain('changed after the first save');
    }
  });
});
