import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { STATION_NAMES, EditSchema } from '@cutwright/schema';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CLIPS_ENTRY_STATION,
  CLIPS_ENTRY_STATION_NAME,
  ClipsParamsSchema,
  buildClipReelEdits,
  createClipsNode,
} from '../src/clips.js';
import type { ClipCandidate, ClipsBridgeRunner, ClipsParams } from '../src/clips.js';
import { CutReelParamsSchema, createCutReelNode } from '../src/cut-reel.js';
import { buildCutTimeline } from '../src/cut-plan.js';
import type { PlannedSegment } from '../src/cut-plan.js';
import { ExportQaParamsSchema, createExportQaNode } from '../src/export-qa.js';

/**
 * The `clips` node kind and the `make-clips` builder (task P14.10):
 * a thin bridge caller over the Python `clips` tool plus the pure
 * builder that turns chosen candidates into reel edits entering the
 * line at station 2. The bridge runner is injected so the node's
 * mapping is pinned without spawning Python; the real round trip is
 * pinned by the last test here and by the Python tool's own tests.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/** Creates one empty scratch folder for assets and outputs. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-clips-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds one transcript asset pointing at a real scratch file.
 *
 * @returns A fixed words asset.
 */
function transcriptAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'words.json');
  writeFileSync(path, `${JSON.stringify({ source: 'long.mov', segments: [] })}\n`, 'utf8');
  return {
    key: 'transcript-key',
    type: 'words',
    path,
    sha256: 'a'.repeat(64),
    bytes: 10,
    producedBy: { node: 'align', kind: 'align', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds one optional face-track asset.
 *
 * @returns A fixed json asset.
 */
function faceTrackAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'face-track.json');
  writeFileSync(path, `${JSON.stringify({ tracks: [] })}\n`, 'utf8');
  return {
    key: 'face-track-key',
    type: 'json',
    path,
    sha256: 'c'.repeat(64),
    bytes: 10,
    producedBy: { node: 'head-track', kind: 'head-track', kindVersion: '1', inputs: [] },
  };
}

/**
 * Writes one candidates manifest file the fake tool returns.
 *
 * @param dir - Folder to write the manifest into.
 * @returns The manifest file path.
 */
function candidatesFile(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'clips.json');
  writeFileSync(path, `${JSON.stringify({ tool: 'clips', candidates: [] })}\n`, 'utf8');
  return path;
}

/**
 * Builds a fake bridge runner answering with one canned response.
 *
 * @param build - Builds the response from the request options.
 * @returns The fake runner.
 */
function fakeRunner(build: (options: RunBridgeOptions) => BridgeResponse): ClipsBridgeRunner {
  return (options: RunBridgeOptions): Promise<BridgeResponse> => Promise.resolve(build(options));
}

/**
 * Builds a node context with silent logs and fresh folders.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus every finding the node added.
 */
function makeContext<Params>(
  params: Params,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<Params>; findings: Finding[] } {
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

/** Default finder params, as the compiler would emit them. */
function baseParams(): ClipsParams {
  return ClipsParamsSchema.parse({});
}

/**
 * Builds one chosen candidate the builder tests consume.
 *
 * @param overrides - Fields to replace for one case.
 * @returns A valid candidate.
 */
function candidate(overrides: Partial<ClipCandidate> = {}): ClipCandidate {
  return {
    id: 'short-01',
    startSeconds: 10.0,
    endSeconds: 40.0,
    durationSeconds: 30.0,
    startFrame: 300,
    endFrame: 1200,
    score: 0.82,
    hookScore: 0.95,
    reason: 'hook=0.95, standalone=0.90',
    text: 'Why does this fail? Here is the fix.',
    segmentIndices: [0],
    selectedCrop: 'face-track 9:16',
    sentences: [
      { startSeconds: 10.0, endSeconds: 13.0, text: 'Why does this fail?' },
      { startSeconds: 13.5, endSeconds: 40.0, text: 'Here is the fix.' },
    ],
    ...overrides,
  };
}

describe('clips node (P14.10)', () => {
  it('declares the transcript port, an optional face-track port and a json output', () => {
    const kind = createClipsNode();
    expect(kind.kind).toBe('clips');
    expect(kind.inputs).toEqual({ transcript: 'words' });
    expect(kind.optionalInputs).toEqual({ faceTrack: 'json' });
    expect(kind.outputs).toEqual({ candidates: 'json' });
    expect(kind.deterministic).toBe(true);
  });

  it('stamps the candidates asset and forwards the wired inputs', async () => {
    let seen: RunBridgeOptions | undefined;
    const runner = fakeRunner((options) => {
      seen = options;
      return {
        protocol: 1,
        ok: true,
        outputs: { candidates: candidatesFile(options.outDir) },
        findings: [],
        tool_version: '0.1.0',
      };
    });
    const transcript = transcriptAsset();
    const faceTrack = faceTrackAsset();
    const { ctx, findings } = makeContext(baseParams(), { transcript, faceTrack });
    const result = await createClipsNode(runner).execute(ctx);
    expect(result.candidates.type).toBe('json');
    expect(JSON.parse(readFileSync(result.candidates.path, 'utf8'))).toMatchObject({
      tool: 'clips',
    });
    expect(findings).toEqual([]);
    expect(seen?.tool).toBe('clips');
    expect(seen?.operation).toBe('find');
    expect(seen?.inputs).toEqual({ transcript: transcript.path, faceTrack: faceTrack.path });
    expect(seen?.params).toMatchObject({ minDurationSeconds: 25, maxDurationSeconds: 50 });
  });

  it('omits the face-track input when no asset is wired', async () => {
    let seen: RunBridgeOptions | undefined;
    const runner = fakeRunner((options) => {
      seen = options;
      return {
        protocol: 1,
        ok: true,
        outputs: { candidates: candidatesFile(options.outDir) },
        findings: [],
        tool_version: '0.1.0',
      };
    });
    const transcript = transcriptAsset();
    const { ctx } = makeContext(baseParams(), { transcript });
    await createClipsNode(runner).execute(ctx);
    expect(seen?.inputs).toEqual({ transcript: transcript.path });
  });

  it('throws CR-E2001 when the transcript input asset is missing', async () => {
    const runner = fakeRunner(() => {
      throw new Error('runner must not be called');
    });
    const { ctx } = makeContext(baseParams(), {});
    const failure = await createClipsNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    expect(failure).toMatchObject({ finding: { code: 'CR-E2001' } });
  });

  it('throws CR-E4307 on an inverted duration window before calling the tool', async () => {
    const runner = fakeRunner(() => {
      throw new Error('runner must not be called');
    });
    const params = ClipsParamsSchema.parse({ minDurationSeconds: 50, maxDurationSeconds: 25 });
    const { ctx } = makeContext(params, { transcript: transcriptAsset() });
    const failure = await createClipsNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('throws when the tool reports success without a candidates output', async () => {
    const runner = fakeRunner(() => ({
      protocol: 1,
      ok: true,
      outputs: {},
      findings: [],
      tool_version: '0.1.0',
    }));
    const { ctx } = makeContext(baseParams(), { transcript: transcriptAsset() });
    const failure = await createClipsNode(runner)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    expect(failure).toMatchObject({ finding: { code: 'CR-E2001' } });
  });

  it('runs the real bridge operation on a synthetic transcript', async () => {
    // One real round trip through `uv run --frozen --project
    // py/tools/clips python -m clips.cutwright_node find`, so the TS
    // node, the bridge envelope and the Python handler are exercised
    // together. The transcript is synthetic aligned words: no ffmpeg
    // fixture is needed because the finder reads words, not media.
    const dir = scratchDir();
    const words: {
      text: string;
      start: number;
      end: number;
      confidence: number;
      aligned: boolean;
    }[] = [];
    let cursor = 1.0;
    const pushText = (text: string): void => {
      for (const token of text.split(' ')) {
        words.push({
          text: token,
          start: cursor,
          end: cursor + 0.45,
          // The align tool emits each word's score as `confidence`;
          // the finder must read that key on a real transcript.
          confidence: 0.92,
          aligned: true,
        });
        cursor += 0.5;
      }
    };
    pushText(
      'Why does your deploy fail at midnight? Here is the 3 step check that catches 90 percent of bad releases before production. This saves hours of debugging. You can verify it in 10 seconds. Every engineer runs into this exact problem when shipping fast. Measure the baseline first, change one variable at a time, and keep the proof.',
    );
    const transcriptPath = join(dir, 'words.json');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        source: 'long.mov',
        duration: cursor + 2,
        segments: [
          { start: 1, end: cursor, text: words.map((word) => word.text).join(' '), words },
        ],
        words,
      })}\n`,
      'utf8',
    );
    const transcript: Asset = {
      key: 'real-transcript-key',
      type: 'words',
      path: transcriptPath,
      sha256: 'd'.repeat(64),
      bytes: 10,
      producedBy: { node: 'align', kind: 'align', kindVersion: '1', inputs: [] },
    };
    const { ctx } = makeContext(baseParams(), { transcript });
    const result = await createClipsNode().execute(ctx);
    const manifest = JSON.parse(readFileSync(result.candidates.path, 'utf8')) as {
      candidates: { id: string; startSeconds: number }[];
    };
    expect(manifest.candidates.length).toBeGreaterThan(0);
    expect(existsSync(result.candidates.path)).toBe(true);
  }, 180_000);
});

describe('make-clips builder (P14.10)', () => {
  const options = { preset: 'demo/reel', sourceId: 'A', sourcePath: 'footage/long.mov' };

  it('builds one schema-valid reel edit per chosen candidate at station 2', () => {
    const built = buildClipReelEdits([candidate()], options);
    expect(built).toHaveLength(1);
    expect(built[0]?.entryStation).toBe(CLIPS_ENTRY_STATION);
    expect(CLIPS_ENTRY_STATION).toBe(2);
    // The number and the factory name must stay the same station:
    // factory.md section 3 numbers stations from 1 in the schema's
    // STATION_NAMES order, so station 2 is the second name.
    expect(built[0]?.entryStationName).toBe(CLIPS_ENTRY_STATION_NAME);
    expect(STATION_NAMES[CLIPS_ENTRY_STATION - 1]).toBe(CLIPS_ENTRY_STATION_NAME);
    expect(built[0]?.candidateId).toBe('short-01');
    const edit = EditSchema.parse(built[0]?.edit);
    expect(edit.kind).toBe('reel');
    expect(edit.preset).toBe('demo/reel');
    expect(edit.sources).toEqual([{ id: 'A', path: 'footage/long.mov' }]);
    expect(edit.segments).toEqual([
      { id: 'L01', source: 'A', in: 10.0, out: 13.0 },
      { id: 'L02', source: 'A', in: 13.5, out: 40.0 },
    ]);
    expect(edit.title).toContain('Why does this fail?');
  });

  it('falls back to one segment over the candidate range without sentences', () => {
    const built = buildClipReelEdits([candidate({ sentences: undefined })], options);
    const edit = EditSchema.parse(built[0]?.edit);
    expect(edit.segments).toEqual([{ id: 'L01', source: 'A', in: 10.0, out: 40.0 }]);
  });

  it('sorts chosen candidates by start and keeps their ids', () => {
    const later = candidate({
      id: 'short-02',
      startSeconds: 100,
      endSeconds: 130,
      durationSeconds: 30,
      sentences: undefined,
    });
    const built = buildClipReelEdits([later, candidate()], options);
    expect(built.map((entry) => entry.candidateId)).toEqual(['short-01', 'short-02']);
  });

  it('refuses overlapping chosen candidates with CR-E4307', () => {
    const overlapping = candidate({ id: 'short-02', startSeconds: 39.0, endSeconds: 60.0 });
    const failure = captureBuildError([candidate(), overlapping]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses a candidate whose end is not after its start', () => {
    const failure = captureBuildError([candidate({ endSeconds: 10.0 })]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses duplicate candidate ids', () => {
    const failure = captureBuildError([
      candidate(),
      candidate({ startSeconds: 100, endSeconds: 130 }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses an empty choice list', () => {
    const failure = captureBuildError([]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses a sentence whose end is not after its start', () => {
    const failure = captureBuildError([
      candidate({
        sentences: [{ startSeconds: 13.0, endSeconds: 13.0, text: 'No span.' }],
      }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses overlapping sentences inside one candidate', () => {
    const failure = captureBuildError([
      candidate({
        sentences: [
          { startSeconds: 10.0, endSeconds: 14.0, text: 'First overlaps.' },
          { startSeconds: 13.5, endSeconds: 40.0, text: 'Second starts inside it.' },
        ],
      }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses a sentence that starts before its candidate', () => {
    // A hand-edited manifest must not emit a segment outside the
    // chosen clip: the sentence is positive and non-overlapping, so
    // only the containment check (0.001s rounding tolerance) refuses it.
    const failure = captureBuildError([
      candidate({
        sentences: [
          { startSeconds: 9.5, endSeconds: 13.0, text: 'Starts before the clip.' },
          { startSeconds: 13.5, endSeconds: 40.0, text: 'Here is the fix.' },
        ],
      }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses a sentence that ends after its candidate', () => {
    const failure = captureBuildError([
      candidate({
        sentences: [
          { startSeconds: 10.0, endSeconds: 13.0, text: 'Why does this fail?' },
          { startSeconds: 13.5, endSeconds: 40.5, text: 'Ends after the clip.' },
        ],
      }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses negative start times with CR-E4307', () => {
    // The candidate and its sentences agree with each other, so only
    // the nonnegative check (and the edit schema behind it) refuses.
    const failure = captureBuildError([
      candidate({
        startSeconds: -10.0,
        sentences: [
          { startSeconds: -10.0, endSeconds: 13.0, text: 'Starts before zero.' },
          { startSeconds: 13.5, endSeconds: 40.0, text: 'Here is the fix.' },
        ],
      }),
    ]);
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });

  it('refuses an empty sourcePath with CR-E4307', () => {
    const failure = captureBuildError([candidate()], {
      preset: 'demo/reel',
      sourceId: 'A',
      sourcePath: '',
    });
    expect(failure).toMatchObject({ finding: { code: 'CR-E4307' } });
  });
});

describe('clip reel end to end (done when)', () => {
  it('renders one chosen candidate to a reel that passes export QA', async () => {
    // The done-when story in one chain: the real finder proposes a
    // candidate from a synthetic aligned transcript, the builder
    // makes its reel edit, the cut-reel node renders that edit from
    // a synthetic source, and the export-QA node passes the result.
    // The tone recipe mirrors the chapters done-when test (task
    // P14.01): a 1 kHz sine at volume 2.3 lands integrated loudness
    // near the -14 LUFS master, and setparams tags bt709 television
    // range so the colour checks see the delivery tags.
    const dir = scratchDir();
    const words: {
      text: string;
      start: number;
      end: number;
      confidence: number;
      aligned: boolean;
    }[] = [];
    let cursor = 1.0;
    const pushText = (text: string): void => {
      for (const token of text.split(' ')) {
        words.push({
          text: token,
          start: cursor,
          end: cursor + 0.45,
          // The align tool emits each word's score as `confidence`;
          // the finder must read that key on a real transcript.
          confidence: 0.92,
          aligned: true,
        });
        cursor += 0.5;
      }
    };
    pushText(
      'Why does your deploy fail at midnight? Here is the 3 step check that catches 90 percent of bad releases before production. This saves hours of debugging. You can verify it in 10 seconds. Every engineer runs into this exact problem when shipping fast. Measure the baseline first, change one variable at a time, and keep the proof.',
    );
    const sourceDurationSeconds = Math.ceil(cursor + 2);
    const sourcePath = join(dir, 'long.mp4');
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
        `testsrc=size=320x240:rate=30:duration=${String(sourceDurationSeconds)}`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=1000:duration=${String(sourceDurationSeconds)}:sample_rate=48000`,
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-filter:a',
        'volume=2.3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '30',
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
        sourcePath,
      ],
      { encoding: 'utf8', timeout: 300_000 },
    );
    expect(generated.status, `source generation failed: ${generated.stderr}`).toBe(0);

    const transcriptPath = join(dir, 'words.json');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        source: 'long.mp4',
        duration: sourceDurationSeconds,
        segments: [
          { start: 1, end: cursor, text: words.map((word) => word.text).join(' '), words },
        ],
        words,
      })}\n`,
      'utf8',
    );
    const transcript: Asset = {
      key: 'done-when-transcript-key',
      type: 'words',
      path: transcriptPath,
      sha256: 'e'.repeat(64),
      bytes: 10,
      producedBy: { node: 'align', kind: 'align', kindVersion: '1', inputs: [] },
    };
    const clipsCtx = makeContext(ClipsParamsSchema.parse({}), { transcript });
    const clipsResult = await createClipsNode().execute(clipsCtx.ctx);
    const manifest = JSON.parse(readFileSync(clipsResult.candidates.path, 'utf8')) as {
      candidates: ClipCandidate[];
    };
    const chosen = manifest.candidates[0];
    expect(chosen).toBeDefined();
    if (chosen === undefined) {
      throw new Error('the finder proposed no candidate for the done-when chain');
    }
    const built = buildClipReelEdits([chosen], {
      preset: 'demo/reel',
      sourceId: 'A',
      sourcePath,
    });
    const clipReel = built[0];
    expect(clipReel?.candidateId).toBe(chosen.id);
    expect(clipReel?.entryStation).toBe(CLIPS_ENTRY_STATION);
    if (clipReel === undefined) {
      throw new Error('the builder produced no reel edit');
    }
    // The edit schema also allows a segments file path in place of
    // rows; the builder always writes rows, and the render below
    // needs those rows, so refuse a path here instead of casting.
    const editSegments = clipReel.edit.segments;
    if (!Array.isArray(editSegments) || editSegments.length === 0) {
      throw new Error('the builder produced no segment rows to render');
    }
    const rate = { num: 30, den: 1 };
    const plannedSegments: PlannedSegment[] = editSegments.map((segment) => {
      const inFrame = Math.round(segment.in * rate.num);
      const outFrame = Math.round(segment.out * rate.num);
      return {
        id: segment.id,
        source: segment.source,
        sourcePath,
        inFrame,
        outFrame,
        inSeconds: inFrame / rate.num,
        outSeconds: outFrame / rate.num,
        // The finder's sentence edges are the decided cut edges, so
        // the planner rows are pinned, not silence-measured.
        inPinned: true,
        outPinned: true,
        firstOnsetSeconds: null,
        lastOffsetSeconds: null,
        windowStartFrame: inFrame,
        windowEndFrame: outFrame,
        skipBeforeFrames: 0,
        skipAfterFrames: 0,
      };
    });
    const timelinePath = join(dir, 'timeline.json');
    writeFileSync(
      timelinePath,
      `${JSON.stringify(buildCutTimeline(plannedSegments, rate))}\n`,
      'utf8',
    );
    const timelineAsset: Asset = {
      key: 'done-when-timeline-key',
      type: 'timeline',
      path: timelinePath,
      sha256: 'f'.repeat(64),
      bytes: 10,
      producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
    };
    const cutParams = CutReelParamsSchema.parse({
      rate,
      segments: editSegments.map((segment) => segment.id),
    });
    const cutCtx = makeContext(cutParams, { timeline: timelineAsset });
    const cutResult = await createCutReelNode().execute(cutCtx.ctx);
    expect(existsSync(cutResult.video.path)).toBe(true);

    const expectedDurationSeconds = editSegments.reduce(
      (total, segment) => total + (segment.out - segment.in),
      0,
    );
    const probe = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', cutResult.video.path],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(probe.status, `ffprobe failed: ${probe.stderr}`).toBe(0);
    const probed = JSON.parse(probe.stdout) as { format?: { duration?: string } };
    const renderedDurationSeconds = Number(probed.format?.duration ?? '0');
    expect(Math.abs(renderedDurationSeconds - expectedDurationSeconds)).toBeLessThan(0.75);

    const qaParams = ExportQaParamsSchema.parse({
      width: 320,
      height: 240,
      fps: 30,
      loudness: -14,
      loudnessTolerance: 1,
    });
    const qaCtx = makeContext(qaParams, { video: cutResult.video });
    const qaResult = await createExportQaNode().execute(qaCtx.ctx);
    const qaErrors = qaCtx.findings.filter((item) => item.severity === 'error');
    expect(qaErrors, JSON.stringify(qaErrors)).toEqual([]);
    expect(JSON.parse(readFileSync(qaResult.report.path, 'utf8'))).toMatchObject({ ok: true });
  }, 600_000);
});

/**
 * Runs the builder expecting a refusal and returns the thrown error.
 *
 * @param candidates - Chosen candidates to hand the builder.
 * @param options - Builder options; the valid defaults apply unless a
 *   test overrides one field (such as an empty `sourcePath`).
 * @returns The thrown CutwrightError, or an assertion-shaped failure.
 */
function captureBuildError(
  candidates: ClipCandidate[],
  options: { preset: string; sourceId: string; sourcePath: string } = {
    preset: 'demo/reel',
    sourceId: 'A',
    sourcePath: 'footage/long.mov',
  },
): unknown {
  try {
    buildClipReelEdits(candidates, options);
  } catch (error) {
    return error;
  }
  throw new Error('builder unexpectedly accepted the candidates');
}
