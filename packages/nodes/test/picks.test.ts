import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Asset, Finding, NodeContext, NodeKind } from '@cutwright/core';
import {
  CutwrightError,
  NodeKindRegistry,
  buildPlan,
  executePlan,
  outputAssetKey,
} from '@cutwright/core';
import { parseTakesYaml } from '@cutwright/takes';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createMatchTakesNode } from '../src/match-takes.js';
import type { PicksParams } from '../src/picks.js';
import { PICKS_MEMORY_MB, PicksParamsSchema, createPicksNode, picksNode } from '../src/picks.js';

/**
 * Tests for the `picks` node kind (task P4.02): the human gate that
 * validates the saved `edit/choices.json` against `takes.yaml` and
 * stamps it as the run's choices asset. The proxy duration probe is
 * injected so no ffprobe runs here; the app server and the CLI gate
 * checks are covered in `@cutwright/takes` and `@cutwright/cli`.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-picks-node-'));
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
 * Runs a closure expected to reject with a CutwrightError and returns its code.
 *
 * @param run - The rejecting closure.
 * @returns The thrown finding code.
 */
async function thrownCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CutwrightError);
    return error instanceof CutwrightError ? error.finding.code : 'not-a-cutwright-error';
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

  it('resolves the proxy from reelRoot when the takes asset is a published cache file', async () => {
    const reel = writeReel(JSON.stringify(validChoices()));
    const reelDir = dirname(dirname(reel.takesPath));
    // The executor publishes the takes asset into its work/cache
    // layout, far from the reel: walking up from that path cannot
    // find the proxy. reelRoot names the reel explicitly instead.
    const cachedDir = join(scratchDir(), 'cache', 'blobs');
    mkdirSync(cachedDir, { recursive: true });
    const cachedTakesPath = join(cachedDir, 'match-node-takes.yaml');
    writeFileSync(cachedTakesPath, TAKES_YAML);
    const probed: string[] = [];
    const node = createPicksNode({
      probeDurationSeconds: (proxyPath) => {
        probed.push(proxyPath);
        return Promise.resolve(391.29);
      },
    });
    const cachedAsset = { ...reel.takesAsset, path: cachedTakesPath };
    const { ctx } = makeContext(
      { choicesPath: reel.choicesPath, reelRoot: reelDir },
      { takes: cachedAsset },
    );
    const outputs = await node.execute(ctx);
    expect(outputs.choices.type).toBe('json');
    expect(probed).toEqual([join(reelDir, 'tmp', 'take-choice', 'proxy.mp4')]);
  });

  it('probes the real proxy duration for a published cached takes asset', async () => {
    const reelDir = scratchDir();
    const editDir = join(reelDir, 'edit');
    mkdirSync(join(reelDir, 'tmp', 'take-choice'), { recursive: true });
    mkdirSync(editDir, { recursive: true });
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x568:rate=10:duration=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=12',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'),
      ],
      { stdio: 'pipe' },
    );
    const takesYaml = [
      'title: Real probe fixture',
      'key: real-probe-fixture',
      'port: 8768',
      'source: footage/TEST.MOV',
      'proxy: tmp/take-choice/proxy.mp4',
      'transcript: transcripts/TEST.json',
      'handles: 0.4',
      'region_pad: 2',
      'intro: Pick one.',
      'lines:',
      '  - id: 1',
      '    script: "سلام SQLite"',
      '    takes:',
      '      - {start: 1, end: 2.5}',
      '      - {start: 3, end: 4.5, pick: true}',
      '',
    ].join('\n');
    const cachedDir = join(scratchDir(), 'cache');
    mkdirSync(cachedDir, { recursive: true });
    const cachedTakesPath = join(cachedDir, 'match-node-takes.yaml');
    writeFileSync(cachedTakesPath, takesYaml);
    const choicesPath = join(editDir, 'choices.json');
    writeFileSync(
      choicesPath,
      JSON.stringify({
        lines: { '1': { choice: 'take', take: 2, start: 3, end: 4.5, note: '' } },
        answers: {},
      }),
    );
    const asset: Asset = {
      key: 'cached-takes',
      type: 'report',
      path: cachedTakesPath,
      sha256: 'c'.repeat(64),
      bytes: takesYaml.length,
      producedBy: { node: 'match-node', kind: 'match-takes', kindVersion: '2', inputs: [] },
    };
    const { ctx } = makeContext({ choicesPath, reelRoot: reelDir }, { takes: asset });
    const outputs = await createPicksNode().execute(ctx);
    expect(outputs.choices.type).toBe('json');
  });

  it('runs match-takes -> picks -> downstream as one graph: waits, then resumes past the gate', async () => {
    const reelDir = scratchDir();
    const editDir = join(reelDir, 'edit');
    const transcriptsDir = join(reelDir, 'transcripts');
    mkdirSync(editDir, { recursive: true });
    mkdirSync(transcriptsDir, { recursive: true });
    mkdirSync(join(reelDir, 'tmp', 'take-choice'), { recursive: true });
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x568:rate=10:duration=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=12',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'),
      ],
      { stdio: 'pipe' },
    );
    const scriptPath = join(editDir, 'script.yaml');
    writeFileSync(
      scriptPath,
      '- id: "1"\n  text: "سلام دنیا"\n- id: "2"\n  text: "خط دوم"\n  optional: true\n',
    );
    const wordsPath = join(transcriptsDir, 'TEST.json');
    writeFileSync(
      wordsPath,
      JSON.stringify({
        words: [
          { text: 'سلام', start: 1, end: 1.4 },
          { text: 'دنیا', start: 1.5, end: 1.9 },
          { text: 'سلام', start: 3, end: 3.4 },
          { text: 'دنیا', start: 3.5, end: 3.9 },
        ],
      }),
    );
    const wordsAsset: Asset = {
      key: 'graph-words',
      type: 'words',
      path: wordsPath,
      sha256: 'd'.repeat(64),
      bytes: 10,
      producedBy: { node: 'align', kind: 'align', kindVersion: '1', inputs: [] },
    };
    const audioAsset: Asset = {
      key: 'graph-audio',
      type: 'audio',
      path: join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'),
      sha256: 'e'.repeat(64),
      bytes: 10,
      producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
    };
    const matchNode = createMatchTakesNode({
      bridgeRunner: (options) => {
        const scoresPath = join(options.outDir, 'scores.json');
        mkdirSync(options.outDir, { recursive: true });
        const params = options.params as {
          lines: { id: string; takes: { start: number; end: number }[] }[];
        };
        const rows: unknown[] = [];
        for (const line of params.lines) {
          line.takes.forEach((take, index) => {
            rows.push({
              lineId: line.id,
              takeNumber: index + 1,
              start: take.start,
              end: take.end,
              score: 0.9,
              coverage: 1,
              silenceScore: 1,
              repeatedPrefixWords: 0,
              reasons: [],
            });
          });
        }
        writeFileSync(scoresPath, JSON.stringify({ scores: rows }));
        return Promise.resolve({
          protocol: 1,
          ok: true,
          outputs: { scores: scoresPath },
          findings: [],
          tool_version: 'test',
        });
      },
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const executions = { count: 0 };
    const afterKind: NodeKind<Record<string, unknown>, { summary: 'json' }> = {
      kind: 'after-picks-graph',
      version: '1',
      params: z.record(z.string(), z.unknown()),
      inputs: { choices: 'json' },
      outputs: { summary: 'json' },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute(ctx: NodeContext<Record<string, unknown>>): Promise<Record<'summary', Asset>> {
        executions.count += 1;
        const choicesAsset = ctx.inputs.choices;
        if (choicesAsset === undefined) {
          return Promise.reject(new Error('needs choices'));
        }
        const summaryPath = join(ctx.tmpDir, 'summary.json');
        writeFileSync(summaryPath, readFileSync(choicesAsset.path, 'utf8'));
        return Promise.resolve({
          summary: {
            key: outputAssetKey('after-node', 'summary'),
            type: 'json',
            path: summaryPath,
            sha256: '0'.repeat(64),
            bytes: 0,
            producedBy: {
              node: 'after-node',
              kind: 'after-picks-graph',
              kindVersion: '1',
              inputs: [],
            },
          },
        });
      },
    };
    const registry = new NodeKindRegistry([matchNode, createPicksNode(), afterKind]);
    const choicesPath = join(editDir, 'choices.json');
    const plan = buildPlan(
      [
        {
          id: 'match-node',
          kind: 'match-takes',
          params: {
            scriptPath,
            title: 'Graph fixture',
            key: 'graph-fixture',
            port: 18769,
            source: 'footage/TEST.MOV',
            proxy: 'tmp/take-choice/proxy.mp4',
            transcript: 'transcripts/TEST.json',
          },
          inputs: { words: 'graph-words', audio: 'graph-audio' },
        },
        {
          id: 'picks-node',
          kind: 'picks',
          params: { choicesPath, reelRoot: reelDir },
          inputs: { takes: outputAssetKey('match-node', 'takes') },
        },
        {
          id: 'after-node',
          kind: 'after-picks-graph',
          params: {},
          inputs: { choices: outputAssetKey('picks-node', 'choices') },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'graph-words', type: 'words', sha256: wordsAsset.sha256 },
          { key: 'graph-audio', type: 'audio', sha256: audioAsset.sha256 },
        ],
      },
    );
    const root = scratchDir();
    const workDir = join(root, 'work');
    const silentLogger = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    };
    const runPlan = () =>
      executePlan(plan, {
        registry,
        editDir,
        workDir,
        runId: 'graph-run',
        cacheRootDir: join(root, 'cache'),
        jobs: 1,
        memoryBudgetMb: 2048,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        inputAssets: { 'graph-words': wordsAsset, 'graph-audio': audioAsset },
      });
    const stopped = await runPlan();
    expect(stopped.exitCode).toBe(3);
    expect(stopped.waitingNodeId).toBe('picks-node');
    expect(executions.count).toBe(0);
    expect(existsSync(join(workDir, 'match-node-takes.yaml'))).toBe(true);
    const generated = parseTakesYaml(readFileSync(join(workDir, 'match-node-takes.yaml'), 'utf8'));
    const secondTake = generated.lines[0]?.takes[1];
    if (secondTake === undefined) {
      throw new Error('generated takes should have a second take for line 1');
    }
    writeFileSync(
      choicesPath,
      JSON.stringify({
        lines: {
          '1': {
            choice: 'take',
            take: 2,
            start: secondTake.start,
            end: secondTake.end,
            note: '',
          },
          '2': { choice: 'skip', note: '' },
        },
        answers: {},
      }),
    );
    const resumed = await runPlan();
    expect(resumed.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    const summary = resumed.assets[outputAssetKey('after-node', 'summary')];
    expect(summary).toBeDefined();
    if (summary !== undefined) {
      expect(readFileSync(summary.path, 'utf8')).toMatch(/"take":\s*2/);
    }
  }, 20_000);
});
