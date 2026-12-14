import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BridgeResponse } from '@cutroom/bridge';
import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  HEAD_TRACK_MAX_JUMP_PX,
  HeadTrackParamsSchema,
  MatteHeadDocumentSchema,
  assertHeadFrameCount,
  createHeadTrackNode,
  headTrackDocumentFromMatteHead,
  limitHeadJumps,
  type HeadTrackParams,
  type MatteHeadDocument,
  type MatteHeadRow,
} from '../src/head-track.js';

/**
 * Tests for the `head-track` node kind (task P4.08): the 40 px jump
 * limit, the pixel-to-share conversion that punch and camera read, and
 * the CR-E3501 frame-parity guard.
 */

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

describe('HeadTrackParamsSchema', () => {
  it('defaults to the head anchor, 40 px jump limit and no cuts', () => {
    expect(HeadTrackParamsSchema.parse({})).toEqual({
      anchor: 'head',
      maxJumpPx: HEAD_TRACK_MAX_JUMP_PX,
      cutFrames: [],
    });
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
    // (creators/sina/reels/15-twenty-times-faster/tmp/matte/head.json):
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
  it('accepts a head track with one row per alpha frame', () => {
    expect(() => {
      assertHeadFrameCount({ alphaPath: 'alpha.mp4', alphaFrames: 3, headFrames: 3 });
    }).not.toThrow();
  });

  it('throws CR-E3501 when head.json is short', () => {
    let caught: unknown = null;
    try {
      assertHeadFrameCount({ alphaPath: 'alpha.mp4', alphaFrames: 3, headFrames: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E3501');
  });
});

/** Fake locks that never block a unit test. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

describe('headTrackNode.execute', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutroom-head-track-node-'));
  const alphaPath = join(root, 'alpha.mp4');

  beforeAll(() => {
    const result = spawnSync(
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
        alphaPath,
      ],
      { encoding: 'utf8' },
    );
    if (result.status !== 0) {
      throw new Error(`ffmpeg could not make the alpha fixture: ${result.stderr}`);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('declares a heavy CPU decode without requesting a GPU lock', () => {
    const { resources } = createHeadTrackNode();
    expect(resources).toMatchObject({ heavy: true, decoders4k: 1 });
    expect(resources).not.toHaveProperty('gpu');
  });

  /**
   * Runs the node with a fake bridge that writes one measured head.json.
   *
   * @param frames - Rows the fake matte tool writes.
   * @returns The produced head track asset and the written document.
   */
  async function runWithRows(frames: MatteHeadRow[]): Promise<{
    asset: Asset;
    document: unknown;
  }> {
    const directory = mkdtempSync(join(root, 'run-'));
    mkdirSync(join(directory, 'bridge-out'), { recursive: true });
    mkdirSync(join(directory, 'out'), { recursive: true });
    const runner = (options: { outDir: string }): Promise<BridgeResponse> => {
      const headPath = join(options.outDir, 'head.json');
      writeFileSync(headPath, JSON.stringify({ fps: 30, width: 96, height: 64, frames }), 'utf8');
      return Promise.resolve({
        protocol: 1,
        ok: true,
        outputs: { head: headPath },
        findings: [],
        tool_version: '0.1.0',
      });
    };
    const input: Asset = {
      key: 'alpha-key',
      type: 'matte',
      path: alphaPath,
      sha256: 'b'.repeat(64),
      bytes: 1,
      producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
    };
    const params: HeadTrackParams = HeadTrackParamsSchema.parse({});
    const context: NodeContext<HeadTrackParams> = {
      params,
      inputs: { alpha: input },
      tmpDir: directory,
      outDir: join(directory, 'out'),
      rate: { num: 30, den: 1 },
      log: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      signal: new AbortController().signal,
      findings: { add: () => undefined },
      locks: fakeLocks,
    };
    const node = createHeadTrackNode(runner);
    const { headTrack } = await node.execute(context);
    return { asset: headTrack, document: JSON.parse(readFileSync(headTrack.path, 'utf8')) };
  }

  it('stamps a share-based head track from one row per alpha frame', async () => {
    const { asset, document } = await runWithRows([
      [16, 48, 40],
      [null, null, null],
      [16, 48, 40],
    ]);
    expect(asset.type).toBe('json');
    expect(document).toEqual({
      version: 1,
      frames: [
        { frame: 0, x_share: 0.5, y_share: 0.25 },
        { frame: 2, x_share: 0.5, y_share: 0.25 },
      ],
    });
  });

  it('refuses a head track whose row count left the alpha frame count', async () => {
    let caught: unknown = null;
    try {
      await runWithRows([
        [16, 48, 40],
        [16, 48, 40],
      ]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E3501');
  });
});
