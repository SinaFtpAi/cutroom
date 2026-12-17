import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import { CaptionsParamsSchema, createCaptionsNode } from '../src/captions.js';
import type { CaptionsParams } from '../src/captions.js';
import { buildCutTimeline } from '../src/cut-plan.js';
import type { PlannedSegment } from '../src/cut-plan.js';

/**
 * The `captions` node kind (task P3.09): builds caption groups from a
 * measured cut-plan timeline plus aligned words, and for the libass
 * engine writes the ASS script asset the final encode burns. Measured
 * timeline edges place the words, so declared segment spans in the
 * params only name the segments and their sources.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/** Creates one empty scratch folder for node inputs and outputs. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-captions-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds one planned segment row for {@link buildCutTimeline}.
 *
 * @param id - Segment id.
 * @param inFrame - Measured source in frame.
 * @param outFrame - Measured source out frame (exclusive).
 * @returns The planned segment.
 */
function plannedSegment(id: string, inFrame: number, outFrame: number): PlannedSegment {
  return {
    id,
    source: 'A',
    sourcePath: 'source.mp4',
    inFrame,
    outFrame,
    inSeconds: inFrame / 30,
    outSeconds: outFrame / 30,
    inPinned: false,
    outPinned: false,
    firstOnsetSeconds: inFrame / 30,
    lastOffsetSeconds: outFrame / 30,
    windowStartFrame: inFrame,
    windowEndFrame: outFrame,
    skipBeforeFrames: 0,
    skipAfterFrames: 0,
  };
}

/**
 * Builds one file asset pointing at a real scratch file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-${path}`,
    type,
    path,
    sha256: 'c'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Writes the measured timeline asset the node consumes: segment L01
 * measured at source frames 12 to 102 and L02 at 141 to 234, so L02
 * lands on the timeline at frame 90 while its words sit at source
 * seconds from 4.8 on.
 *
 * @returns The timeline asset.
 */
function timelineAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'timeline.json');
  const timeline = buildCutTimeline(
    [plannedSegment('L01', 12, 102), plannedSegment('L02', 141, 234)],
    { num: 30, den: 1 },
  );
  writeFileSync(path, `${JSON.stringify(timeline)}\n`, 'utf8');
  return fileAsset(path, 'timeline');
}

/**
 * Writes the aligned words asset: four words inside each measured
 * segment, in source seconds.
 *
 * @returns The words asset.
 */
function wordsAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'words.json');
  const words = [
    { text: 'alpha', start: 0.5, end: 0.9 },
    { text: 'beta', start: 1.0, end: 1.4 },
    { text: 'gamma', start: 1.5, end: 1.9 },
    { text: 'delta', start: 2.0, end: 2.4 },
    { text: 'one', start: 4.8, end: 5.2 },
    { text: 'two', start: 5.3, end: 5.7 },
    { text: 'three', start: 5.8, end: 6.2 },
    { text: 'four', start: 6.3, end: 6.7 },
  ];
  writeFileSync(path, `${JSON.stringify({ words })}\n`, 'utf8');
  return fileAsset(path, 'words');
}

/**
 * Builds a node context with silent logs and a fresh tmp folder.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus every finding the node added.
 */
function makeContext(
  params: CaptionsParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<CaptionsParams>; findings: Finding[] } {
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

/**
 * Base libass params over both declared segments.
 *
 * @param overrides - Params fields to replace for one test.
 * @returns The parsed params.
 */
function libassParams(overrides: Record<string, unknown> = {}): CaptionsParams {
  return CaptionsParamsSchema.parse({
    rate: { num: 30, den: 1 },
    engine: 'libass',
    style: 'band',
    font: 'Vazirmatn',
    weight: 800,
    words: [3, 5],
    width: 1080,
    height: 1920,
    marginV: 165,
    wordsSourceId: 'A',
    segments: [
      { id: 'L01', sourceId: 'A', sourceStartFrame: 0, sourceEndFrame: 108 },
      { id: 'L02', sourceId: 'A', sourceStartFrame: 132, sourceEndFrame: 243 },
    ],
    ...overrides,
  });
}

describe('captions node (P3.09)', () => {
  it('writes a libass ASS asset timed by the measured timeline', async () => {
    const { ctx } = makeContext(libassParams(), {
      words: wordsAsset(),
      timeline: timelineAsset(),
    });
    const result = await createCaptionsNode().execute(ctx);
    expect(result.captionsAss.type).toBe('captions');
    expect(result.captionsAss.path.endsWith('.ass')).toBe(true);
    const script = readFileSync(result.captionsAss.path, 'utf8');
    expect(script).toContain('PlayResX: 1080');
    expect(script).toContain('alpha beta gamma delta');
    // L02's first word (source 4.8 s) lands at timeline 3.1 s because
    // the measured L02 clip starts at timeline frame 90 with its
    // source range starting at frame 141 (4.7 s).
    expect(script).toContain('0:00:03.10');
    expect(script).toContain('one two three four');
  });

  it('applies caption overrides and paints their highlight tone', async () => {
    const params = libassParams({
      overrides: {
        L01: [
          [2, 'alpha beta', { highlight: { alpha: 'bad' } }],
          [2, 'gamma delta'],
        ],
      },
    });
    const { ctx } = makeContext(params, { words: wordsAsset(), timeline: timelineAsset() });
    const result = await createCaptionsNode().execute(ctx);
    const script = readFileSync(result.captionsAss.path, 'utf8');
    // The bad tone #ff7a7a in ASS blue-green-red order. The bidi
    // isolate the text package wraps runs in sits between the colour
    // tag and the word, so the tag and the word are pinned apart.
    expect(script).toContain('{\\c&H7A7AFF&}');
    expect(script).toContain('alpha');
    expect(script).toContain('gamma delta');
  });

  it('refuses caption overrides naming an unknown segment (finding 9)', async () => {
    const params = libassParams({
      overrides: {
        L99: [[2, 'typo caption']],
      },
    });
    const { ctx } = makeContext(params, { words: wordsAsset(), timeline: timelineAsset() });
    await expect(createCaptionsNode().execute(ctx)).rejects.toMatchObject({
      finding: {
        code: 'CR-E3003',
        data: { unknownSegmentIds: ['L99'], reason: 'caption-override-unknown-segment' },
      },
    });
  });

  it('writes a JSON captions document for a non-libass engine', async () => {
    const params = libassParams({ engine: 'hyperframes' });
    const { ctx } = makeContext(params, { words: wordsAsset(), timeline: timelineAsset() });
    const result = await createCaptionsNode().execute(ctx);
    expect(result.captionsAss.path.endsWith('.json')).toBe(true);
    const document = JSON.parse(readFileSync(result.captionsAss.path, 'utf8')) as {
      engine: string;
      groups: { text: string }[];
      captions: { text: string }[];
      segments: { id: string; startFrame: number; endFrame: number }[];
      words: { segmentId: string; text: string; startFrame: number; endFrame: number }[];
    };
    expect(document.engine).toBe('hyperframes');
    expect(document.groups.map((group) => group.text)).toEqual([
      'alpha beta gamma delta',
      'one two three four',
    ]);
    // The measured timeline rides in the document (finding 1): the
    // cues and compose-layers nodes resolve against these segments
    // and words, which compile time cannot know. L01 measures 90
    // frames from frame 0; L02 follows for 93 frames. Words shift
    // by their clip offsets: alpha spoken at source 0.5 s sits at
    // timeline 0.1 s (frame 3) after L01's -0.4 s offset.
    expect(document.captions).toEqual(document.groups);
    expect(document.segments).toEqual([
      { id: 'L01', startFrame: 0, endFrame: 90 },
      { id: 'L02', startFrame: 90, endFrame: 183 },
    ]);
    expect(document.words[0]).toEqual({
      segmentId: 'L01',
      text: 'alpha',
      startFrame: 3,
      endFrame: 15,
    });
    expect(document.words.map((word) => word.segmentId)).toEqual([
      'L01',
      'L01',
      'L01',
      'L01',
      'L02',
      'L02',
      'L02',
      'L02',
    ]);
  });

  it('refuses a run without its words input', async () => {
    const { ctx } = makeContext(libassParams(), { timeline: timelineAsset() });
    await expect(createCaptionsNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('refuses blueprint segments missing from the measured timeline instead of dropping their words', async () => {
    const params = libassParams({
      segments: [
        { id: 'L01', sourceId: 'A', sourceStartFrame: 0, sourceEndFrame: 108 },
        { id: 'L02', sourceId: 'A', sourceStartFrame: 132, sourceEndFrame: 243 },
        { id: 'L03', sourceId: 'A', sourceStartFrame: 250, sourceEndFrame: 300 },
      ],
    });
    const { ctx } = makeContext(params, { words: wordsAsset(), timeline: timelineAsset() });
    const failure = await createCaptionsNode()
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    if (failure instanceof CutwrightError) {
      expect(failure.finding.code).toBe('CR-E3003');
      expect(failure.finding.data).toMatchObject({
        reason: 'timeline-missing-segments',
        missingSegmentIds: ['L03'],
      });
    }
  });

  it('refuses unsorted or reversed aligned words at the boundary', async () => {
    const makeWordsFile = (words: { text: string; start: number; end: number }[]): Asset => {
      const dir = scratchDir();
      const path = join(dir, 'words.json');
      writeFileSync(path, `${JSON.stringify({ words })}\n`, 'utf8');
      return fileAsset(path, 'words');
    };
    const unsorted = makeContext(libassParams(), {
      words: makeWordsFile([
        { text: 'beta', start: 1.0, end: 1.4 },
        { text: 'alpha', start: 0.5, end: 0.9 },
      ]),
      timeline: timelineAsset(),
    });
    await expect(createCaptionsNode().execute(unsorted.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });

    const reversed = makeContext(libassParams(), {
      words: makeWordsFile([{ text: 'alpha', start: 1.0, end: 0.5 }]),
      timeline: timelineAsset(),
    });
    await expect(createCaptionsNode().execute(reversed.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  });

  it('refuses a non-band libass style and maps position margins into the ASS style', async () => {
    const styled = makeContext(libassParams({ style: 'outline' }), {
      words: wordsAsset(),
      timeline: timelineAsset(),
    });
    await expect(createCaptionsNode().execute(styled.ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'unsupported-style' } },
    });

    const positioned = makeContext(libassParams({ marginL: 40, marginR: 50, alignment: 8 }), {
      words: wordsAsset(),
      timeline: timelineAsset(),
    });
    const result = await createCaptionsNode().execute(positioned.ctx);
    const script = readFileSync(result.captionsAss.path, 'utf8');
    expect(script).toContain(',40,50,165,');
    expect(script).toMatch(/Style: Default,[^\n]*,6,8,/);
  });

  it('keeps Persian ZWNJ text and converts digits through the captions node', async () => {
    const dir = scratchDir();
    const wordsPath = join(dir, 'words.json');
    const words = [
      { text: 'می‌خواهم', start: 0.5, end: 0.9 },
      { text: 'نسخه‌ی', start: 1.0, end: 1.4 },
      { text: 'يك', start: 1.5, end: 1.9 },
      { text: '1400', start: 2.0, end: 2.4 },
    ];
    writeFileSync(wordsPath, `${JSON.stringify({ words })}\n`, 'utf8');
    const params = libassParams({
      digits: 'persian',
      segments: [{ id: 'L01', sourceId: 'A', sourceStartFrame: 0, sourceEndFrame: 108 }],
    });
    const timelinePath = join(dir, 'timeline.json');
    writeFileSync(
      timelinePath,
      `${JSON.stringify(buildCutTimeline([plannedSegment('L01', 12, 102)], { num: 30, den: 1 }))}\n`,
      'utf8',
    );
    const { ctx } = makeContext(params, {
      words: fileAsset(wordsPath, 'words'),
      timeline: fileAsset(timelinePath, 'timeline'),
    });
    const result = await createCaptionsNode().execute(ctx);
    const script = readFileSync(result.captionsAss.path, 'utf8');
    // ZWNJ survives, Arabic yeh/kaf fold to Persian, Latin digits
    // become Persian digits under the preset digit style (C8).
    expect(script).toContain('می‌خواهم');
    expect(script).toContain('نسخه‌ی');
    expect(script).toContain('یک');
    expect(script).toContain('۱۴۰۰');
    expect(script).not.toContain('1400');
  });

  it('refuses segments from a source the words asset does not cover', async () => {
    const params = libassParams({ wordsSourceId: 'B' });
    const { ctx } = makeContext(params, { words: wordsAsset(), timeline: timelineAsset() });
    const failure = await createCaptionsNode()
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    expect((failure as CutwrightError).finding.code).toBe('CR-E3003');
  });
});
