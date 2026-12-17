import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, Locks, Logger, NodeContext } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { HeadTrackParams } from '../src/head-track.js';
import { HeadTrackParamsSchema, createHeadTrackNode } from '../src/head-track.js';
import { hashFileSha256 } from '../src/index.js';

/**
 * Real-world head-track acceptance (task P8.09, `@real`): the MediaPipe
 * face track and the matte-based head track both run on reel 15's cut
 * takes, and the face centre must stay within 12 px (at 1080 wide) of
 * the matte centre on every frame where both tracks exist. The matte
 * reference is measured by the `matte-head` engine on the same takes
 * alpha the Studio chain produced, so both engines see the same picture.
 *
 * The fixture is guarded by `fixtures.manifest.yaml`: RW-1 enabled but
 * absent fails the test with the missing paths; RW-1 disabled skips.
 * Outputs land under `~/.cache/cutwright/real/headtrack/` and are removed
 * after each run (plan/testing.md section 5).
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the Studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/** Cache folder for the real head-track outputs. */
const realCacheDir = join(homedir(), '.cache/cutwright/real/headtrack');

/** The 12 px tolerance at 1080 wide the plan promises (P8.md). */
const MAX_CENTRE_ERROR_PX = 12;

/** Width the centre error is compared at. */
const COMPARISON_WIDTH = 1080;

/** One RW fixture entry read from the manifest, for the enabled guard. */
interface ManifestFixture {
  /** The fixture's folder below the fixtures root. */
  path: string;
  /** Whether the manifest marks the fixture's files as present. */
  enabled: boolean;
}

/**
 * Reads one fixture entry from `fixtures.manifest.yaml`.
 *
 * The manifest is a flat two-level YAML document; a full YAML parser is
 * not a dependency of this package, so the two fields the guard needs
 * (`path` and `present`) are read from their indented lines.
 *
 * @param fixtureId - Fixture id such as `RW-1`.
 * @returns The fixture entry, or undefined when the manifest omits it.
 */
function readManifestFixture(fixtureId: string): ManifestFixture | undefined {
  const lines = readFileSync(join(repoRoot, 'fixtures.manifest.yaml'), 'utf8').split('\n');
  let inFixture = false;
  let path: string | undefined;
  let enabled: boolean | undefined;
  for (const line of lines) {
    if (/^  \S+:$/.test(line)) {
      inFixture = line.trim() === `${fixtureId}:`;
      continue;
    }
    if (!inFixture) {
      continue;
    }
    const pathMatch = /^ {4}path: "(.+)"$/.exec(line);
    if (pathMatch?.[1] !== undefined) {
      path = pathMatch[1];
    }
    const presentMatch = /^ {4}present: (true|false)$/.exec(line);
    if (presentMatch?.[1] !== undefined) {
      enabled = presentMatch[1] === 'true';
    }
  }
  return path === undefined || enabled === undefined ? undefined : { path, enabled };
}

/** RW-1 is reel 15, the fixture this acceptance test needs. */
const fixture = readManifestFixture('RW-1');

/** Reel 15 folder under the fixtures root, when the manifest names it. */
const reelDir = join(fixturesRoot, fixture?.path ?? 'creators/sina/reels/15-twenty-times-faster');

/** The cut takes video both engines analyse. */
const takesPath = join(reelDir, 'tmp/matte/takes.mp4');

/** The Studio matte of the same cut takes, the matte-head engine's input. */
const alphaPath = join(reelDir, 'tmp/matte/takes-alpha.mp4');

/** Whether the RW-1 fixture is enabled in the manifest. */
const fixtureEnabled = fixture?.enabled === true;

/** Files whose absence fails an enabled fixture instead of skipping. */
const missingFixtureFiles = [takesPath, alphaPath].filter((path) => !existsSync(path));

/**
 * Probes whether the MediaPipe face landmarker can load on this host.
 *
 * The probe constructs and closes the real landmarker, so a missing
 * system GL library or an unverified model skips with a reason instead
 * of failing every unrelated `@real` run on a host without MediaPipe.
 *
 * @returns True when the landmarker constructs.
 */
function mediapipeAvailable(): boolean {
  const result = spawnSync(
    'uv',
    [
      'run',
      '--frozen',
      '--project',
      'py/tools/headtrack',
      'python',
      '-c',
      'from headtrack.detect import MediaPipeFaceDetector; MediaPipeFaceDetector().close()',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 600_000,
      env: {
        ...process.env,
        UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), '.cache/cutwright/uv-cache'),
      },
    },
  );
  return result.status === 0;
}

/** Whether the face engine can run here; the matte engine always can. */
const engineAvailable = fixtureEnabled && mediapipeAvailable();

/**
 * Whether to skip the acceptance case: only a disabled fixture or an
 * unavailable face engine skips. An enabled fixture with missing files
 * runs and fails, so `@real` can never pass without its footage.
 */
const skipAcceptance = !fixtureEnabled || (!engineAvailable && missingFixtureFiles.length === 0);

/**
 * The head JSON shape both engines write, parsed at this boundary.
 */
interface HeadDocument {
  /** Document frame rate. */
  fps: number;
  /** Width the rows are expressed in. */
  width: number;
  /** Height the rows are expressed in. */
  height: number;
  /** One `[top_y, center_x, shoulder_w]` row per frame, null when empty. */
  frames: [number | null, number | null, number | null][];
}

/**
 * Parses one head JSON file, failing with the path when the shape is wrong.
 *
 * @param path - Head JSON file to read.
 * @returns The parsed document.
 */
function readHeadDocument(path: string): HeadDocument {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`head document ${path} must be a JSON object`);
  }
  const document = parsed as Record<string, unknown>;
  const frames = document.frames;
  if (
    typeof document.fps !== 'number' ||
    typeof document.width !== 'number' ||
    typeof document.height !== 'number' ||
    !Array.isArray(frames)
  ) {
    throw new Error(`head document ${path} is missing fps, width, height or frames`);
  }
  return {
    fps: document.fps,
    width: document.width,
    height: document.height,
    frames: frames as HeadDocument['frames'],
  };
}

/**
 * Runs one engine of the head-track node on one real video.
 *
 * @param engine - Engine to run.
 * @param videoPath - Video that engine analyses.
 * @returns The head document the node wrote.
 */
async function runEngine(
  engine: HeadTrackParams['engine'],
  videoPath: string,
): Promise<HeadDocument> {
  mkdirSync(realCacheDir, { recursive: true });
  const runDir = mkdtempSync(join(realCacheDir, `${engine}-`));
  const { sha256, bytes } = await hashFileSha256(videoPath);
  const input: Asset = {
    key: sha256,
    type: 'video',
    path: videoPath,
    sha256,
    bytes,
    producedBy: { node: 'cut-reel', kind: 'cut-reel', kindVersion: '1', inputs: [] },
  };
  const silent = (): void => undefined;
  const log: Logger = { debug: silent, info: silent, warn: silent, error: silent };
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const locks: Locks = { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock };
  const findings: Finding[] = [];
  const context: NodeContext<HeadTrackParams> = {
    params: HeadTrackParamsSchema.parse({ engine }),
    inputs: { video: input },
    tmpDir: join(runDir, 'tmp'),
    outDir: join(runDir, 'out'),
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks,
  };
  try {
    const assets = await createHeadTrackNode().execute(context);
    expect(findings).toEqual([]);
    return readHeadDocument(assets.head.path);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

describe('head-track on reel 15 (@real)', () => {
  it.skipIf(skipAcceptance)(
    'keeps the face centre within 12 px of the matte track on every shared frame',
    async () => {
      expect(
        missingFixtureFiles,
        `RW-1 is enabled in fixtures.manifest.yaml but these files are missing under ` +
          `CUTWRIGHT_FIXTURES=${fixturesRoot}: ${missingFixtureFiles.join(', ')}`,
      ).toEqual([]);
      const face = await runEngine('mediapipe-face', takesPath);
      const matte = await runEngine('matte-head', alphaPath);
      expect(face.width).toBe(matte.width);
      expect(face.frames.length).toBe(matte.frames.length);

      const errors: number[] = [];
      for (let index = 0; index < face.frames.length; index += 1) {
        const faceCentre = face.frames[index]?.[1];
        const matteCentre = matte.frames[index]?.[1];
        if (typeof faceCentre !== 'number' || typeof matteCentre !== 'number') {
          continue;
        }
        const scaledFace = (faceCentre * COMPARISON_WIDTH) / face.width;
        const scaledMatte = (matteCentre * COMPARISON_WIDTH) / matte.width;
        errors.push(Math.abs(scaledFace - scaledMatte));
      }
      expect(errors.length).toBeGreaterThan(0);
      const maxError = Math.max(...errors);
      const meanError = errors.reduce((sum, error) => sum + error, 0) / errors.length;
      // Record the measured numbers on stdout: the acceptance report
      // needs the max, mean and shared-frame count of reel 15.
      process.stdout.write(
        `reel 15 head centre at ${String(COMPARISON_WIDTH)} wide: shared=${String(errors.length)} ` +
          `max=${maxError.toFixed(2)}px mean=${meanError.toFixed(2)}px\n`,
      );
      expect(maxError).toBeLessThanOrEqual(MAX_CENTRE_ERROR_PX);
    },
    1_800_000,
  );
});
