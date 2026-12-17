import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { type LoadedBlock, discoverBlocks, lintBlock } from '../src/registry.js';

import { REPO_ROOT, compositionTextOf, manifestDefaultVars } from './starter-harness.js';
import { withHeavyProcessGuards, withTempDir } from './support.js';
import type { GuardedRun } from './support.js';

/**
 * Pins the reusable OSM-style map block (task P5.15, feature F-43b):
 * a HyperFrames-native block driven only by declared variables renders
 * offline land/road vectors, a route, pins, hexagons, animated cars and
 * a continuous eased camera move; its labels stay Persian-safe, at
 * least 36 px, right-to-left and inside the safe zone; synthetic route
 * stills match their goldens and the per-frame camera has no velocity
 * spikes.
 */

/** Repository root, three folders above `packages/graphics/test/`. */
const REPO_ROOT_RESOLVED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Golden folder for the synthetic route fixture stills. */
const GOLDEN_DIR = join(REPO_ROOT_RESOLVED, 'tests', 'golden', 'map-route');

/** Browser-path golden floor from `plan/testing.md` section 3. */
const MIN_GOLDEN_PSNR_DB = 45;

/** Largest committed golden still, in bytes (`plan/testing.md` section 3). */
const MAX_GOLDEN_BYTES = 200 * 1024;

/** Synthetic route fixture variables used by the motion and golden tests. */
const SYNTHETIC_ROUTE_VARS = {
  title: 'مسیر آزمایشی',
  eta: '۹ دقیقه',
  land: '0,0 1080,0 1080,1080 0,1080;100,180 380,140 420,420 140,460',
  roads: '0,300 1080,340;0,700 1080,640;240,0 300,1080;760,0 720,1080',
  route: '280,760 380,680 480,610 580,530 650,450 700,380',
  pins: 'مبدأ;280;760|مقصد;700;380|ایستگاه Q4;480;610',
  hexagons: '360;460;100|600;560;120',
  theme: 'day',
  cameraFromX: 520,
  cameraFromY: 620,
  cameraFromZoom: 0.95,
  cameraToX: 590,
  cameraToY: 500,
  cameraToZoom: 1.02,
  carFrom: 5,
  carTo: 95,
  carOffset: 16,
  carCount: 2,
};

/** One fake DOM element the vm harness lets the map script read and write. */
interface FakeMapElement {
  /** Inline style values the script writes. */
  style: {
    opacity: string;
    transform: string;
    [key: string]: string;
  };
  /** Text content in the element. */
  textContent: string;
  /** Attribute values written with `setAttribute`. */
  attributes: Map<string, string>;
  /** Sets an attribute, matching DOM `setAttribute`. */
  setAttribute: (name: string, value: string) => void;
  /** Reads an attribute, or null when absent. */
  getAttribute: (name: string) => string | null;
}

/** The timeline and fake DOM a map composition script runs against. */
interface LoadedMapTimeline {
  /** Registered timeline under the composition id. */
  timeline: { duration: () => number; seek: (timeSeconds: number) => void };
  /** Fake elements keyed by id. */
  elementsById: Map<string, FakeMapElement>;
  /** Fake bound elements keyed by `data-var-text` id. */
  elementsByDataVarText: Map<string, FakeMapElement>;
}

/**
 * Inventories markup elements (script excluded) into fake DOM nodes
 * seeded with authored id, attributes, text and bound text overrides.
 *
 * @param compositionText - Composition source text.
 * @param vars - Native HyperFrames variables layered over defaults.
 * @returns Elements by id and bound elements list.
 */
function parseMarkup(
  compositionText: string,
  vars: Readonly<Record<string, unknown>>,
): { byId: Map<string, FakeMapElement>; bound: FakeMapElement[] } {
  const markupText = compositionText.split(/<script\b/)[0] ?? compositionText;
  const byId = new Map<string, FakeMapElement>();
  const bound: FakeMapElement[] = [];
  const tagPattern = /<([a-zA-Z][\w-]*)([^>]*)>/g;
  for (const tagMatch of markupText.matchAll(tagPattern)) {
    const attributes = new Map<string, string>();
    for (const attributeMatch of (tagMatch[2] ?? '').matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attributes.set(attributeMatch[1] ?? '', attributeMatch[2] ?? '');
    }
    const dataVarText = attributes.get('data-var-text') ?? '';
    const override = dataVarText === '' ? undefined : vars[dataVarText];
    const afterTag = markupText.slice(tagMatch.index + tagMatch[0].length);
    const authoredText = /^[^<]*/.exec(afterTag)?.[0]?.trim() ?? '';
    const element: FakeMapElement = {
      style: { opacity: '', transform: '' },
      textContent: typeof override === 'string' ? override : authoredText,
      attributes,
      setAttribute: (name: string, value: string): void => {
        element.attributes.set(name, value);
      },
      getAttribute: (name: string): string | null => element.attributes.get(name) ?? null,
    };
    const id = attributes.get('id');
    if (id !== undefined && !byId.has(id)) {
      byId.set(id, element);
    }
    if (dataVarText !== '') {
      bound.push(element);
    }
  }
  return { byId, bound };
}

/**
 * Loads the map composition and its local script files in a strict vm
 * sandbox with the native HyperFrames variables exposed through
 * `getVariables()`.
 *
 * @param block - Discovered map block.
 * @param vars - Native variables.
 * @param missingIds - Ids whose lookup must return null.
 * @returns The registered timeline and fake DOM maps.
 */
function loadMapTimeline(
  block: LoadedBlock,
  vars: Readonly<Record<string, unknown>>,
  missingIds: ReadonlySet<string> = new Set<string>(),
): LoadedMapTimeline {
  const compositionText = compositionTextOf(block);
  const { byId, bound } = parseMarkup(compositionText, vars);
  const documentStub = {
    getElementById: (id: string): FakeMapElement | null => {
      if (missingIds.has(id)) {
        return null;
      }
      return byId.get(id) ?? null;
    },
    querySelectorAll: (selector: string): FakeMapElement[] =>
      selector === '[data-var-text]' ? bound : [],
  };
  const scripts = [...compositionText.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(
    (match) => {
      const src = /src="([^"]+)"/.exec(match[1] ?? '')?.[1];
      return src === undefined
        ? (match[2] ?? '')
        : readFileSync(join(block.directory, src), 'utf8');
    },
  );
  expect(scripts.length, 'map composition loads its scripts').toBeGreaterThan(0);
  const sandbox: Record<string, unknown> = { document: documentStub };
  sandbox.window = sandbox;
  sandbox.__hyperframes = { getVariables: (): Record<string, unknown> => ({ ...vars }) };
  for (const script of scripts) {
    runInNewContext(script, sandbox, { filename: 'map-route/index.html' });
  }
  const timelines = sandbox.__timelines as
    Record<string, LoadedMapTimeline['timeline']> | undefined;
  const compositionId = /data-composition-id="([^"]+)"/.exec(compositionText)?.[1] ?? '';
  const timeline = timelines?.[compositionId];
  expect(timeline, 'map composition registers its timeline').toBeDefined();
  if (timeline === undefined) {
    throw new Error('expected the map timeline to register');
  }
  const elementsByDataVarText = new Map<string, FakeMapElement>();
  for (const element of bound) {
    const variableId = element.attributes.get('data-var-text') ?? '';
    if (!elementsByDataVarText.has(variableId)) {
      elementsByDataVarText.set(variableId, element);
    }
  }
  return { timeline, elementsById: byId, elementsByDataVarText };
}

/**
 * Finds the map block in the built-in blocks tree and asserts its
 * manifest loaded without findings.
 *
 * @returns The discovered `starter/map-route` block.
 */
function mapBlock(): LoadedBlock {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  expect(discovered.findings).toEqual([]);
  const block = discovered.blocks.find((candidate) => candidate.name === 'starter/map-route');
  if (block === undefined) {
    throw new Error('expected starter/map-route to be discovered');
  }
  expect(block.findings, 'manifest findings').toEqual([]);
  expect(block.manifest).toBeDefined();
  return block;
}

/** Parsed camera transform values from one world transform string. */
interface CameraPose {
  /** Horizontal translation in pixels. */
  translateX: number;
  /** Vertical translation in pixels. */
  translateY: number;
  /** Camera scale. */
  scale: number;
}

/**
 * Parses the world transform the map script writes into its three
 * numeric values, so motion can be measured per frame.
 *
 * @param transform - Inline CSS transform string.
 * @returns The camera pose.
 */
function parseCameraPose(transform: string): CameraPose {
  const match = /^translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+)\)$/.exec(transform);
  if (match === null) {
    throw new Error(`unexpected camera transform '${transform}'`);
  }
  return {
    translateX: Number(match[1]),
    translateY: Number(match[2]),
    scale: Number(match[3]),
  };
}

/**
 * Parses one pin's transform into its world x and y coordinates.
 *
 * @param transform - Inline CSS transform string.
 * @returns World coordinates.
 */
function parsePointTransform(transform: string): { x: number; y: number } {
  const match = /^translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(transform);
  if (match === null) {
    throw new Error(`unexpected point transform '${transform}'`);
  }
  return { x: Number(match[1]), y: Number(match[2]) };
}

/**
 * Computes PSNR in decibels between two same-size luma planes.
 *
 * @param first - First luma plane.
 * @param second - Second luma plane.
 * @returns PSNR in decibels, or Infinity when identical.
 */
function lumaPsnrDb(first: Uint8Array, second: Uint8Array): number {
  expect(second.length).toBe(first.length);
  let squaredError = 0;
  for (let index = 0; index < first.length; index += 1) {
    const difference = (first[index] ?? 0) - (second[index] ?? 0);
    squaredError += difference * difference;
  }
  if (squaredError === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return 10 * Math.log10((255 * 255) / (squaredError / first.length));
}

/**
 * Decodes one PNG still to a raw 8-bit luma plane through ffmpeg.
 *
 * @param runGuarded - Guarded child runner.
 * @param pngPath - PNG still path.
 * @param rawPath - Raw output path.
 * @returns The luma plane bytes.
 */
async function grayPlaneOf(
  runGuarded: GuardedRun,
  pngPath: string,
  rawPath: string,
): Promise<Uint8Array> {
  await runGuarded(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-y',
      '-i',
      pngPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      rawPath,
    ],
    { timeoutMs: 60_000, memoryMb: 1024 },
  );
  return new Uint8Array(readFileSync(rawPath));
}

describe('map-route block (P5.15)', () => {
  it('discovers starter/map-route with native variables and a clean manifest lint', async () => {
    const block = mapBlock();
    expect(block.manifest?.name).toBe('starter/map-route');
    expect(block.manifest?.layer).toContain('front');
    expect(block.manifest?.safe_zone).toBe(true);
    expect(block.manifest?.duration.default).toBe(8);
    const findings = await lintBlock(block);
    expect(findings).toEqual([]);
    const compositionText = compositionTextOf(block);
    const engineText = readFileSync(join(block.directory, 'map-route.js'), 'utf8');
    expect(compositionText).not.toContain('__CUTWRIGHT__.vars');
    expect(compositionText).not.toContain('data-variable-values');
    expect(compositionText).toContain('data-composition-variables');
    expect(compositionText).toContain('window.__hyperframes?.getVariables?.()');
    expect(compositionText).toContain('<script src="map-route.js"></script>');
    const scriptText =
      compositionText
        .split(/<script\b/)
        .slice(1)
        .join('\n') + engineText;
    expect(scriptText).not.toMatch(/\b(?:fetch|setTimeout|setInterval|Date\.now)\b/);
    expect(scriptText).not.toContain('Math.random');
  });

  it('keeps labels at least 36 px, Persian RTL and inside the safe zone', () => {
    const block = mapBlock();
    const compositionText = compositionTextOf(block);
    const cssText = readFileSync(join(block.directory, 'style.css'), 'utf8');
    const fontSizes = [...cssText.matchAll(/font-size:\s*(\d+)px/g)].map((match) =>
      Number(match[1]),
    );
    expect(fontSizes.length).toBeGreaterThan(0);
    for (const fontSize of fontSizes) {
      expect(fontSize).toBeGreaterThanOrEqual(36);
    }
    expect(compositionText).toContain('dir="rtl"');
    expect(compositionText).toContain('lang="fa"');
    expect(cssText).toContain('unicode-bidi: isolate');
    const cardRule = /\.map-card\s*\{([^}]*)\}/.exec(cssText)?.[1] ?? '';
    const left = Number(/left:\s*(\d+)px/.exec(cardRule)?.[1]);
    const right = Number(/right:\s*(\d+)px/.exec(cardRule)?.[1]);
    const top = Number(/top:\s*(\d+)px/.exec(cardRule)?.[1]);
    const height = Number(/height:\s*(\d+)px/.exec(cardRule)?.[1]);
    expect(left).toBeGreaterThanOrEqual(72);
    expect(right).toBeGreaterThanOrEqual(72);
    expect(top).toBeGreaterThanOrEqual(150);
    expect(top + height).toBeLessThanOrEqual(1920 - 300);
    expect(cssText).toContain('overflow: hidden');
  });

  it('renders synthetic OSM vectors, pins, hexagons, cars and theme from variables', () => {
    const block = mapBlock();
    const vars = { ...manifestDefaultVars(block), ...SYNTHETIC_ROUTE_VARS };
    const harness = loadMapTimeline(block, vars);
    harness.timeline.seek(0);
    expect(harness.elementsById.get('map-route-world')?.style.opacity).toBe('');
    const root = harness.elementsById.get('map-route-root');
    expect(root?.getAttribute('data-theme')).toBe('day');

    const landPath = harness.elementsById.get('map-route-land')?.getAttribute('d') ?? '';
    expect(landPath).toContain('M 100 180');
    expect(landPath).toContain('Z');
    const roadsPath = harness.elementsById.get('map-route-roads')?.getAttribute('d') ?? '';
    expect(roadsPath).toContain('M 0 300');
    expect(roadsPath).toContain('M 760 0');
    const routePath = harness.elementsById.get('map-route-route')?.getAttribute('d') ?? '';
    expect(routePath).toBe('M 280 760 L 380 680 L 480 610 L 580 530 L 650 450 L 700 380');

    const pinLabels = [0, 1, 2].map(
      (index) =>
        harness.elementsById.get(`map-route-pin-${String(index)}-label`)?.textContent ?? '',
    );
    expect(pinLabels[0]).toBe('مبدأ');
    expect(pinLabels[1]).toBe('مقصد');
    expect(pinLabels[2]).toContain('\u2068Q4\u2069');
    expect(harness.elementsById.get('map-route-pin-3')?.style.opacity).toBe('0');
    expect(
      parsePointTransform(harness.elementsById.get('map-route-pin-0')?.style.transform ?? ''),
    ).toEqual({ x: 280, y: 760 });

    const hexPoints = harness.elementsById.get('map-route-hex-0')?.getAttribute('points') ?? '';
    expect(hexPoints.trim().split(/\s+/)).toHaveLength(6);
    expect(harness.elementsById.get('map-route-hex-2')?.style.opacity).toBe('0');

    // Pin both cars at 0/4/8s: with synthetic carFrom 5, carTo 95 and
    // carOffset 16, each car travels 74 points in its own range
    // (car 0: 5->79, car 1: 21->95), so the 16-point gap holds for the
    // whole move instead of clamping both cars onto 95% at the end.
    const carTransformsAt = (timeSeconds: number): [string, string] => {
      harness.timeline.seek(timeSeconds);
      const transforms: [string, string] = [
        harness.elementsById.get('map-route-car-0')?.style.transform ?? '',
        harness.elementsById.get('map-route-car-1')?.style.transform ?? '',
      ];
      expect(transforms[0]).not.toBe(transforms[1]);
      const [first, second] = transforms.map((transform) => parsePointTransform(transform));
      expect(
        Math.hypot((second?.x ?? 0) - (first?.x ?? 0), (second?.y ?? 0) - (first?.y ?? 0)),
      ).toBeGreaterThan(80);
      return transforms;
    };
    expect(carTransformsAt(0)).toEqual([
      'translate(287.27px, 733.18px) rotate(-38.66deg)',
      'translate(358.55px, 676.16px) rotate(-38.66deg)',
    ]);
    expect(harness.elementsById.get('map-route-car-2')?.style.opacity).toBe('0');
    expect(carTransformsAt(4)).toEqual([
      'translate(463.59px, 601.98px) rotate(-34.99deg)',
      'translate(534.94px, 545.05px) rotate(-38.66deg)',
    ]);
    expect(carTransformsAt(8)).toEqual([
      'translate(612.75px, 466.43px) rotate(-48.81deg)',
      'translate(668.42px, 394.21px) rotate(-54.46deg)',
    ]);
  });

  it('shrinks each car travel range by the full offset span for three cars and reversed travel', () => {
    const block = mapBlock();
    // Three cars on the synthetic band (5->95, offset 16): the shared
    // travel span shrinks by (3-1)*16, giving ranges 5->63, 21->79 and
    // 37->95, so no car clamps onto another at either end.
    const threeCarHarness = loadMapTimeline(block, {
      ...manifestDefaultVars(block),
      ...SYNTHETIC_ROUTE_VARS,
      carCount: 3,
    });
    threeCarHarness.timeline.seek(0);
    expect(threeCarHarness.elementsById.get('map-route-car-2')?.style.opacity).toBe('1');
    expect(threeCarHarness.elementsById.get('map-route-car-2')?.style.transform).toBe(
      'translate(433.02px, 623.39px) rotate(-34.99deg)',
    );
    threeCarHarness.timeline.seek(8);
    expect(
      [0, 1, 2].map(
        (index) =>
          threeCarHarness.elementsById.get(`map-route-car-${String(index)}`)?.style.transform ?? '',
      ),
    ).toEqual([
      'translate(550.35px, 532.72px) rotate(-38.66deg)',
      'translate(612.75px, 466.43px) rotate(-48.81deg)',
      'translate(668.42px, 394.21px) rotate(-54.46deg)',
    ]);

    // Reversed travel (95->5) keeps the same in-band ranges traversed
    // backwards: car 0 runs 79->5 and car 1 runs 95->21.
    const reversedHarness = loadMapTimeline(block, {
      ...manifestDefaultVars(block),
      ...SYNTHETIC_ROUTE_VARS,
      carFrom: 95,
      carTo: 5,
    });
    reversedHarness.timeline.seek(0);
    expect(reversedHarness.elementsById.get('map-route-car-0')?.style.transform).toBe(
      'translate(612.75px, 466.43px) rotate(-48.81deg)',
    );
    expect(reversedHarness.elementsById.get('map-route-car-1')?.style.transform).toBe(
      'translate(668.42px, 394.21px) rotate(-54.46deg)',
    );
    reversedHarness.timeline.seek(8);
    expect(reversedHarness.elementsById.get('map-route-car-0')?.style.transform).toBe(
      'translate(287.27px, 733.18px) rotate(-38.66deg)',
    );
    expect(reversedHarness.elementsById.get('map-route-car-1')?.style.transform).toBe(
      'translate(358.55px, 676.16px) rotate(-38.66deg)',
    );

    // An offset span wider than the band caps at the band width, leaving
    // stationary cars spread across the band instead of reversing travel.
    const oversizedHarness = loadMapTimeline(block, {
      ...manifestDefaultVars(block),
      ...SYNTHETIC_ROUTE_VARS,
      carOffset: 100,
    });
    for (const timeSeconds of [0, 8]) {
      oversizedHarness.timeline.seek(timeSeconds);
      expect(oversizedHarness.elementsById.get('map-route-car-0')?.style.transform).toBe(
        'translate(287.27px, 733.18px) rotate(-38.66deg)',
      );
      expect(oversizedHarness.elementsById.get('map-route-car-1')?.style.transform).toBe(
        'translate(668.42px, 394.21px) rotate(-54.46deg)',
      );
    }
  });

  it('eases the camera continuously with zero frame-to-frame velocity spikes', () => {
    const block = mapBlock();
    const vars = { ...manifestDefaultVars(block), ...SYNTHETIC_ROUTE_VARS };
    const harness = loadMapTimeline(block, vars);
    const duration = harness.timeline.duration();
    expect(duration).toBe(8);
    const fps = 30;
    const frameCount = Math.round(duration * fps);
    const poses: CameraPose[] = [];
    for (let frameIndex = 0; frameIndex <= frameCount; frameIndex += 1) {
      harness.timeline.seek(frameIndex / fps);
      poses.push(
        parseCameraPose(harness.elementsById.get('map-route-world')?.style.transform ?? ''),
      );
    }
    const first = poses[0];
    const last = poses.at(-1);
    expect(first).toBeDefined();
    expect(last).toBeDefined();
    if (first === undefined || last === undefined) {
      return;
    }
    expect(first.translateX).not.toBe(last.translateX);
    expect(first.translateY).not.toBe(last.translateY);
    expect(first.scale).not.toBe(last.scale);

    const components: readonly (readonly [string, (pose: CameraPose) => number])[] = [
      ['translateX', (pose) => pose.translateX],
      ['translateY', (pose) => pose.translateY],
      ['scale', (pose) => pose.scale],
    ];
    for (const [name, read] of components) {
      const values = poses.map(read);
      const velocities = values.slice(1).map((value, index) => value - (values[index] ?? 0));
      const peakVelocity = Math.max(...velocities.map((velocity) => Math.abs(velocity)));
      expect(peakVelocity, `${name} moves`).toBeGreaterThan(0);
      // No frame-to-frame reversal and no velocity discontinuity: the
      // largest step between consecutive velocities stays far below
      // the peak speed of a smooth eased move.
      const direction = Math.sign(velocities.find((velocity) => Math.abs(velocity) > 1e-6) ?? 0);
      for (const velocity of velocities) {
        expect(velocity * direction, `${name} velocity direction`).toBeGreaterThanOrEqual(-1e-6);
      }
      for (let index = 1; index < velocities.length; index += 1) {
        const velocityDelta = Math.abs((velocities[index] ?? 0) - (velocities[index - 1] ?? 0));
        expect(
          velocityDelta,
          `${name} velocity spike at frame ${String(index)}`,
        ).toBeLessThanOrEqual(peakVelocity * 0.05);
      }
      // Eased, not linear: the first quarter of the move is much slower
      // than the peak in the middle.
      const quarterIndex = Math.max(1, Math.floor(velocities.length / 4));
      const earlyPeak = Math.max(
        ...velocities.slice(0, quarterIndex).map((velocity) => Math.abs(velocity)),
      );
      expect(earlyPeak, `${name} eased acceleration`).toBeLessThan(peakVelocity * 0.5);
    }
  });

  it('falls back to manifest defaults for non-finite numbers and missing elements', () => {
    const block = mapBlock();
    const defaultVars = manifestDefaultVars(block);
    const defaultHarness = loadMapTimeline(block, defaultVars);
    defaultHarness.timeline.seek(8);
    const defaultEndTransform =
      defaultHarness.elementsById.get('map-route-world')?.style.transform ?? '';

    const nan = Number.NaN;
    const fallbackVars = {
      ...defaultVars,
      cameraFromX: nan,
      cameraFromY: nan,
      cameraFromZoom: nan,
      cameraToX: nan,
      cameraToY: nan,
      cameraToZoom: nan,
      carFrom: nan,
      carTo: nan,
      carOffset: nan,
      carCount: nan,
    };
    const fallbackHarness = loadMapTimeline(block, fallbackVars);
    fallbackHarness.timeline.seek(8);
    expect(fallbackHarness.elementsById.get('map-route-world')?.style.transform).toBe(
      defaultEndTransform,
    );
    expect(() => {
      fallbackHarness.timeline.seek(4);
    }).not.toThrow();

    const missingHarness = loadMapTimeline(
      block,
      defaultVars,
      new Set(['map-route-world', 'map-route-route', 'map-route-pin-0']),
    );
    expect(() => {
      missingHarness.timeline.seek(2);
    }).not.toThrow();
  });

  it('passes HyperFrames lint and check on the shipped composition', async () => {
    mapBlock();
    const sourceDir = join(REPO_ROOT, 'blocks/starter/map-route');
    await withTempDir(async (directory) => {
      const blockDir = join(directory, 'map-route');
      cpSync(sourceDir, blockDir, {
        recursive: true,
        filter: (src) => !src.includes('.hyperframes'),
      });
      await withHeavyProcessGuards(async (runGuarded) => {
        const lintResult = await runGuarded(
          'pnpm',
          ['--filter', '@cutwright/render', 'exec', 'hyperframes', 'lint', '--json', blockDir],
          {
            cwd: REPO_ROOT,
            timeoutMs: 120_000,
            memoryMb: 2048,
            env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1' },
          },
        );
        expect(lintResult.exitCode, lintResult.stdout).toBe(0);
        const checkResult = await runGuarded(
          'pnpm',
          [
            '--filter',
            '@cutwright/render',
            'exec',
            'hyperframes',
            'check',
            '--json',
            '--no-browser-gpu',
            blockDir,
          ],
          {
            cwd: REPO_ROOT,
            timeoutMs: 180_000,
            memoryMb: 3072,
            env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1' },
          },
        );
        expect(checkResult.exitCode, checkResult.stdout).toBe(0);
      });
    });
  }, 300_000);

  it('matches committed golden stills for a synthetic route fixture', async () => {
    const blockDir = join(REPO_ROOT, 'blocks/starter/map-route');
    await withTempDir(async (directory) => {
      const blockCopy = join(directory, 'map-route');
      cpSync(blockDir, blockCopy, {
        recursive: true,
        filter: (src) => !src.includes('.hyperframes'),
      });
      const videoFile = join(directory, 'synthetic-route.mp4');
      const stills = new Map<number, string>([
        [2, join(directory, 'synthetic-2s.png')],
        [6, join(directory, 'synthetic-6s.png')],
      ]);
      const rendered: { time: number; still: string }[] = [];
      await withHeavyProcessGuards(async (runGuarded) => {
        await runGuarded(
          'pnpm',
          [
            '--filter',
            '@cutwright/render',
            'exec',
            'hyperframes',
            'render',
            blockCopy,
            '--variables',
            JSON.stringify(SYNTHETIC_ROUTE_VARS),
            '--output',
            videoFile,
            '--quality',
            'draft',
            '--no-browser-gpu',
            '--workers=1',
          ],
          {
            cwd: REPO_ROOT,
            timeoutMs: 240_000,
            env: {
              ...process.env,
              HYPERFRAMES_NO_TELEMETRY: '1',
              PRODUCER_DISABLE_GPU: '1',
            },
          },
        );
        for (const [time, still] of stills) {
          await runGuarded(
            'ffmpeg',
            [
              '-nostdin',
              '-v',
              'error',
              '-y',
              '-ss',
              String(time),
              '-i',
              videoFile,
              '-frames:v',
              '1',
              still,
            ],
            { timeoutMs: 60_000, memoryMb: 1024 },
          );
          rendered.push({ time, still });
        }
        const update =
          process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
        mkdirSync(GOLDEN_DIR, { recursive: true });
        for (const { time, still } of rendered) {
          const golden = join(GOLDEN_DIR, `synthetic-${String(time)}s.png`);
          if (update) {
            // Palette-quantise the captured still before committing it:
            // the flat vector frame drops well under the 200 KB golden
            // budget while staying above the 45 dB browser-path floor.
            const paletteStill = join(directory, `palette-${String(time)}.png`);
            await runGuarded(
              'ffmpeg',
              [
                '-nostdin',
                '-v',
                'error',
                '-y',
                '-i',
                still,
                '-vf',
                'split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none',
                paletteStill,
              ],
              { timeoutMs: 60_000, memoryMb: 1024 },
            );
            writeFileSync(golden, readFileSync(paletteStill));
          }
          expect(existsSync(golden), `missing golden still ${golden}`).toBe(true);
          const goldenBytes = statSync(golden).size;
          expect(goldenBytes, `golden ${golden} size`).toBeGreaterThan(0);
          expect(goldenBytes, `golden ${golden} size`).toBeLessThan(MAX_GOLDEN_BYTES);
          const renderedPlane = await grayPlaneOf(
            runGuarded,
            still,
            join(directory, `r-${String(time)}.gray`),
          );
          const goldenPlane = await grayPlaneOf(
            runGuarded,
            golden,
            join(directory, `g-${String(time)}.gray`),
          );
          expect(
            lumaPsnrDb(renderedPlane, goldenPlane),
            `golden ${golden} PSNR`,
          ).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
        }
      });
    });
  }, 600_000);
});
