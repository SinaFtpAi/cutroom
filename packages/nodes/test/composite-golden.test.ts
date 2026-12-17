import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CompositeParamsSchema, compositeNode } from '../src/composite.js';
import type { CompositeParams } from '../src/composite.js';

/**
 * P6.01 golden composites on the synthetic head fixture: the fixture
 * from `tests/fixtures/media/make.sh` (the moving ellipse and its
 * matching matte), a three-channel PNG back band and an RGBA front
 * band. The back band must show around the head, never through it, and
 * the front band over it; two frames are pinned as small PNG goldens
 * compared at PSNR >= 45 dB (`CUTWRIGHT_UPDATE_GOLDEN=1` regenerates).
 */

const GOLDEN_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'tests',
  'golden',
  'composite',
);
const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'tests',
  'fixtures',
  'media',
);
const MIN_PSNR = 45;
const MAX_BYTES = 200 * 1024;
let directory = '';
let fixtureDirectory = '';

/** Runs ffmpeg and fails loudly. */
function ffmpeg(args: readonly string[]): void {
  const made = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(made.status, made.stderr.slice(-1000)).toBe(0);
}

/** One asset for a real file. */
function asset(path: string, type: Asset['type']): Asset {
  return {
    key: `key-${path}`,
    type,
    path,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/** Locks that resolve immediately. */
const locks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'lock', release: () => Promise.resolve() }),
};

/** One node context over the suite scratch folder. */
function context(
  params: CompositeParams,
  inputs: Record<string, Asset>,
): NodeContext<CompositeParams> {
  const silent = (): void => undefined;
  const log: Logger = { debug: silent, info: silent, warn: silent, error: silent };
  const findings: Finding[] = [];
  return {
    params,
    inputs,
    tmpDir: join(directory, 'tmp'),
    outDir: join(directory, 'out'),
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: { add: (item: Finding): void => void findings.push(item) },
    locks,
  };
}

/** Gray luma of the first frame of a video or still. */
function gray(path: string): Uint8Array {
  const made = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      '-',
    ],
    { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
  );
  expect(made.status).toBe(0);
  return new Uint8Array(made.stdout);
}

/** Peak signal-to-noise ratio between two luma planes. */
function psnr(first: Uint8Array, second: Uint8Array): number {
  expect(second.length).toBe(first.length);
  let squared = 0;
  for (let index = 0; index < first.length; index += 1) {
    const difference = (first[index] ?? 0) - (second[index] ?? 0);
    squared += difference * difference;
  }
  return squared === 0
    ? Number.POSITIVE_INFINITY
    : 10 * Math.log10((255 * 255) / (squared / first.length));
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'cutwright-composite-golden-'));
  fixtureDirectory = join(directory, 'fixtures');
  spawnSync('bash', [join(FIXTURES, 'make.sh'), fixtureDirectory], {
    stdio: 'pipe',
    timeout: 300_000,
  });
  mkdirSync(GOLDEN_DIR, { recursive: true });
}, 320_000);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('P6.01 golden composites on the synthetic head fixture', () => {
  it('puts the back band behind the head and the front band over it at 10 frames', async () => {
    // A three-channel PNG back: opaque coloured bars, no alpha plane.
    const backPath = join(directory, 'back.png');
    ffmpeg([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=720x1280',
      '-frames:v',
      '1',
      '-vf',
      "format=rgb24,geq=r='if(lt(mod(X\\,240)\\,120)\\,32\\,220)':g='if(lt(mod(X\\,240)\\,120)\\,90\\,140)':b='if(lt(mod(X\\,240)\\,120)\\,210\\,40)'",
      backPath,
    ]);
    // An RGBA front band: transparent except the top strip.
    const frontPath = join(directory, 'front.png');
    ffmpeg([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=720x1280',
      '-frames:v',
      '1',
      '-vf',
      "format=rgba,geq=r='255':g='30':b='30':a='if(lt(Y\\,120)\\,255\\,0)'",
      frontPath,
    ]);
    const basePath = join(fixtureDirectory, 'talking-head.mp4');
    const mattePath = join(fixtureDirectory, 'talking-head-matte.mp4');
    const output = await compositeNode.execute(
      context(
        CompositeParamsSchema.parse({
          rate: { num: 30, den: 1 },
          matteRanges: [{ startFrame: 0, endFrame: 60 }],
        }),
        {
          video: asset(basePath, 'video'),
          matte: asset(mattePath, 'matte'),
          back: asset(backPath, 'video'),
          front: asset(frontPath, 'video'),
        },
      ),
    );
    const update = process.env.CUTWRIGHT_UPDATE_GOLDEN === '1';
    for (const frame of [10, 40]) {
      const still = join(directory, `still-${String(frame)}.png`);
      ffmpeg([
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        output.video.path,
        '-vf',
        `select=eq(n\\,${String(frame)})`,
        '-frames:v',
        '1',
        still,
      ]);
      const golden = join(GOLDEN_DIR, `layers-frame-${String(frame)}.png`);
      if (update) {
        copyFileSync(still, golden);
      }
      expect(existsSync(golden), `missing golden ${golden}`).toBe(true);
      expect(statSync(golden).size).toBeLessThan(MAX_BYTES);
      expect(psnr(gray(still), gray(golden)), `frame ${String(frame)} PSNR`).toBeGreaterThanOrEqual(
        MIN_PSNR,
      );
    }
    // The back band shows beside the head (x 40 is room, x 360 is head):
    // read the composited first frame's bars through a still of frame 0.
    const frameZero = join(directory, 'frame-zero.png');
    ffmpeg([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      output.video.path,
      '-frames:v',
      '1',
      frameZero,
    ]);
    const luma = gray(frameZero);
    expect(luma[640 * 720 + 40] ?? 0).toBeGreaterThan(30);
    expect(readFileSync(join(GOLDEN_DIR, 'layers-frame-10.png')).length).toBeGreaterThan(0);
  }, 320_000);
});
