import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, NodeContext } from '@cutwright/core';
import { FileLocks } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { describe, expect, it } from 'vitest';

import {
  HeadTrackParamsSchema,
  MatteHeadDocumentSchema,
  createHeadTrackNode,
  headTrackDocumentFromMatteHead,
} from '../src/head-track.js';
import type { HeadTrackParams } from '../src/head-track.js';
import { MatteParamsSchema, createMatteNode } from '../src/matte.js';
import type { MatteParams } from '../src/matte.js';

/**
 * Real-world matte and head-track checks (task P4.08, `@real`): reel 15's
 * assembled take runs through the real `matte` node. The CPU-only
 * head check uses the stored alpha so it can run independently of the
 * ML setup. Both outputs must account for every take frame. Scratch
 * files stay under `~/.cache/cutwright/real/p4-08-matte/`.
 */

/** Repository root, for the worktree's Python environment. */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15's assembled take, the studio matte input for the reel. */
const takesPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/takes.mp4',
);
/** Reel 15's stored alpha for the standalone CPU head check. */
const studioAlphaPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/takes-alpha.mp4',
);
/** Cache folder for this suite's scratch files. */
const outputRoot = join(homedir(), '.cache/cutwright/real/p4-08-matte');
const locks = new FileLocks();
const jobTimeoutMs = 30 * 60_000;

/**
 * Reports whether the mattehq ML extras (kornia, timm) import in the
 * worktree's Python environment. A missing stack is a skip, not a
 * failure: a real matte cannot run without it, and this suite never
 * installs dependencies.
 *
 * @returns True when the optional ML imports succeed.
 */
function matteStackAvailable(): boolean {
  const python = join(repoRoot, 'py/.venv/bin/python');
  if (!existsSync(python)) {
    return false;
  }
  return spawnSync(python, ['-c', 'import kornia, timm'], { encoding: 'utf8' }).status === 0;
}

/**
 * Builds a node context with one wired input.
 *
 * @param tmpDir - Fresh output folder for this node.
 * @param inputs - Asset per input port.
 * @param rate - Timeline frame rate.
 * @param params - Parsed node params.
 * @param signal - Deadline for the real process and any child processes.
 * @returns The node context.
 */
function nodeContext<P>(
  tmpDir: string,
  inputs: Record<string, Asset>,
  rate: { num: number; den: number },
  params: P,
  signal: AbortSignal,
): NodeContext<P> {
  return {
    params,
    inputs,
    tmpDir,
    outDir: join(tmpDir, 'out'),
    rate,
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    signal,
    findings: { add: () => undefined },
    locks,
  };
}

/** Holds the production heavy lock for one direct node check and cleans up its scratch files. */
async function withRealRun(
  check: (directory: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const signal = AbortSignal.timeout(jobTimeoutMs);
  const heavyLock = await locks.acquireHeavy(signal);
  try {
    mkdirSync(outputRoot, { recursive: true });
    const directory = mkdtempSync(join(outputRoot, 'run-'));
    try {
      await check(directory, signal);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  } finally {
    await heavyLock.release();
  }
}

describe('matte and head track on reel 15 (@real)', () => {
  it.skipIf(!existsSync(takesPath) || !matteStackAvailable())(
    'mattes reel 15 with exactly the take frame count',
    () =>
      withRealRun(async (directory, signal) => {
        const takeProbe = await probeMedia(takesPath, { signal });
        const takeFrames = Number(takeProbe.durationFrames);
        const frameRate = takeProbe.frameRate;
        if (frameRate === null) {
          throw new Error(`The reel 15 take has no frame rate: ${takesPath}`);
        }
        expect(takeFrames).toBeGreaterThan(0);
        const takeAsset: Asset = {
          key: 'reel15-take',
          type: 'video',
          path: takesPath,
          sha256: 'a'.repeat(64),
          bytes: 1,
          producedBy: { node: 'studio', kind: 'studio', kindVersion: '1', inputs: [] },
        };
        // One planned range covering the whole take: the node mattes
        // exactly the range and refuses an alpha of any other length.
        const { matte } = await createMatteNode().execute(
          nodeContext<MatteParams>(
            directory,
            { video: takeAsset },
            frameRate,
            MatteParamsSchema.parse({
              rate: frameRate,
              sourceId: 'reel15-take',
              startFrame: 0,
              endFrame: takeFrames,
            }),
            signal,
          ),
        );
        const alphaProbe = await probeMedia(matte.path, { signal });
        expect(Number(alphaProbe.durationFrames)).toBe(takeFrames);
      }),
    jobTimeoutMs + 10_000,
  );

  it.skipIf(!existsSync(takesPath) || !existsSync(studioAlphaPath))(
    'measures one head row per alpha frame and keeps every jump within 40 px',
    () =>
      withRealRun(async (directory, signal) => {
        const takeProbe = await probeMedia(takesPath, { signal });
        const takeFrames = Number(takeProbe.durationFrames);
        const alphaProbe = await probeMedia(studioAlphaPath, { signal });
        expect(Number(alphaProbe.durationFrames)).toBe(takeFrames);
        const width = alphaProbe.width;
        const height = alphaProbe.height;
        const frameRate = alphaProbe.frameRate;
        if (width === null || height === null || frameRate === null) {
          throw new Error(`The reel 15 alpha has no usable picture: ${studioAlphaPath}`);
        }
        const alphaAsset: Asset = {
          key: 'reel15-alpha',
          type: 'video',
          path: studioAlphaPath,
          sha256: 'b'.repeat(64),
          bytes: 1,
          producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
        };
        // The matte-head engine measures the alpha wired to the video port.
        const { head } = await createHeadTrackNode().execute(
          nodeContext<HeadTrackParams>(
            directory,
            { video: alphaAsset },
            frameRate,
            HeadTrackParamsSchema.parse({ engine: 'matte-head', maxJumpPx: 40 }),
            signal,
          ),
        );
        const measured = MatteHeadDocumentSchema.parse(
          JSON.parse(readFileSync(join(directory, 'bridge-out', 'head.json'), 'utf8')) as unknown,
        );
        expect(measured.frames.length).toBe(takeFrames);
        const limited = MatteHeadDocumentSchema.parse(
          JSON.parse(readFileSync(head.path, 'utf8')) as unknown,
        );
        expect(limited.frames.length).toBe(takeFrames);
        const track = headTrackDocumentFromMatteHead({
          document: limited,
          maxJumpPx: 40,
          cutFrames: [],
        });
        expect(track.frames.length).toBeGreaterThan(0);
        const trackedFrameIndices = measured.frames.flatMap(([topY, centerX], index) =>
          topY === null || centerX === null ? [] : [index],
        );
        expect(track.frames.map(({ frame }) => frame)).toEqual(trackedFrameIndices);
        // The jump limit works in pixels; convert each share back before
        // comparing neighbouring tracked frames (a person-free gap starts
        // a new run, so only adjacent source frames are compared).
        for (let index = 1; index < track.frames.length; index += 1) {
          const previous = track.frames[index - 1];
          const current = track.frames[index];
          if (previous === undefined || current === undefined) {
            continue;
          }
          if (current.frame !== previous.frame + 1) {
            continue;
          }
          const dx = Math.abs(current.x_share - previous.x_share) * width;
          const dy = Math.abs(current.y_share - previous.y_share) * height;
          expect(Math.max(dx, dy)).toBeLessThanOrEqual(40.000_001);
        }
      }),
    jobTimeoutMs + 10_000,
  );
});
