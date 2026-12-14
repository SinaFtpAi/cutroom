import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { describe, expect, it } from 'vitest';

import { MatteHeadDocumentSchema, createHeadTrackNode } from '../src/head-track.js';
import type { HeadTrackParams } from '../src/head-track.js';
import { MatteParamsSchema, createMatteNode } from '../src/matte.js';
import type { MatteParams } from '../src/matte.js';

/**
 * Real-world matte and head-track checks (task P4.08, `@real`): reel 15's
 * assembled take runs through the real `matte` node, and its alpha runs
 * through the real `head-track` node; both frame counts must equal the
 * take's frame count. This is the task's Done-when: "reel 15 alpha and
 * head (`@real`) frame counts exact; head track smooth (no jump over 40
 * px between frames without a cut)". Outputs land under
 * `~/.cache/cutroom/real/p4-08-matte/`; the fixture stays under
 * `$CUTROOM_FIXTURES` and is never copied into the repo.
 */

/** Repository root, for the worktree's Python environment. */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15's assembled take, the studio matte input for the reel. */
const takesPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/takes.mp4',
);
/** Reel 15's stored matte alpha, the fallback when this machine cannot matte. */
const studioAlphaPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/takes-alpha.mp4',
);
/** Alpha this suite's matte test writes, preferred by the head test. */
const generatedAlphaPath = join(homedir(), '.cache/cutroom/real/p4-08-matte/matte/alpha.mp4');
/** Cache folder for this suite's outputs and report. */
const outputRoot = join(homedir(), '.cache/cutroom/real/p4-08-matte');
/** Fake locks: the test owns the machine, so no lock waits apply. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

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
 * @returns The node context.
 */
function nodeContext<P>(
  tmpDir: string,
  inputs: Record<string, Asset>,
  rate: { num: number; den: number },
  params: P,
): NodeContext<P> {
  mkdirSync(tmpDir, { recursive: true });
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
    signal: new AbortController().signal,
    findings: { add: () => undefined },
    locks: fakeLocks,
  };
}

describe('matte and head track on reel 15 (@real)', () => {
  it.skipIf(!existsSync(takesPath) || !matteStackAvailable())(
    'mattes reel 15 with exactly the take frame count',
    async () => {
      rmSync(outputRoot, { recursive: true, force: true });
      mkdirSync(outputRoot, { recursive: true });
      const takeProbe = await probeMedia(takesPath);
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
      const { alpha } = await createMatteNode().execute(
        nodeContext<MatteParams>(
          join(outputRoot, 'matte'),
          { video: takeAsset },
          frameRate,
          MatteParamsSchema.parse({}),
        ),
      );
      const alphaProbe = await probeMedia(alpha.path);
      expect(Number(alphaProbe.durationFrames)).toBe(takeFrames);
    },
    30 * 60_000,
  );

  it.skipIf(
    !existsSync(takesPath) || !(existsSync(studioAlphaPath) || existsSync(generatedAlphaPath)),
  )(
    'measures one head row per alpha frame and keeps every jump within 40 px',
    async () => {
      const takeProbe = await probeMedia(takesPath);
      const takeFrames = Number(takeProbe.durationFrames);
      const alphaPath = existsSync(generatedAlphaPath) ? generatedAlphaPath : studioAlphaPath;
      const alphaProbe = await probeMedia(alphaPath);
      expect(Number(alphaProbe.durationFrames)).toBe(takeFrames);
      const width = alphaProbe.width;
      const height = alphaProbe.height;
      const frameRate = alphaProbe.frameRate;
      if (width === null || height === null || frameRate === null) {
        throw new Error(`The reel 15 alpha has no usable picture: ${alphaPath}`);
      }
      const alphaAsset: Asset = {
        key: 'reel15-alpha',
        type: 'matte',
        path: alphaPath,
        sha256: 'b'.repeat(64),
        bytes: 1,
        producedBy: { node: 'matte', kind: 'matte', kindVersion: '1', inputs: [] },
      };
      const headDirectory = join(outputRoot, 'head');
      const { headTrack } = await createHeadTrackNode().execute(
        nodeContext<HeadTrackParams>(headDirectory, { alpha: alphaAsset }, frameRate, {
          anchor: 'head',
          maxJumpPx: 40,
          cutFrames: [],
        }),
      );
      const measured = MatteHeadDocumentSchema.parse(
        JSON.parse(readFileSync(join(headDirectory, 'bridge-out', 'head.json'), 'utf8')) as unknown,
      );
      expect(measured.frames.length).toBe(takeFrames);
      const track = JSON.parse(readFileSync(headTrack.path, 'utf8')) as {
        version: number;
        frames: { frame: number; x_share: number; y_share: number }[];
      };
      expect(track.version).toBe(1);
      expect(track.frames.length).toBeGreaterThan(0);
      expect(track.frames.length).toBeLessThanOrEqual(takeFrames);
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
    },
    30 * 60_000,
  );
});
