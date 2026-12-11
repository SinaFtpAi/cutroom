import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterEach, describe, expect, it } from 'vitest';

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
): { ctx: NodeContext<PicksParams>; findings: Finding[]; outDir: string } {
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
  return { ctx, findings, outDir };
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
    const { ctx, outDir } = makeContext(
      { choicesPath: reel.choicesPath },
      { takes: reel.takesAsset },
    );
    const outputs = await testNode().execute(ctx);
    const asset = outputs.choices;
    expect(asset.type).toBe('json');
    expect(existsSync(join(outDir, 'choices.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, 'choices.json'), 'utf8')) as unknown).toEqual(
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
});
