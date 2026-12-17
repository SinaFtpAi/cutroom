import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, NodeContext } from '@cutwright/core';
import {
  CutwrightError,
  NodeKindRegistry,
  buildPlan,
  executePlan,
  outputAssetKey,
} from '@cutwright/core';
import { parseTakesYaml } from '@cutwright/takes';
import { afterEach, describe, expect, it } from 'vitest';

import type { MatchTakesParams } from '../src/match-takes.js';
import {
  MATCH_TAKES_MEMORY_MB,
  MatchTakesParamsSchema,
  buildSilenceDetectArgs,
  createMatchTakesNode,
  matchTakesNode,
  parseSilenceLines,
  speechBurstsFromSilences,
} from '../src/match-takes.js';

/**
 * The `match-takes` node kind (task P4.01): discovery in `@cutwright/takes`
 * plus the Python `score` operation for authority, writing
 * `edit/takes.yaml` in the takepick format. The bridge runner and the
 * audio-level burst measure are injected so these tests exercise the
 * node's mapping without spawning Python or ffmpeg; the real round trip
 * runs under `@real` against reel 15.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder for inputs and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-match-takes-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the input assets the node consumes.
 *
 * @param wordsContent - Content of the words asset file.
 * @returns Fixed words and audio assets pointing at real scratch files.
 */
function inputAssets(wordsContent = defaultWordsJson()): { words: Asset; audio: Asset } {
  const dir = scratchDir();
  const wordsPath = join(dir, 'words.json');
  const audioPath = join(dir, 'R15.wav');
  writeFileSync(wordsPath, wordsContent);
  writeFileSync(audioPath, 'fake audio');
  const producedBy = { node: 'align', kind: 'align', kindVersion: '1', inputs: [] };
  return {
    words: {
      key: 'words-key',
      type: 'words',
      path: wordsPath,
      sha256: 'a'.repeat(64),
      bytes: 10,
      producedBy,
    },
    audio: {
      key: 'audio-key',
      type: 'audio',
      path: audioPath,
      sha256: 'b'.repeat(64),
      bytes: 10,
      producedBy,
    },
  };
}

/**
 * The default aligned-words document: two clean takes of line 1.
 *
 * @returns The words JSON text.
 */
function defaultWordsJson(): string {
  return JSON.stringify({
    segments: [
      {
        start: 10,
        end: 12.9,
        text: 'سلام دنیا سلام دنیا',
        words: [
          { text: 'سلام', start: 10, end: 10.4 },
          { text: 'دنیا', start: 10.5, end: 10.9 },
          { text: 'سلام', start: 12, end: 12.4 },
          { text: 'دنیا', start: 12.5, end: 12.9 },
        ],
      },
    ],
  });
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
 * @returns The context plus the recorded log lines and findings.
 */
function makeContext(
  params: MatchTakesParams,
  inputs: Record<string, Asset>,
): {
  ctx: NodeContext<MatchTakesParams>;
  logs: RecordedLog[];
  findings: Finding[];
  tmpDir: string;
  outDir: string;
} {
  const root = scratchDir();
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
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
  const ctx: NodeContext<MatchTakesParams> = {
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
 * A fake `score` bridge runner: records its options and writes
 * `scores.json` rows derived from the requested takes (the second take
 * of a line scores better, so the pick suggestion is observable).
 *
 * @param behavior - Failure mode to simulate.
 * @returns The fake runner plus a getter for the captured options.
 */
function fakeBridge(
  behavior: 'ok' | 'fail' | 'no-output' | 'malformed' | 'bad-shape' | 'missing-file' = 'ok',
): {
  runner: (options: RunBridgeOptions) => Promise<BridgeResponse>;
  captured: RunBridgeOptions | null;
} {
  let captured: RunBridgeOptions | null = null;
  const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
    captured = options;
    if (behavior === 'fail') {
      return Promise.resolve({
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          {
            code: 'CR-E2001',
            severity: 'error',
            message: 'The takepick tool failed.',
            hint: 'Read the tool log.',
          },
        ],
        tool_version: '0.1.0',
      });
    }
    const scoresPath = join(options.outDir, 'scores.json');
    if (behavior === 'malformed') {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(scoresPath, 'not json');
    } else if (behavior === 'bad-shape') {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(
        scoresPath,
        JSON.stringify({ scores: [{ lineId: 1, takeNumber: 'soon', start: -1, end: 0 }] }),
      );
    } else if (behavior === 'ok') {
      mkdirSync(options.outDir, { recursive: true });
      const params = options.params as {
        lines: {
          id: string;
          takes: { start: number; end: number }[];
        }[];
      };
      const rows: unknown[] = [];
      for (const line of params.lines) {
        line.takes.forEach((take, index) => {
          const takeNumber = index + 1;
          rows.push({
            lineId: line.id,
            takeNumber,
            start: take.start,
            end: take.end,
            score: takeNumber === 2 ? 0.9 : 0.5,
            coverage: takeNumber === 2 ? 1 : 0.5,
            silenceScore: 1,
            repeatedPrefixWords: 0,
            reasons: takeNumber === 2 ? [] : ['says 50% of the line'],
          });
        });
      }
      writeFileSync(scoresPath, JSON.stringify({ scores: rows }));
    }
    return Promise.resolve({
      protocol: 1,
      ok: true,
      outputs: behavior === 'no-output' ? {} : { scores: scoresPath },
      findings: [],
      tool_version: '0.1.0',
    });
  };
  return {
    runner,
    get captured(): RunBridgeOptions | null {
      return captured;
    },
  };
}

/**
 * Builds happy-path params with one scored line and one line without
 * takes in the fixture words.
 *
 * @returns Parsed node params.
 */
function happyParams(): MatchTakesParams {
  return MatchTakesParamsSchema.parse({
    script: [
      { id: '1', text: 'سلام دنیا' },
      { id: '2', text: 'خط بدون برداشت' },
    ],
    title: 'Reel test',
    key: 'reel-test',
    port: 8779,
    source: 'footage/R.MOV',
    proxy: 'tmp/take-choice/proxy.mp4',
    transcript: 'transcripts/R-aligned.json',
    intro: 'Pick one take per line.',
  });
}

describe('match-takes node kind (P4.01)', () => {
  it('declares the frozen kind shape', () => {
    expect(matchTakesNode.kind).toBe('match-takes');
    expect(matchTakesNode.inputs).toEqual({ words: 'words', audio: 'audio' });
    expect(matchTakesNode.outputs).toEqual({ takes: 'report', scores: 'json' });
    expect(matchTakesNode.deterministic).toBe(true);
    // Version 2: compiler-shaped runs now fail instead of writing invented
    // presentation defaults, so version-1 cached outputs must not be served.
    expect(matchTakesNode.version).toBe('2');
    expect(matchTakesNode.resources).toEqual({ memoryMb: MATCH_TAKES_MEMORY_MB });
    expect(createMatchTakesNode().kind).toBe('match-takes');
  });

  it('validates params and rejects a bad port, key or duplicate script ids', () => {
    expect(MatchTakesParamsSchema.parse({})).toEqual({});
    expect(() => MatchTakesParamsSchema.parse({ port: 80 })).toThrow();
    expect(() => MatchTakesParamsSchema.parse({ key: 'Bad Key' })).toThrow();
    expect(() =>
      MatchTakesParamsSchema.parse({
        script: [
          { id: '1', text: 'one' },
          { id: '1', text: 'two' },
        ],
      }),
    ).toThrow();
  });

  it('scores timed candidates through the bridge and writes takes.yaml', async () => {
    const { words, audio } = inputAssets();
    const fake = fakeBridge();
    const burstsSeen: { path: string; silenceDb: number; minSeconds: number }[] = [];
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: (audioPath, options) => {
        burstsSeen.push({
          path: audioPath,
          silenceDb: options.silenceDb,
          minSeconds: options.silenceMinSeconds,
        });
        return Promise.resolve([{ start: 14, end: 14.9 }]);
      },
    });
    const { ctx, findings, tmpDir } = makeContext(happyParams(), { words, audio });

    const assets = await node.execute(ctx);

    const options = fake.captured;
    if (options === null) {
      throw new Error('fake runner was not called');
    }
    expect(options.tool).toBe('takepick');
    expect(options.operation).toBe('score');
    expect(options.inputs).toEqual({ words: words.path });
    expect(options.memoryMb).toBe(MATCH_TAKES_MEMORY_MB);
    expect(options.params).toEqual({
      lines: [
        {
          id: '1',
          script: 'سلام دنیا',
          takes: [
            { start: 10, end: 10.9 },
            { start: 12, end: 12.9 },
          ],
        },
        { id: '2', script: 'خط بدون برداشت', takes: [] },
      ],
    });
    expect(burstsSeen).toEqual([{ path: audio.path, silenceDb: -40, minSeconds: 0.35 }]);

    const takesPath = join(tmpDir, 'takes.yaml');
    const document = parseTakesYaml(readFileSync(takesPath, 'utf8'));
    expect(document.title).toBe('Reel test');
    const line1 = document.lines[0];
    expect(line1?.takes.map((take) => [take.start, take.end])).toEqual([
      [10, 10.9],
      [12, 12.9],
      [14, 14.9],
    ]);
    expect(line1?.takes[1]?.pick).toBe(true);
    expect(line1?.takes[2]?.note).toBe('words not timed');
    expect(document.lines[1]?.takes).toEqual([]);

    const takesContent = readFileSync(takesPath);
    expect(assets.takes.type).toBe('report');
    expect(assets.takes.path).toBe(takesPath);
    expect(assets.takes.bytes).toBe(takesContent.byteLength);
    expect(assets.takes.sha256).toBe(createHash('sha256').update(takesContent).digest('hex'));
    expect(assets.takes.producedBy).toEqual({
      node: 'match-takes',
      kind: 'match-takes',
      kindVersion: matchTakesNode.version,
      inputs: ['words-key', 'audio-key'],
    });
    expect(assets.scores.type).toBe('json');
    // Bridge scores stage inside tmpDir (not outDir): the executor
    // owns outDir and only publishes assets staged in tmpDir.
    expect(options.outDir).toBe(join(tmpDir, 'bridge-scores'));
    expect(assets.scores.path).toBe(join(tmpDir, 'bridge-scores', 'scores.json'));

    // Line 2 has no candidate anywhere: one actionable warning, no failure.
    expect(findings).toMatchObject([
      { code: 'CR-W3701', severity: 'warning', data: { lineId: '2' } },
    ]);
  });

  it('reads the script from scriptPath when no inline script is given', async () => {
    const { words, audio } = inputAssets();
    const dir = scratchDir();
    const scriptPath = join(dir, 'script.yaml');
    writeFileSync(scriptPath, '- id: "1"\n  text: "سلام دنیا"\n');
    const params = MatchTakesParamsSchema.parse({
      scriptPath,
      title: 'Reel test',
      key: 'reel-test',
      source: 'footage/R.MOV',
      proxy: 'tmp/take-choice/proxy.mp4',
      transcript: 'transcripts/R-aligned.json',
    });
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge().runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx, tmpDir } = makeContext(params, { words, audio });

    await node.execute(ctx);

    const document = parseTakesYaml(readFileSync(join(tmpDir, 'takes.yaml'), 'utf8'));
    expect(document.lines.map((line) => line.id)).toEqual(['1']);
    expect(document.lines[0]?.takes).toHaveLength(2);
  });

  it('throws CR-E3701 without a script and for explicit take assignments', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge().runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const noScript = makeContext(MatchTakesParamsSchema.parse({}), { words, audio });
    await expect(node.execute(noScript.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });

    const explicit = makeContext(
      MatchTakesParamsSchema.parse({
        script: [{ id: '1', text: 'سلام دنیا' }],
        takes: { from: [{ line: '1' }] },
      }),
      { words, audio },
    );
    await expect(node.execute(explicit.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
  });

  it('throws CR-E2001 when the words or audio input is missing, before calling the bridge', async () => {
    const { words, audio } = inputAssets();
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const noWords = makeContext(happyParams(), { audio });
    await expect(node.execute(noWords.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    const noAudio = makeContext(happyParams(), { words });
    await expect(node.execute(noAudio.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
    expect(fake.captured).toBeNull();
  });

  it('throws CR-E3701 when the words asset is not a transcript document', async () => {
    const { words, audio } = inputAssets('{"segments":"nope"}');
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge().runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
  });

  it('throws the tool finding when the bridge reports failure', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge('fail').runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toBeInstanceOf(CutwrightError);
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001', message: 'The takepick tool failed.' },
    });
  });

  it('throws CR-E2001 when the bridge response has no scores output', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge('no-output').runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('throws CR-E3701 when the scores output is malformed', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge('malformed').runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
  });

  it('throws CR-E3701 when the scores rows do not follow the score shape', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge('bad-shape').runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
  });

  it('throws CR-E2001 when the scores output file cannot be read', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge('missing-file').runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx } = makeContext(happyParams(), { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001', data: { reason: 'unreadable-scores' } },
    });
  });

  it('throws CR-E3701 before the bridge when the script file cannot be read', async () => {
    const { words, audio } = inputAssets();
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const params = MatchTakesParamsSchema.parse({
      scriptPath: join(scratchDir(), 'no-such-script.yaml'),
      title: 'Reel test',
      key: 'reel-test',
      source: 'footage/R.MOV',
      proxy: 'tmp/take-choice/proxy.mp4',
      transcript: 'transcripts/R-aligned.json',
    });
    const { ctx } = makeContext(params, { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
    expect(fake.captured).toBeNull();
  });

  it('throws CR-E3701 before the bridge when the words file cannot be read', async () => {
    const { words, audio } = inputAssets();
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const missingWords = { ...words, path: `${words.path}.missing` };
    const { ctx } = makeContext(happyParams(), { words: missingWords, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3701' },
    });
    expect(fake.captured).toBeNull();
  });

  it('does not warn about a line with no candidate when the line is optional', async () => {
    const { words, audio } = inputAssets();
    const node = createMatchTakesNode({
      bridgeRunner: fakeBridge().runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const params = MatchTakesParamsSchema.parse({
      script: [
        { id: '1', text: 'سلام دنیا' },
        { id: '2', text: 'خط بدون برداشت', optional: true },
      ],
      title: 'Reel test',
      key: 'reel-test',
      source: 'footage/R.MOV',
      proxy: 'tmp/take-choice/proxy.mp4',
      transcript: 'transcripts/R-aligned.json',
    });
    const { ctx, findings, tmpDir } = makeContext(params, { words, audio });
    await node.execute(ctx);
    expect(findings).toEqual([]);
    const document = parseTakesYaml(readFileSync(join(tmpDir, 'takes.yaml'), 'utf8'));
    expect(document.lines[1]?.takes).toEqual([]);
    expect(document.lines[1]?.optional).toBe(true);
  });

  it('fails CR-E3701 naming the missing presentation fields for compiler-shaped params', async () => {
    // The compiler passes only scriptPath and takes.from today
    // (compile.ts match-takes wiring). The node must refuse instead of
    // inventing a title, key, source and transcript that collide across
    // reels and point the picker at the wrong files; the refusal happens
    // before the bridge runs and writes nothing, so no wrong takes.yaml
    // can be cached and served later.
    const { words, audio } = inputAssets();
    const dir = scratchDir();
    const scriptPath = join(dir, 'script.yaml');
    writeFileSync(scriptPath, '- id: "1"\n  text: "سلام دنیا"\n');
    const params = MatchTakesParamsSchema.parse({
      scriptPath,
      takes: { from: 'auto' },
    });
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const { ctx, tmpDir } = makeContext(params, { words, audio });
    await expect(node.execute(ctx)).rejects.toMatchObject({
      finding: {
        code: 'CR-E3701',
        data: {
          missing: ['title', 'key', 'source', 'proxy', 'transcript'],
        },
      },
    });
    expect(fake.captured).toBeNull();
    expect(existsSync(join(tmpDir, 'takes.yaml'))).toBe(false);
  });
});

describe('match-takes through executePlan (Codex blockers 1 and 5)', () => {
  const silentLogger = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };

  it('publishes takes and scores through the executor instead of being rejected', async () => {
    const { words, audio } = inputAssets();
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: fake.runner,
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const registry = new NodeKindRegistry([node]);
    const plan = buildPlan(
      [
        {
          id: 'match-node',
          kind: 'match-takes',
          params: happyParams(),
          inputs: { words: 'words-key', audio: 'audio-key' },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'words-key', type: 'words', sha256: words.sha256 },
          { key: 'audio-key', type: 'audio', sha256: audio.sha256 },
        ],
      },
    );
    const root = scratchDir();
    const workDir = join(root, 'work');
    const outcome = await executePlan(plan, {
      registry,
      editDir: join(root, 'edit'),
      workDir,
      jobs: 1,
      memoryBudgetMb: 2048,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      inputAssets: { 'words-key': words, 'audio-key': audio },
    });
    expect(outcome.exitCode).toBe(0);
    const takesAsset = outcome.assets[outputAssetKey('match-node', 'takes')];
    const scoresAsset = outcome.assets[outputAssetKey('match-node', 'scores')];
    expect(takesAsset?.path).toBe(join(workDir, 'match-node-takes.yaml'));
    expect(scoresAsset?.path).toBe(join(workDir, 'match-node-scores.json'));
    expect(existsSync(takesAsset?.path ?? '')).toBe(true);
    const document = parseTakesYaml(readFileSync(takesAsset?.path ?? '', 'utf8'));
    expect(document.lines[0]?.takes).toHaveLength(2);
  });

  it('invalidates the cache when the scriptPath file is edited in place', async () => {
    const { words, audio } = inputAssets();
    const root = scratchDir();
    const scriptPath = join(root, 'script.yaml');
    const writeScript = (text: string): void => {
      writeFileSync(scriptPath, `- id: "1"\n  text: "${text}"\n`);
    };
    writeScript('سلام دنیا');
    let bridgeCalls = 0;
    const fake = fakeBridge();
    const node = createMatchTakesNode({
      bridgeRunner: (options) => {
        bridgeCalls += 1;
        return fake.runner(options);
      },
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const registry = new NodeKindRegistry([node]);
    const params = MatchTakesParamsSchema.parse({
      scriptPath,
      title: 'Reel test',
      key: 'reel-test',
      source: 'footage/R.MOV',
      proxy: 'tmp/take-choice/proxy.mp4',
      transcript: 'transcripts/R-aligned.json',
    });
    const plan = buildPlan(
      [
        {
          id: 'match-node',
          kind: 'match-takes',
          params,
          inputs: { words: 'words-key', audio: 'audio-key' },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'words-key', type: 'words', sha256: words.sha256 },
          { key: 'audio-key', type: 'audio', sha256: audio.sha256 },
        ],
      },
    );
    const workDir = join(root, 'work');
    const cacheRootDir = join(root, 'cache');
    const runOnce = (runId: string) =>
      executePlan(plan, {
        registry,
        editDir: join(root, 'edit'),
        workDir,
        cacheRootDir,
        runId,
        jobs: 1,
        memoryBudgetMb: 2048,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        inputAssets: { 'words-key': words, 'audio-key': audio },
      });

    await runOnce('script-run-1');
    expect(bridgeCalls).toBe(1);
    // Same params, same input hashes, edited script file: the cache
    // must miss, or the stale takes for the old script are served.
    writeScript('سلام دنیا دوباره');
    await runOnce('script-run-2');
    expect(bridgeCalls).toBe(2);
    const document = parseTakesYaml(readFileSync(join(workDir, 'match-node-takes.yaml'), 'utf8'));
    expect(document.lines[0]?.script).toBe('سلام دنیا دوباره');
    // Restoring the first script hits its cache entry again.
    writeScript('سلام دنیا');
    await runOnce('script-run-3');
    expect(bridgeCalls).toBe(2);
  });
});

/**
 * Runs a closure expected to throw a CutwrightError and returns its
 * finding code, so code assertions stay typed under the strict lint.
 *
 * @param run - The call expected to throw.
 * @returns The thrown finding code.
 */
function thrownCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

describe('silence measurement helpers (P4.01)', () => {
  it('builds silencedetect arguments for the audio stream only', () => {
    expect(buildSilenceDetectArgs('/media/R15.wav', -40, 0.35)).toEqual([
      '-hide_banner',
      '-i',
      '/media/R15.wav',
      '-map',
      '0:a:0',
      '-af',
      'silencedetect=noise=-40dB:d=0.35',
      '-f',
      'null',
      '-',
    ]);
    expect(thrownCode(() => buildSilenceDetectArgs('/media/R15.wav', Number.NaN, 0.35))).toBe(
      'CR-E3701',
    );
    expect(thrownCode(() => buildSilenceDetectArgs('/media/R15.wav', -40, 0))).toBe('CR-E3701');
  });

  it('pairs silence start and end lines from ffmpeg stderr', () => {
    const lines = [
      '[Parsed_silencedetect_0 @ 0x1] silence_start: 0',
      '[Parsed_silencedetect_0 @ 0x1] silence_end: 1.546583 | silence_duration: 1.546583',
      '[Parsed_silencedetect_0 @ 0x1] silence_start: 4.789979',
      '[Parsed_silencedetect_0 @ 0x1] silence_end: 5.374896 | silence_duration: 0.584917',
      'some other ffmpeg line',
      '[Parsed_silencedetect_0 @ 0x1] silence_start: 9.4875',
    ];
    expect(parseSilenceLines(lines)).toEqual([
      { start: 0, end: 1.546583 },
      { start: 4.789979, end: 5.374896 },
      { start: 9.4875, end: null },
    ]);
  });

  it('keeps the first silence start when a second start arrives before its end', () => {
    // ffmpeg can repeat silence_start when an end line is missed in
    // the log; the pending silence keeps its earliest start instead
    // of being overwritten by the later one.
    expect(
      parseSilenceLines([
        'silence_start: 1',
        'silence_start: 2',
        'silence_end: 3 | silence_duration: 2',
      ]),
    ).toEqual([{ start: 1, end: 3 }]);
  });

  it('turns silences into the speech bursts between them, edges included', () => {
    expect(
      speechBurstsFromSilences(
        [
          { start: 0, end: 1.5 },
          { start: 4.8, end: 5.4 },
          { start: 9.5, end: null },
        ],
        12,
      ),
    ).toEqual([
      { start: 1.5, end: 4.8 },
      { start: 5.4, end: 9.5 },
    ]);
  });
});
