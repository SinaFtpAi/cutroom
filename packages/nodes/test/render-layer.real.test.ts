import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, NodeContext } from '@cutwright/core';
import { materializeLayerProject } from '@cutwright/graphics';
import { createSystemHyperframesRunner, planFrontKeyframes, renderLayer } from '@cutwright/render';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createComposeLayersNode } from '../src/compose-layers.js';
import type { ComposeLayersParams } from '../src/compose-layers.js';

/**
 * Real-world layer renders for task P5.09 (`@real`, Done-when):
 * reel 15's first segment (L01B, frames 0 to 137 at 30 fps) is
 * composed into back and front layer pages through the real
 * `compose-layers` node (words and timing read from the reel's
 * stored `edit/timeline.json` and `edit/words.json`), then each
 * layer renders through the pinned HyperFrames CLI by the system
 * runner: the back layer by an ordinary render, the front layer
 * by the keyframe-and-hold path. The assertions are the
 * Done-when bounds on this bounded first-segment range: exact
 * frame count, spool peak at most 2 GB, and at most 1 GB left
 * in the scratch folder (outside the output movies) after the
 * per-layer cache cleanup. A full 2967-frame render of every
 * layer is not run here: it needs the series blocks of P5.07,
 * which are not on this base, so the full-timeline proof stays
 * an open question for the root (see the task report).
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** Reel 15 stored timeline (segment frame spans). */
const reel15TimelinePath = join(reel15Dir, 'edit/timeline.json');
/** Reel 15 stored aligned words (seconds). */
const reel15WordsPath = join(reel15Dir, 'edit/words.json');
/** Whether the reel 15 edit fixtures are on this machine. */
const reel15Present = existsSync(reel15TimelinePath) && existsSync(reel15WordsPath);
/** Reel 15 first segment id rendered by this check. */
const REEL15_SEGMENT_ID = 'L01B';
/** Done-when spool bound: 2 GiB. */
const SPOOL_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
/** Done-when scratch bound after cleanup: 1 GiB outside the movies. */
const SCRATCH_LIMIT_BYTES = 1024 * 1024 * 1024;

/** Stored reel 15 timeline shape this check reads. */
const Reel15TimelineSchema = z.looseObject({
  fps: z.number(),
  frames: z.number(),
  segments: z.array(z.looseObject({ id: z.string(), f0: z.number(), f1: z.number() })),
});

/** Stored reel 15 word shape this check reads. */
const Reel15WordSchema = z.looseObject({
  seg: z.string(),
  text: z.string(),
  start: z.number(),
  end: z.number(),
});

/** Timeline fields read from a composed layer `data.js`. */
const LayerDataSchema = z.looseObject({
  timeline: z.looseObject({ frames: z.number().int().positive() }),
});

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-render-real-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The compose fixture copies the built runtime bundle into the
// layer page, so build it once here (the same build its tests run).
beforeAll(() => {
  execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
    cwd: repoRoot,
    stdio: 'pipe',
    timeout: 120_000,
  });
}, 180_000);

/**
 * Writes one temporary block folder with a native-variables
 * composition for the compose fixture.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param blockName - Block name with segments joined by `/`.
 * @param layers - Layers the manifest allows.
 * @param compositionId - Composition id declared by the page.
 */
function writeBlock(
  blocksRoot: string,
  blockName: string,
  layers: readonly string[],
  compositionId: string,
): void {
  const directory = join(blocksRoot, ...blockName.split('/'));
  mkdirSync(directory, { recursive: true });
  const manifest = {
    version: 1,
    name: blockName,
    description: 'Temporary block written by the P5.09 real render tests.',
    layer: [...layers],
    duration: { min_s: 0.6, default: 2 },
    variables: [{ id: 'value', type: 'string', default: 'x' }],
    composition: 'index.html',
  };
  // The manifest is data for the compose node, written as JSON
  // (a YAML subset) so this fixture needs no serializer import.
  writeFileSync(join(directory, 'block.yaml'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(
    join(directory, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '<head><meta charset="utf-8"></head>',
      '<body>',
      `<div id="root" data-composition-id="${compositionId}" data-start="0" data-duration="2" data-width="1080" data-height="1920">`,
      '<span data-var-text="value">x</span>',
      '</div>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Writes one JSON asset document and stamps it as an input asset.
 *
 * @param document - JSON document to write.
 * @param portType - Asset type the node declares for the port.
 * @param nodeName - Producing node name for provenance.
 * @returns The input asset.
 */
function jsonAsset(document: unknown, portType: Asset['type'], nodeName: string): Asset {
  const dir = scratchDir();
  const path = join(dir, `${nodeName}.json`);
  writeFileSync(path, `${JSON.stringify(document)}\n`, 'utf8');
  return {
    key: `${nodeName}-key`,
    type: portType,
    path,
    sha256: 'b'.repeat(64),
    bytes: 32,
    producedBy: { node: nodeName, kind: nodeName, kindVersion: '1', inputs: [] },
  };
}

/**
 * Sums the bytes under one folder, skipping excluded paths (the
 * rendered output movies, which are the product, not growth).
 *
 * @param dir - Folder to measure.
 * @param excluded - Absolute paths to skip.
 * @returns Total file bytes outside the excluded paths.
 */
function measureBytesOutside(dir: string, excluded: ReadonlySet<string>): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (excluded.has(path)) {
      continue;
    }
    if (entry.isDirectory()) {
      total += measureBytesOutside(path, excluded);
    } else {
      total += statSync(path).size;
    }
  }
  return total;
}

/**
 * Reads the timeline frame count from a composed layer project.
 *
 * @param projectDir - Materialised layer project folder.
 * @returns Total timeline frames in the generated data file.
 */
function composedTotalFrames(projectDir: string): number {
  const dataText = readFileSync(join(projectDir, 'data.js'), 'utf8');
  const match = /=\s*(\{[\s\S]*\});?\s*$/u.exec(dataText.trim());
  expect(match, 'composed data.js carries no JSON body').not.toBeNull();
  const parsed: unknown = JSON.parse((match?.[1] ?? '{}').replaceAll('<\\/', '</'));
  return LayerDataSchema.parse(parsed).timeline.frames;
}

describe('renderLayer on reel 15 layers (@real)', () => {
  it.skipIf(!reel15Present)(
    'renders reel 15 back and front layers for segment L01B within the spool and scratch bounds',
    async () => {
      const root = scratchDir();
      const timeline = Reel15TimelineSchema.parse(
        JSON.parse(readFileSync(reel15TimelinePath, 'utf8')) as unknown,
      );
      const segment = timeline.segments.find((item) => item.id === REEL15_SEGMENT_ID);
      expect(segment, `reel 15 timeline segment ${REEL15_SEGMENT_ID}`).toBeDefined();
      if (segment === undefined) {
        throw new Error(`reel 15 timeline has no ${REEL15_SEGMENT_ID} segment`);
      }
      const rate = { num: Math.round(timeline.fps), den: 1 };
      const segmentFrames = segment.f1 - segment.f0;
      const reelWords = z
        .array(Reel15WordSchema)
        .parse(JSON.parse(readFileSync(reel15WordsPath, 'utf8')) as unknown);
      const words = reelWords
        .filter((word) => word.seg === REEL15_SEGMENT_ID)
        .map((word) => ({
          segmentId: REEL15_SEGMENT_ID,
          text: word.text,
          startFrame: Math.round(word.start * rate.num) - segment.f0,
          endFrame: Math.round(word.end * rate.num) - segment.f0,
        }))
        .filter((word) => word.startFrame >= 0 && word.endFrame > word.startFrame);
      expect(words.length).toBeGreaterThan(0);

      // Compose back and front layer pages for this segment
      // through the real compose node, the fixture shape the
      // renderer consumes (the unit fixture pattern).
      const blocksRoot = join(root, 'blocks');
      writeBlock(blocksRoot, 'series/counter', ['back', 'front'], 'series-counter');
      const fontsDir = join(root, 'fonts');
      mkdirSync(fontsDir, { recursive: true });
      copyFileSync(
        join(repoRoot, 'assets/fonts/Vazirmatn-Regular.ttf'),
        join(fontsDir, 'Vazirmatn-Regular.ttf'),
      );
      const cues = jsonAsset(
        {
          rate,
          palette: { brand: '#ff8800' },
          cues: [
            {
              block: 'series/counter',
              layer: 'back',
              startFrame: 30,
              endFrame: 90,
              vars: { value: '1400' },
              cueIndex: 0,
            },
            {
              block: 'series/counter',
              layer: 'front',
              startFrame: 45,
              endFrame: 120,
              vars: { value: '15' },
              cueIndex: 1,
            },
          ],
        },
        'cues',
        'cues',
      );
      const captions = jsonAsset(
        {
          segments: [{ id: segment.id, startFrame: 0, endFrame: segmentFrames }],
          words,
          captions: [],
        },
        'captions',
        'captions',
      );
      const silent = (): void => undefined;
      const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
        Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
      const composeCtx = {
        params: { workspaceBlocksDir: blocksRoot, fontsDir, blocks: ['series/*'] },
        inputs: { cues, captions },
        tmpDir: join(root, 'compose-tmp'),
        outDir: join(root, 'compose-out'),
        rate,
        log: { debug: silent, info: silent, warn: silent, error: silent },
        signal: new AbortController().signal,
        findings: { add: silent },
        locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
      } as unknown as NodeContext<ComposeLayersParams>;
      mkdirSync(join(root, 'compose-tmp'), { recursive: true });
      const composed = await createComposeLayersNode().execute(composeCtx);

      const runner = createSystemHyperframesRunner();
      const outputs = new Set<string>();

      // Back layer: the ordinary strict render of the segment.
      const backProjectDir = join(root, 'project', 'back');
      materializeLayerProject(composed.back.path, backProjectDir);
      const totalFrames = composedTotalFrames(backProjectDir);
      expect(totalFrames, 'composed timeline covers exactly the segment').toBe(segmentFrames);
      const backOutput = join(root, 'back.mov');
      outputs.add(backOutput);
      const back = await renderLayer({
        projectDir: backProjectDir,
        layer: 'back',
        outputPath: backOutput,
        spoolDir: join(root, 'spool-back'),
        totalFrames,
        rate,
        workers: 4,
        runner,
      });
      expect(back.framesRendered, `back spool peak ${String(back.spoolPeakBytes)} bytes`).toBe(
        segmentFrames,
      );
      expect(back.spoolPeakBytes).toBeLessThanOrEqual(SPOOL_LIMIT_BYTES);
      expect(existsSync(backOutput)).toBe(true);
      expect(existsSync(join(root, 'spool-back', 'hf-extract-cache'))).toBe(false);

      // Front layer: only the unique caption keyframes render,
      // each held to the next, encoded to the exact frame count.
      const frontProjectDir = join(root, 'project', 'front');
      materializeLayerProject(composed.front.path, frontProjectDir);
      const frontKeyframes = planFrontKeyframes({
        totalFrames,
        words: words.map((word) => ({
          startFrame: word.startFrame,
          endFrame: word.endFrame,
        })),
        cueRanges: [{ startFrame: 45, endFrame: 120 }],
      }).map((frame) => Number(frame));
      const frontOutput = join(root, 'front.mov');
      outputs.add(frontOutput);
      const front = await renderLayer({
        projectDir: frontProjectDir,
        layer: 'front',
        outputPath: frontOutput,
        spoolDir: join(root, 'spool-front'),
        totalFrames,
        rate,
        workers: 4,
        frontKeyframes,
        runner,
      });
      expect(front.framesRendered, `front spool peak ${String(front.spoolPeakBytes)} bytes`).toBe(
        segmentFrames,
      );
      expect(front.spoolPeakBytes).toBeLessThanOrEqual(SPOOL_LIMIT_BYTES);
      expect(front.keyframeCount).toBe(frontKeyframes.length);
      expect(existsSync(frontOutput)).toBe(true);
      expect(existsSync(join(root, 'spool-front', 'hf-extract-cache'))).toBe(false);

      // Scratch growth after cleanup, movies excluded, stays
      // inside the Done-when bound (the caches are gone; the
      // bounded spool leftovers of one segment are far below it).
      const leftoverBytes = measureBytesOutside(root, outputs);
      expect(leftoverBytes, `scratch leftover ${String(leftoverBytes)} bytes`).toBeLessThanOrEqual(
        SCRATCH_LIMIT_BYTES,
      );
    },
    900_000,
  );

  it('finds the reel 15 edit fixtures the manifest promises, when present', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    expect(reel15Present, 'RW-1 reel 15 timeline and words present').toBe(true);
  });
});
