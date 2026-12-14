import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parse as parseYaml } from '../../text/node_modules/yaml/dist/index.js';
import type { LoadedBlock } from '../src/registry.js';
import { discoverBlocks, lintBlock } from '../src/registry.js';
import { withHeavyProcessGuards } from './support.js';

/**
 * Contract and golden tests for the series paper and props port (task
 * P5.07): `blocks/series/_lib/props.js` must carry every prop of the
 * Studio `stage/props.js` kit (plus the reel 15 scene helpers
 * `barTrack`, `chipBox`, `magnifier`, `pageGlyph` and `sparks`) as a
 * deterministic function of the frame, `blocks/series/_lib/paper.js`
 * must carry the paper-sheet drawing kit of `stage/paper.js` without
 * its reel-global camera and page-install state, and each series
 * block (`paper-sheet`, `counter`, `bar-compare`, `stream`, `gear`,
 * `spark`, `server`, `chip`, `browser`, `db`) must discover and lint
 * clean at the Cutroom manifest level, pass `hyperframes lint` with
 * no errors, and render to its golden still in
 * `tests/golden/series-props/` at PSNR at least 45 dB (browser path,
 * `plan/testing.md` section 3). Regenerate goldens with
 * `CUTROOM_UPDATE_GOLDEN=1` on the test command.
 */

/** Repository root, from `packages/graphics/test/`. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The series library folder shared by the series blocks. */
const SERIES_LIB_DIR = join(REPO_ROOT, 'blocks', 'series', '_lib');
/** Golden stills for this suite, one per series block. */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'series-props');
/** The pinned HyperFrames CLI entry point inside `@cutroom/render`. */
const HYPERFRAMES_BIN = join(
  REPO_ROOT,
  'packages',
  'render',
  'node_modules',
  'hyperframes',
  'bin',
  'hyperframes.mjs',
);
/** Browser-path golden floor from `plan/testing.md` section 3. */
const MIN_GOLDEN_PSNR_DB = 45;
/** Golden still ceiling from `plan/testing.md` section 3. */
const MAX_GOLDEN_BYTES = 200_000;
/** Seconds each block runs in the batch golden composition. */
const BLOCK_SECONDS = 4;
/** Sample offset inside each block clip, after its entrances settle. */
const SAMPLE_OFFSET_SECONDS = 3;
/**
 * The one upstream lint warning a static single-canvas block cannot
 * avoid without a sub-composition mount (see the band caption suite).
 */
const ALLOWED_LINT_WARNING_CODES: ReadonlySet<string> = new Set([
  'nested_structure_needs_subcomposition',
]);

/** The ten series blocks of this task, in sorted discovery order. */
const EXPECTED_SERIES_BLOCK_NAMES = [
  'series/bar-compare',
  'series/browser',
  'series/chip',
  'series/counter',
  'series/db',
  'series/gear',
  'series/paper-sheet',
  'series/server',
  'series/spark',
  'series/stream',
];

/** Golden still stem per block, from the block name after `series/`. */
function goldenStemOf(blockName: string): string {
  return blockName.slice('series/'.length);
}

/**
 * One gradient stub: the library only calls `addColorStop` on the
 * gradients it creates.
 */
interface GradientStub {
  /** Records nothing; the stop exists only so the draw can proceed. */
  addColorStop: (offset: number, color: string) => void;
}

/**
 * A recording fake 2D context for the vm-loaded libraries: every draw
 * call is counted and every filled text is kept, so prop behaviour is
 * pinned by what the prop draws, not by cover alone. Text width is a
 * fixed per-character measure, which is all the slot arithmetic in
 * `stat` and `numeral` needs to stay deterministic.
 */
class RecordingContext {
  /** Draw calls by method name. */
  readonly calls = new Map<string, number>();
  /** Every `fillText` string, in draw order. */
  readonly texts: string[] = [];
  /** Composite operations switched to, in order. */
  readonly compositeOps: string[] = [];
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  globalAlpha = 1;
  font = '';
  textAlign = 'start';
  textBaseline = 'alphabetic';
  letterSpacing = '0px';
  shadowColor = 'rgba(0, 0, 0, 0)';
  shadowBlur = 0;
  shadowOffsetY = 0;
  lineDashOffset = 0;
  direction = 'ltr';

  /** The composite operation setter, recorded like a draw call. */
  private compositeOperationValue = 'source-over';
  get globalCompositeOperation(): string {
    return this.compositeOperationValue;
  }
  set globalCompositeOperation(value: string) {
    this.compositeOperationValue = value;
    this.compositeOps.push(value);
  }

  /** Counts one call of the named method. */
  private record(methodName: string): void {
    this.calls.set(methodName, (this.calls.get(methodName) ?? 0) + 1);
  }

  /** How often one method was called. */
  countOf(methodName: string): number {
    return this.calls.get(methodName) ?? 0;
  }

  save(): void {
    this.record('save');
  }
  restore(): void {
    this.record('restore');
  }
  beginPath(): void {
    this.record('beginPath');
  }
  closePath(): void {
    this.record('closePath');
  }
  moveTo(): void {
    this.record('moveTo');
  }
  lineTo(): void {
    this.record('lineTo');
  }
  arc(): void {
    this.record('arc');
  }
  ellipse(): void {
    this.record('ellipse');
  }
  rect(): void {
    this.record('rect');
  }
  roundRect(): void {
    this.record('roundRect');
  }
  fill(): void {
    this.record('fill');
  }
  stroke(): void {
    this.record('stroke');
  }
  clip(): void {
    this.record('clip');
  }
  fillRect(): void {
    this.record('fillRect');
  }
  translate(): void {
    this.record('translate');
  }
  rotate(): void {
    this.record('rotate');
  }
  scale(): void {
    this.record('scale');
  }
  setTransform(): void {
    this.record('setTransform');
  }
  setLineDash(): void {
    this.record('setLineDash');
  }
  drawImage(): void {
    this.record('drawImage');
  }
  fillText(text: string): void {
    this.record('fillText');
    this.texts.push(text);
  }
  /** Fixed ten units per character; slot math only needs stability. */
  measureText(text: string): { width: number } {
    this.record('measureText');
    return { width: text.length * 10 };
  }
  createLinearGradient(): GradientStub {
    this.record('createLinearGradient');
    return { addColorStop: () => undefined };
  }
  createRadialGradient(): GradientStub {
    this.record('createRadialGradient');
    return { addColorStop: () => undefined };
  }
}

/** Options bag a prop draw may receive; fields stay open at the JS boundary. */
type PropOptions = Record<string, unknown>;

/** The props surface (`SeriesLib.P`) this suite pins. */
interface PropsSurface {
  panel: (
    ctx: RecordingContext,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    opts?: PropOptions,
  ) => void;
  server: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  browser: (
    ctx: RecordingContext,
    x: number,
    y: number,
    w: number,
    h: number,
    opts?: PropOptions,
  ) => void;
  gear: (
    ctx: RecordingContext,
    cx: number,
    cy: number,
    r: number,
    ang: number,
    opts?: PropOptions,
  ) => void;
  db: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  check: (ctx: RecordingContext, cx: number, cy: number, r: number, opts?: PropOptions) => void;
  flow: (
    ctx: RecordingContext,
    pts: readonly (readonly [number, number])[],
    f: number,
    opts?: PropOptions,
  ) => void;
  barTrack: (
    ctx: RecordingContext,
    y: number,
    h: number,
    fillWidth: number,
    color: string,
    opts?: PropOptions,
  ) => number;
  sparks: (
    ctx: RecordingContext,
    f: number,
    at: number,
    cx: number,
    y0: number,
    y1: number,
    color: string,
    count?: number,
    dir?: number,
  ) => void;
}

/** The paper surface (`SeriesLib.paper`) this suite pins. */
interface PaperSurface {
  PAPER: string;
  INK: string;
  MUTE: string;
  RULE: string;
  RED: string;
  GREEN: string;
  stat: (
    ctx: RecordingContext,
    num: string,
    unit: string,
    cx: number,
    y: number,
    size: number,
    color: string,
    opts?: PropOptions,
  ) => number;
  slamIn: (f: number, at: number) => { a: number; s: number };
  grow: (f: number, at: number, dur?: number) => number;
  wipeX: (f: number, start: number) => number;
  pushFrom: (f: number, start: number) => number;
  sheetServer: (ctx: RecordingContext, f: number, atCore: number | null, atGb: number) => void;
  chipIn: (f: number, at: number) => { a: number; dy: number; s: number } | null;
}

/** The loaded series libraries as one block page receives them. */
interface LoadedSeriesLibs {
  /** The props kit attached as `SeriesLib.P`. */
  props: PropsSurface;
  /** The paper kit attached as `SeriesLib.paper`. */
  paper: PaperSurface;
}

/**
 * Loads `engine.js`, `props.js` and `paper.js` in page order into one
 * vm context with a fake `window`, the same globals a block page
 * carries, and returns the props and paper surfaces.
 *
 * @returns The loaded library surfaces.
 * @throws When a library file is missing or sets no surface.
 */
function loadSeriesLibs(): LoadedSeriesLibs {
  const fakeWindow: Record<string, unknown> = {};
  const context = vm.createContext({ window: fakeWindow });
  for (const libName of ['engine.js', 'props.js', 'paper.js']) {
    const libFile = join(SERIES_LIB_DIR, libName);
    vm.runInContext(readFileSync(libFile, 'utf8'), context, { filename: libFile });
  }
  const seriesLib = fakeWindow.SeriesLib as { P?: unknown; paper?: unknown } | undefined;
  if (seriesLib?.P === undefined || seriesLib.paper === undefined) {
    throw new Error('the series libraries set no SeriesLib.P or SeriesLib.paper surface.');
  }
  return {
    props: seriesLib.P as PropsSurface,
    paper: seriesLib.paper as PaperSurface,
  };
}

/**
 * Narrows an unknown YAML value to a string record.
 *
 * @param value - Parsed YAML value.
 * @param what - Description for the error message.
 * @returns The record.
 * @throws When the value is not a plain record.
 */
function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected ${what} to be a YAML mapping.`);
  }
  return value as Record<string, unknown>;
}

/**
 * Discovers the series blocks of this task from the built-in blocks
 * folder, failing when the discovered set drifts from the expected
 * ten names.
 *
 * @returns The discovered series blocks, sorted by name.
 */
function discoverSeriesBlocks(): LoadedBlock[] {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  const seriesBlocks = discovered.blocks.filter((block) =>
    EXPECTED_SERIES_BLOCK_NAMES.includes(block.name),
  );
  expect(seriesBlocks.map((block) => block.name)).toEqual(EXPECTED_SERIES_BLOCK_NAMES);
  return seriesBlocks;
}

/** Scratch folder for the batch golden composition and its stills. */
let scratchRoot: string | undefined;
/** Rendered still per series block name, filled by `beforeAll`. */
let renderedStills: Map<string, string> | undefined;

/**
 * Builds one batch composition mounting every series block for
 * `BLOCK_SECONDS` in turn (the whole `blocks/series/` tree copied
 * beside the root, so each block resolves its beside-file kit copies
 * and block fonts exactly as in the checkout) and captures one still
 * per block in a single snapshot run. The tree is copied, not
 * symlinked: the HyperFrames bundler skips sub-compositions reached
 * through a symlinked folder as empty files, which renders blank
 * stills.
 *
 * @returns The rendered still per block name.
 * @throws When a block folder is missing or the snapshot fails.
 */
async function captureGoldenStills(): Promise<Map<string, string>> {
  scratchRoot = mkdtempSync(join(tmpdir(), 'cutroom-series-props-'));
  const projectDir = join(scratchRoot, 'project');
  mkdirSync(join(projectDir, 'blocks'), { recursive: true });
  cpSync(join(REPO_ROOT, 'blocks', 'series'), join(projectDir, 'blocks', 'series'), {
    recursive: true,
  });

  const totalSeconds = EXPECTED_SERIES_BLOCK_NAMES.length * BLOCK_SECONDS;
  const hosts = EXPECTED_SERIES_BLOCK_NAMES.map((blockName, index) => {
    const compositionId = `series-${goldenStemOf(blockName)}`;
    return (
      `<div id="host-${goldenStemOf(blockName)}" class="clip" ` +
      `data-start="${String(index * BLOCK_SECONDS)}" data-duration="${String(BLOCK_SECONDS)}" ` +
      `data-track-index="0" data-composition-id="${compositionId}" ` +
      `data-composition-src="blocks/series/${goldenStemOf(blockName)}/index.html"></div>`
    );
  }).join('\n');
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="golden-root" data-composition-id="golden-root" data-start="0" data-duration="${String(totalSeconds)}" data-width="1080" data-height="1920" data-no-timeline style="background:#0E0E11">\n` +
    `${hosts}\n</div>\n</body>\n</html>\n`;
  writeFileSync(join(projectDir, 'index.html'), rootHtml);

  const outDir = join(scratchRoot, 'stills');
  const times = EXPECTED_SERIES_BLOCK_NAMES.map((_blockName, index) =>
    String(index * BLOCK_SECONDS + SAMPLE_OFFSET_SECONDS),
  ).join(',');
  await withHeavyProcessGuards(async (runGuarded) => {
    const run = await runGuarded(
      process.execPath,
      [
        HYPERFRAMES_BIN,
        'snapshot',
        projectDir,
        '--at',
        times,
        '--no-end',
        '--keep',
        '-o',
        outDir,
        '--no-browser-gpu',
        '--json',
      ],
      { timeoutMs: 600_000 },
    );
    expect(run.exitCode, `${run.stdout}\n${run.stderrTail.join('\n')}`).toBe(0);
  });

  const stills = new Map<string, string>();
  for (const [index, blockName] of EXPECTED_SERIES_BLOCK_NAMES.entries()) {
    const stillPath = join(
      outDir,
      `at-${String(index * BLOCK_SECONDS + SAMPLE_OFFSET_SECONDS)}s.png`,
    );
    if (!existsSync(stillPath)) {
      throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
    }
    stills.set(blockName, stillPath);
  }
  return stills;
}

/**
 * Asserts one rendered still matches its golden still at the browser
 * PSNR floor, regenerating the golden first when update mode is on.
 *
 * @param blockName - Series block name whose golden is checked.
 * @param rendered - Rendered still path.
 * @param update - Whether to copy the render over the golden first.
 */
async function expectStillMatchesGolden(
  blockName: string,
  rendered: string,
  update: boolean,
): Promise<void> {
  const golden = join(GOLDEN_DIR, `${goldenStemOf(blockName)}.png`);
  if (update) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    copyFileSync(rendered, golden);
    // A full-frame paper gradient still exceeds the 200 KB golden ceiling
    // (testing.md section 3) even losslessly; palette-quantize oversized
    // goldens to 256 colours, which stays far above the 45 dB PSNR floor
    // against the full-colour render.
    if (statSync(golden).size > MAX_GOLDEN_BYTES) {
      const palettePath = join(GOLDEN_DIR, `.${goldenStemOf(blockName)}-palette.png`);
      try {
        await withHeavyProcessGuards(async (runGuarded) => {
          const paletteRun = await runGuarded(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              '-i',
              rendered,
              '-vf',
              'palettegen=max_colors=256:stats_mode=diff',
              palettePath,
            ],
            { timeoutMs: 120_000, memoryMb: 1024 },
          );
          expect(
            paletteRun.exitCode,
            `${paletteRun.stdout}\n${paletteRun.stderrTail.join('\n')}`,
          ).toBe(0);
          const useRun = await runGuarded(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-y',
              '-i',
              rendered,
              '-i',
              palettePath,
              '-filter_complex',
              'paletteuse=dither=none',
              '-compression_level',
              '9',
              golden,
            ],
            { timeoutMs: 120_000, memoryMb: 1024 },
          );
          expect(useRun.exitCode, `${useRun.stdout}\n${useRun.stderrTail.join('\n')}`).toBe(0);
        });
      } finally {
        rmSync(palettePath, { force: true });
      }
    }
  }
  expect(existsSync(golden), `missing golden still for ${blockName}`).toBe(true);
  const goldenBytes = statSync(golden).size;
  expect(goldenBytes, `golden ${blockName} size`).toBeLessThan(MAX_GOLDEN_BYTES);
  expect(goldenBytes).toBeGreaterThan(0);
  let psnrDb = Number.POSITIVE_INFINITY;
  if (!update) {
    await withHeavyProcessGuards(async (runGuarded) => {
      const run = await runGuarded(
        'ffmpeg',
        [
          '-hide_banner',
          '-i',
          rendered,
          '-i',
          golden,
          '-filter_complex',
          '[0:v][1:v]psnr',
          '-f',
          'null',
          '-',
        ],
        { timeoutMs: 60_000, memoryMb: 1024 },
      );
      const output = `${run.stdout}\n${run.stderrTail.join('\n')}`;
      let average: string | undefined;
      for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
        average = match[1];
      }
      if (average === undefined) {
        throw new Error(`ffmpeg psnr produced no summary for ${blockName}:\n${output}`);
      }
      psnrDb = average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
    });
  }
  expect(psnrDb, `golden ${blockName} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
}

/**
 * Whether this run should regenerate goldens instead of comparing them.
 *
 * @returns True when CUTROOM_UPDATE_GOLDEN=1 or --update-golden was passed.
 */
function updateGoldensRequested(): boolean {
  return process.env.CUTROOM_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

describe('series props library (blocks/series/_lib/props.js)', () => {
  it('exposes every Studio prop plus the reel 15 scene helpers', () => {
    const { props } = loadSeriesLibs();
    const exposed = Object.keys(props).sort();
    expect(exposed).toEqual(
      [
        'arrow',
        'barTrack',
        'browser',
        'button',
        'check',
        'chipBox',
        'clock',
        'cross',
        'db',
        'flow',
        'gear',
        'key',
        'lock',
        'magnifier',
        'pageGlyph',
        'panel',
        'phone',
        'pkg',
        'server',
        'sparks',
        'tag',
        'user',
        'wall',
      ].sort(),
    );
  });

  it('draws a toothed gear with a punched centre by frame angle', () => {
    const { props } = loadSeriesLibs();
    const ctx = new RecordingContext();
    props.gear(ctx, 540, 435, 150, 0.8, { teeth: 8 });
    // Sixteen tooth arcs (eight teeth, two radii each) plus the centre punch.
    expect(ctx.countOf('arc')).toBe(17);
    expect(ctx.compositeOps).toContain('destination-out');
    expect(ctx.countOf('fill')).toBeGreaterThanOrEqual(1);
  });

  it('fills the database cylinder only above empty, and stream dots only in flight', () => {
    const { props } = loadSeriesLibs();
    const emptyCtx = new RecordingContext();
    props.db(emptyCtx, 540, 435, 1, { fill: 0, label: '' });
    expect(emptyCtx.countOf('fillRect')).toBe(0);
    const fullCtx = new RecordingContext();
    props.db(fullCtx, 540, 435, 1, { fill: 1, label: '' });
    expect(fullCtx.countOf('fillRect')).toBeGreaterThan(0);

    const earlyCtx = new RecordingContext();
    props.flow(
      earlyCtx,
      [
        [100, 100],
        [400, 100],
      ],
      0,
      { start: 500, period: 8, travel: 30 },
    );
    expect(earlyCtx.countOf('arc')).toBe(0);
    const liveCtx = new RecordingContext();
    props.flow(
      liveCtx,
      [
        [100, 100],
        [400, 100],
      ],
      515,
      { start: 500, period: 8, travel: 30 },
    );
    expect(liveCtx.countOf('arc')).toBeGreaterThan(0);
  });

  it('draws the check tick progressively and the server LEDs per row', () => {
    const { props } = loadSeriesLibs();
    const unstartedCtx = new RecordingContext();
    props.check(unstartedCtx, 100, 100, 30, { p: 0 });
    expect(unstartedCtx.countOf('lineTo')).toBe(0);
    const doneCtx = new RecordingContext();
    props.check(doneCtx, 100, 100, 30, { p: 1 });
    expect(doneCtx.countOf('lineTo')).toBe(2);

    const serverCtx = new RecordingContext();
    props.server(serverCtx, 540, 435, 1, { f: 30, state: 'ok', label: '' });
    // Three drive rows with two LEDs each.
    expect(serverCtx.countOf('arc')).toBe(6);
  });

  it('keeps the libraries free of nondeterministic and network APIs', () => {
    for (const libName of ['engine.js', 'props.js', 'paper.js']) {
      const libSource = readFileSync(join(SERIES_LIB_DIR, libName), 'utf8');
      for (const banned of [
        'Math.random',
        'Date.now',
        'new Date',
        'fetch(',
        'setTimeout',
        'setInterval',
        'XMLHttpRequest',
      ]) {
        expect(libSource, `${libName} must not use ${banned}`).not.toContain(banned);
      }
    }
  });
});

describe('series paper library (blocks/series/_lib/paper.js)', () => {
  it('keeps the exact paper palette and sheet geometry', () => {
    const { paper } = loadSeriesLibs();
    expect(paper.PAPER).toBe('#EFEBE3');
    expect(paper.INK).toBe('#17161B');
    expect(paper.MUTE).toBe('#8C877D');
    expect(paper.RULE).toBe('#D6CFC2');
    expect(paper.RED).toBe('#D23A2A');
    expect(paper.GREEN).toBe('#0F8F58');
    // The wipe starts a full frame to the right and lands in six frames.
    expect(paper.wipeX(0, 10)).toBe(1080);
    expect(paper.wipeX(9, 10)).toBeGreaterThan(0);
    expect(paper.wipeX(15, 10)).toBe(0);
    expect(paper.wipeX(3, 0)).toBe(0);
    // The sheet push grows 1.2 percent a second and caps at 4 percent.
    expect(paper.pushFrom(30, 0)).toBeCloseTo(1.012, 6);
    expect(paper.pushFrom(10_000, 0)).toBe(1.04);
  });

  it('pins stat, grow, slam and chip entrance values at their edges', () => {
    const { paper } = loadSeriesLibs();
    const ctx = new RecordingContext();
    expect(paper.stat(ctx, '1400', '/s', 540, 500, 200, '#17161B', { alpha: 0 })).toBe(0);
    expect(ctx.countOf('fillText')).toBe(0);
    expect(paper.stat(ctx, '1400', '/s', 540, 500, 200, '#17161B')).toBeGreaterThan(0);
    expect(ctx.texts).toContain('1');
    expect(paper.grow(0, 10)).toBe(0);
    expect(paper.grow(19, 10, 9)).toBe(1);
    expect(paper.slamIn(11, 12).a).toBe(0);
    expect(paper.slamIn(18, 12)).toEqual({ a: 1, s: 1 });
    expect(paper.chipIn(0, 10)).toBeNull();
  });

  it('draws the sheet server stats for the one-core two-gigabyte line', () => {
    const { paper } = loadSeriesLibs();
    const singleCtx = new RecordingContext();
    paper.sheetServer(singleCtx, 100, null, 90);
    expect(singleCtx.texts).toContain('2');
    expect(singleCtx.texts).toContain('GB');
    expect(singleCtx.texts).toContain('رم');
    const pairCtx = new RecordingContext();
    paper.sheetServer(pairCtx, 100, 90, 95);
    expect(pairCtx.texts).toContain('1');
    expect(pairCtx.texts).toContain('هسته');
    expect(pairCtx.texts).toContain('2');
    expect(pairCtx.texts).toContain('رم');
  });
});

describe('series paper and props blocks', () => {
  beforeAll(async () => {
    renderedStills = await captureGoldenStills();
  }, 900_000);

  afterAll(() => {
    if (scratchRoot !== undefined) {
      rmSync(scratchRoot, { recursive: true, force: true });
      scratchRoot = undefined;
    }
  });

  it('discovers exactly the ten series blocks and lints them clean at the manifest level', async () => {
    const seriesBlocks = discoverSeriesBlocks();
    for (const block of seriesBlocks) {
      const findings = await lintBlock(block);
      expect(findings, block.name).toEqual([]);
      const compositionText = readFileSync(join(block.directory, 'index.html'), 'utf8');
      expect(compositionText, block.name).not.toMatch(/[\u2013\u2014]/);
      // HyperFrames lint refuses ../ asset paths above a block folder
      // and the generator copies whole block folders, so each block
      // carries byte-identical copies of the shared kits beside its
      // composition (the band/starter font precedent); this pin keeps
      // the copies from drifting away from _lib.
      expect(compositionText, block.name).toContain('src="engine.js"');
      expect(compositionText, block.name).toContain('src="props.js"');
      for (const libName of ['engine.js', 'props.js', 'paper.js']) {
        const copyFile = join(block.directory, libName);
        if (compositionText.includes(`src="${libName}"`)) {
          expect(readFileSync(copyFile, 'utf8'), `${block.name} ${libName} copy`).toBe(
            readFileSync(join(SERIES_LIB_DIR, libName), 'utf8'),
          );
        } else {
          expect(existsSync(copyFile), `${block.name} has no unused ${libName} copy`).toBe(false);
        }
      }
      // Every declared font file exists under the block, with its licence.
      const fontUrls = [...compositionText.matchAll(/url\('([^']+)'\)/g)].map((match) => match[1]);
      expect(fontUrls.length, block.name).toBeGreaterThan(0);
      for (const fontUrl of fontUrls) {
        if (fontUrl === undefined) continue;
        expect(existsSync(join(block.directory, fontUrl)), `${block.name} font ${fontUrl}`).toBe(
          true,
        );
      }
      const fontsDir = join(block.directory, 'assets', 'fonts');
      expect(
        existsSync(join(fontsDir, 'Geist-LICENSE.txt')) || existsSync(join(fontsDir, 'OFL.txt')),
        `${block.name} carries a font licence`,
      ).toBe(true);
    }
  });

  it('passes hyperframes lint with no errors on every series block', async () => {
    for (const blockName of EXPECTED_SERIES_BLOCK_NAMES) {
      const blockDir = join(REPO_ROOT, 'blocks', 'series', goldenStemOf(blockName));
      await withHeavyProcessGuards(async (runGuarded) => {
        const run = await runGuarded(
          process.execPath,
          [HYPERFRAMES_BIN, 'lint', '--json', blockDir],
          { timeoutMs: 180_000 },
        );
        expect(run.exitCode, `${blockName}: ${run.stdout}\n${run.stderrTail.join('\n')}`).toBe(0);
        const report = asRecord(parseYaml(run.stdout) as unknown, 'hyperframes lint report');
        expect(report.ok, blockName).toBe(true);
        expect(report.errorCount, blockName).toBe(0);
        const findings = report.findings;
        if (!Array.isArray(findings)) {
          throw new Error('Expected hyperframes lint to return a findings list.');
        }
        for (const finding of findings) {
          const record = asRecord(finding, 'hyperframes lint finding');
          const code = typeof record.code === 'string' ? record.code : '';
          expect(record.severity, `${blockName} lint finding ${code}`).toBe('warning');
          expect(
            ALLOWED_LINT_WARNING_CODES.has(code),
            `unexpected lint finding ${code} in ${blockName}`,
          ).toBe(true);
        }
      });
    }
  }, 900_000);

  it('renders every series block to its golden still', async () => {
    if (renderedStills === undefined) {
      throw new Error('Golden stills were not captured.');
    }
    const update = updateGoldensRequested();
    for (const blockName of EXPECTED_SERIES_BLOCK_NAMES) {
      const rendered = renderedStills.get(blockName);
      if (rendered === undefined) {
        throw new Error(`No captured still for ${blockName}.`);
      }
      await expectStillMatchesGolden(blockName, rendered, update);
    }
  }, 300_000);
});
