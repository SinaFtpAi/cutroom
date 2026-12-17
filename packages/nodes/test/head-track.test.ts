import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  HeadTrackParams,
  HeadTrackProbe,
  MatteHeadDocument,
  MatteHeadRow,
} from '../src/head-track.js';
import {
  HEAD_TRACK_MAX_JUMP_PX,
  HEAD_TRACK_MEMORY_MB,
  HeadTrackParamsSchema,
  MatteHeadDocumentSchema,
  assertHeadFrameCount,
  createHeadTrackNode,
  headTrackDocumentFromMatteHead,
  headTrackNode,
  limitHeadJumps,
} from '../src/head-track.js';

/**
 * Tests for the `head-track` node kind (tasks P4.08 and P8.09): both
 * engines' bridge mapping, the producer row layout
 * `[top_y, center_x, shoulder_w]`, the 40 px jump limit, the
 * pixel-to-share conversion that punch and camera read, and the
 * CR-E3501 frame-parity guard.
 */

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-head-track-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Minimal measured document for conversion tests.
 *
 * @param frames - Rows to wrap.
 * @param width - Picture width in pixels.
 * @param height - Picture height in pixels.
 * @returns The measured head document.
 */
function documentWith(frames: MatteHeadRow[], width = 1440, height = 2560): MatteHeadDocument {
  return { fps: 30, width, height, frames };
}

/**
 * A probe stub reporting a fixed frame count, for tests that wire
 * placeholder bytes instead of a real clip.
 *
 * @param frames - Frame count the probe reports.
 * @returns The probe seam the node factory takes.
 */
function probeReporting(frames: number): HeadTrackProbe {
  return () => Promise.resolve({ durationFrames: frames, findings: [] } as unknown as MediaProbe);
}

/**
 * Builds one video asset backed by placeholder bytes in the temp folder.
 *
 * @returns The fake input asset.
 */
function fakeVideoAsset(): Asset {
  const inputPath = join(tempDirectory, 'base.mp4');
  writeFileSync(inputPath, 'base-video-bytes');
  return {
    key: 'base-asset-key',
    type: 'video',
    path: inputPath,
    sha256: 'a'.repeat(64),
    bytes: 16,
    producedBy: { node: 'base', kind: 'base', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds one input asset backed by a real three-frame 96x64 clip, so the
 * node's own probe reads a real frame count.
 *
 * @returns The input asset.
 */
function realClipAsset(): Asset {
  const clipPath = join(tempDirectory, 'alpha.mp4');
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=white:size=96x64:rate=30',
      '-frames:v',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      clipPath,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (made.status !== 0) {
    throw new Error(`ffmpeg could not make the clip fixture: ${made.stderr}`);
  }
  return {
    key: 'alpha-key',
    type: 'video',
    path: clipPath,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with captured findings.
 *
 * @param params - Validated head-track params.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the array its finding sink fills.
 */
function fakeContext(
  params: HeadTrackParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<HeadTrackParams>; findings: Finding[] } {
  const findings: Finding[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
  const context: NodeContext<HeadTrackParams> = {
    params,
    inputs,
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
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
  return { context, findings };
}

/**
 * Builds a successful bridge response that writes a head JSON into outDir.
 *
 * @param options - The bridge options the fake runner received.
 * @param body - File text to write as `head.json`.
 * @returns The bridge response naming the written file.
 */
function headResponse(options: RunBridgeOptions, body: string): BridgeResponse {
  const headPath = join(options.outDir, 'head.json');
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(headPath, body);
  return {
    protocol: 1,
    ok: true,
    outputs: { head: headPath },
    findings: [],
    tool_version: '0.1.0',
  };
}

/**
 * Runs a promise expected to reject and returns its CutwrightError.
 *
 * @param promise - Node execution expected to fail.
 * @returns The CutwrightError the execution threw.
 */
async function captureCutwrightError(promise: Promise<unknown>): Promise<CutwrightError> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  if (!(caught instanceof CutwrightError)) {
    throw new Error('Expected the node execution to throw a CutwrightError.');
  }
  return caught;
}

describe('HeadTrackParamsSchema', () => {
  it('defaults to MediaPipe every second frame with a five-frame window and a 40 px jump limit', () => {
    expect(HeadTrackParamsSchema.parse({})).toEqual({
      engine: 'mediapipe-face',
      sampleEvery: 2,
      smoothingWindow: 5,
      maxJumpPx: HEAD_TRACK_MAX_JUMP_PX,
      cutFrames: [],
    });
  });

  it('keeps the matte-based engine selectable', () => {
    expect(HeadTrackParamsSchema.parse({ engine: 'matte-head' }).engine).toBe('matte-head');
  });

  it('rejects an even smoothing window and unknown params', () => {
    expect(() => HeadTrackParamsSchema.parse({ smoothingWindow: 4 })).toThrow();
    expect(() => HeadTrackParamsSchema.parse({ engine: 'rvm' })).toThrow();
    expect(() => HeadTrackParamsSchema.parse({ anchor: 'head' })).toThrow();
  });
});

describe('limitHeadJumps', () => {
  it('clamps a 100 px top and centre jump between neighbouring frames to 40 px', () => {
    const rows: MatteHeadRow[] = [
      [200, 400, 600],
      [300, 500, 600],
    ];
    const limited = limitHeadJumps(rows, { maxJumpPx: 40, cutFrames: [] });
    expect(limited[1]).toEqual([240, 440, 600]);
    expect(rows[1]).toEqual([300, 500, 600]);
  });

  it('keeps a jump on a declared cut and starts fresh after a person-free row', () => {
    const rows: MatteHeadRow[] = [
      [200, 400, 600],
      [300, 500, 600],
      [null, null, null],
      [600, 900, 600],
    ];
    const cut = limitHeadJumps(rows, { maxJumpPx: 40, cutFrames: [1] });
    expect(cut[1]).toEqual([300, 500, 600]);
    const reset = limitHeadJumps(rows, { maxJumpPx: 40, cutFrames: [] });
    expect(reset[3]).toEqual([600, 900, 600]);
  });
});

describe('headTrackDocumentFromMatteHead', () => {
  it('converts pixels to frame shares and omits person-free rows', () => {
    const document = headTrackDocumentFromMatteHead({
      document: documentWith([
        [256, 720, 600],
        [null, null, null],
        [1280, 360, 600],
      ]),
      maxJumpPx: 40,
      cutFrames: [],
    });
    expect(document.version).toBe(1);
    expect(document.frames).toEqual([
      { frame: 0, x_share: 0.5, y_share: 0.1 },
      { frame: 2, x_share: 0.25, y_share: 0.5 },
    ]);
  });

  it('reads the producer layout [top_y, center_x, shoulder_w] from a real head.json', () => {
    // Verbatim first rows of the matte tool's head.json for reel 15
    // (creators/demo/reels/15-twenty-times-faster/tmp/matte/head.json):
    // row 0 says the top of the head is y 494 and its centre is x 611,
    // so the shares must divide 494 by the height and 611 by the width.
    const measured = MatteHeadDocumentSchema.parse(
      JSON.parse(
        readFileSync(fileURLToPath(new URL('./fixtures/head.json', import.meta.url)), 'utf8'),
      ) as unknown,
    );
    const track = headTrackDocumentFromMatteHead({
      document: measured,
      maxJumpPx: HEAD_TRACK_MAX_JUMP_PX,
      cutFrames: [],
    });
    expect(track.frames).toEqual([
      { frame: 0, x_share: 611 / 1080, y_share: 494 / 1920 },
      { frame: 1, x_share: 611.6 / 1080, y_share: 494 / 1920 },
      { frame: 2, x_share: 611.1 / 1080, y_share: 493 / 1920 },
    ]);
  });
});

describe('assertHeadFrameCount', () => {
  it('accepts a head track with one row per input frame', () => {
    expect(() => {
      assertHeadFrameCount({ inputPath: 'alpha.mp4', inputFrames: 3, headFrames: 3 });
    }).not.toThrow();
  });

  it('throws CR-E3501 when head.json is short', () => {
    let caught: unknown = null;
    try {
      assertHeadFrameCount({ inputPath: 'alpha.mp4', inputFrames: 3, headFrames: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E3501');
    expect((caught as CutwrightError).finding.data).toMatchObject({
      expectedFrames: 3,
      actualFrames: 2,
    });
  });
});

describe('createHeadTrackNode', () => {
  it('runs the headtrack tool on the video and hashes its head JSON', async () => {
    const input = fakeVideoAsset();
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      return Promise.resolve(
        headResponse(options, JSON.stringify(documentWith([[10, 20, 30]], 96, 64))),
      );
    };
    const node = createHeadTrackNode(runner, probeReporting(1));
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const result = await node.execute(context);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe('headtrack');
    expect(calls[0]?.operation).toBe('track');
    expect(calls[0]?.params).toEqual({ sample_every: 2, smoothing_window: 5 });
    expect(calls[0]?.inputs).toEqual({ video: input.path });
    expect(calls[0]?.memoryMb).toBe(HEAD_TRACK_MEMORY_MB);
    expect(result.video).toBe(input);
    expect(result.head.type).toBe('json');
    expect(result.head.sha256).toBe(
      createHash('sha256').update(readFileSync(result.head.path)).digest('hex'),
    );
    expect(result.head.producedBy).toEqual({
      node: 'head-track',
      kind: 'head-track',
      kindVersion: '2',
      inputs: [input.key],
    });
  });

  it('keeps the matte-based head as the matte tool head operation', async () => {
    const input = fakeVideoAsset();
    const calls: RunBridgeOptions[] = [];
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> => {
      calls.push(options);
      return Promise.resolve(headResponse(options, JSON.stringify(documentWith([], 96, 64))));
    };
    const node = createHeadTrackNode(runner, probeReporting(0));
    const params = HeadTrackParamsSchema.parse({ engine: 'matte-head' });
    const { context } = fakeContext(params, { video: input });

    await node.execute(context);

    expect(calls[0]?.tool).toBe('matte');
    expect(calls[0]?.operation).toBe('head');
    expect(calls[0]?.params).toEqual({});
    expect(calls[0]?.inputs).toEqual({ alpha: input.path });
  });

  it('writes the jump-limited rows in the tool document shape, one per input frame', async () => {
    const input = realClipAsset();
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> =>
      Promise.resolve(
        headResponse(
          options,
          JSON.stringify(
            documentWith(
              [
                [16, 48, 40],
                [116, 148, 40],
                [null, null, null],
              ],
              96,
              64,
            ),
          ),
        ),
      );
    const node = createHeadTrackNode(runner);
    const { context } = fakeContext(HeadTrackParamsSchema.parse({ engine: 'matte-head' }), {
      video: input,
    });

    const result = await node.execute(context);

    expect(JSON.parse(readFileSync(result.head.path, 'utf8'))).toEqual(
      documentWith(
        [
          [16, 48, 40],
          [56, 88, 40],
          [null, null, null],
        ],
        96,
        64,
      ),
    );
  }, 60_000);

  it('refuses a head track whose row count left the input frame count', async () => {
    const input = realClipAsset();
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> =>
      Promise.resolve(
        headResponse(
          options,
          JSON.stringify(
            documentWith(
              [
                [16, 48, 40],
                [16, 48, 40],
              ],
              96,
              64,
            ),
          ),
        ),
      );
    const node = createHeadTrackNode(runner);
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const error = await captureCutwrightError(node.execute(context));

    expect(error.finding.code).toBe('CR-E3501');
  }, 60_000);

  it('refuses a head JSON that is not in the producer layout', async () => {
    const input = fakeVideoAsset();
    const runner = (options: RunBridgeOptions): Promise<BridgeResponse> =>
      Promise.resolve(headResponse(options, '{"version":1,"frames":[]}'));
    const node = createHeadTrackNode(runner, probeReporting(0));
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const error = await captureCutwrightError(node.execute(context));

    expect(error.finding.code).toBe('CR-E2110');
    expect(error.finding.data).toMatchObject({ reason: 'invalid-head-document' });
  });

  it('fails with CR-E2110 when no video is wired', async () => {
    const node = createHeadTrackNode(() => Promise.reject(new Error('must not run')));
    const { context } = fakeContext(HeadTrackParamsSchema.parse({}), {});
    const error = await captureCutwrightError(node.execute(context));
    expect(error.finding.code).toBe('CR-E2110');
  });

  it('forwards the tool finding and throws when the tool fails', async () => {
    const input = fakeVideoAsset();
    const toolFinding: Finding = {
      code: 'CR-E2111',
      severity: 'error',
      message: 'The model file is missing.',
      hint: 'Run cutwright doctor --fix.',
    };
    const node = createHeadTrackNode(
      () =>
        Promise.resolve({
          protocol: 1,
          ok: false,
          outputs: {},
          findings: [toolFinding],
          tool_version: '0.1.0',
          stderrTail: ['boom'],
        }),
      probeReporting(1),
    );
    const { context, findings } = fakeContext(HeadTrackParamsSchema.parse({}), { video: input });

    const error = await captureCutwrightError(node.execute(context));

    expect(findings).toContainEqual(toolFinding);
    expect(error.finding.code).toBe('CR-E2111');
  });

  it('declares the video-in, video-and-head-out contract at its memory cap', () => {
    expect(headTrackNode.kind).toBe('head-track');
    expect(headTrackNode.inputs).toEqual({ video: 'video' });
    expect(headTrackNode.outputs).toEqual({ video: 'video', head: 'json' });
    expect(headTrackNode.resources.memoryMb).toBe(HEAD_TRACK_MEMORY_MB);
  });

  it('declares a heavy CPU decode without requesting a GPU lock', () => {
    const { resources } = createHeadTrackNode();
    expect(resources).toMatchObject({ heavy: true, decoders4k: 1 });
    expect(resources).not.toHaveProperty('gpu');
  });
});
