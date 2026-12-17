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
 * clean at the Cutwright manifest level, pass `hyperframes lint` with
 * no errors, and render to its golden still in
 * `tests/golden/series-props/` at PSNR at least 45 dB (browser path,
 * `plan/testing.md` section 3). Regenerate goldens with
 * `CUTWRIGHT_UPDATE_GOLDEN=1` on the test command. The golden batch
 * mounts every block with non-default cue variables
 * (`GOLDEN_CUE_VALUES`, fix-round finding 3), so a wrong variable id
 * or type renders the declared default instead of the cue value and
 * fails the golden; a vm harness additionally pins what each block
 * draws per variable. `blocks/series/SCENE-MAP.md` maps every reel
 * 15 `scenes.js` scene to blocks and variables, naming each gap
 * (finding 2).
 */

/** Repository root, from `packages/graphics/test/`. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The series library folder shared by the series blocks. */
const SERIES_LIB_DIR = join(REPO_ROOT, 'blocks', 'series', '_lib');
/** Golden stills for this suite, one per series block. */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'series-props');
/** The pinned HyperFrames CLI entry point inside `@cutwright/render`. */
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

/**
 * The seventeen series blocks, in sorted discovery order: the ten of
 * the original port plus check, cross, flow, magnifier, page-glyph,
 * panel and user, the prop blocks the reel 15 scenes use that the
 * first port had no block for (fix-round finding 2).
 */
const EXPECTED_SERIES_BLOCK_NAMES = [
  'series/bar-compare',
  'series/browser',
  'series/check',
  'series/chip',
  'series/counter',
  'series/cross',
  'series/db',
  'series/flow',
  'series/gear',
  'series/magnifier',
  'series/page-glyph',
  'series/panel',
  'series/paper-sheet',
  'series/server',
  'series/spark',
  'series/stream',
  'series/user',
];

/** Every `scenes.js` scene id, pinned against `SCENE-MAP.md`. */
const EXPECTED_REEL15_SCENES = [
  'L01',
  'L02',
  'L01B',
  'L02B',
  'L03',
  'L04',
  'L05',
  'L06',
  'L07',
  'L08',
  'L09',
  'L10',
  'L11',
  'L12',
  'L13',
  'L14',
  'L14Ba',
  'L14Bb',
  'L15',
  'L16',
  'L17Aa',
  'L17Ab',
  'L17B',
  'L18',
  'L19',
];

/**
 * Non-default cue values per golden still stem (fix-round finding 3):
 * the batch composition mounts each block with these in
 * `data-variable-values`, so every declared variable id is set to a
 * value its declared default differs from, and a block that reads a
 * wrong id or a wrong type renders its default and misses the
 * golden. The coverage test below pins that every manifest variable
 * of every block appears here.
 */
const GOLDEN_CUE_VALUES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'bar-compare': {
    old_value: 280,
    old_unit: 'ms',
    old_tone: 'dim',
    new_value: 700,
    new_unit: 'ms',
    new_tone: 'brand',
    scale_max: 700,
    x: 470,
    y: 430,
  },
  browser: {
    url: 'studio.example/series',
    tone: 'brand',
    width: 640,
    height: 340,
    x: 220,
    y: 300,
  },
  check: { x: 430, y: 330, radius: 84, tone: 'blue', progress_pct: 60 },
  chip: {
    label: 'Django',
    tone: 'bad',
    filled: true,
    width: 300,
    height: 120,
    x: 600,
    y: 390,
  },
  counter: {
    value: '61',
    unit: 'KB',
    fa_label: 'کیلوبایت',
    tone: 'bad',
    x: 600,
    y: 500,
  },
  cross: { x: 640, y: 500, radius: 70, tone: 'brand', stroke: 14 },
  db: { tone: 'ok', fill_pct: 35, label: 'SQLite', scale_pct: 95, x: 470, y: 480 },
  flow: {
    x: 180,
    y: 300,
    x2: 900,
    y2: 600,
    tone: 'bad',
    speed_pct: 250,
    travel: 24,
    dot_radius: 9,
  },
  gear: { tone: 'ok', radius: 95, speed_pct: 200, label: 'CPU', x: 450, y: 380 },
  magnifier: { x: 620, y: 520, radius: 78, tone: 'brand', angle_deg: 25 },
  'page-glyph': { x: 360, y: 240, width: 260, height: 330, tone: 'ok' },
  panel: {
    x: 180,
    y: 300,
    width: 720,
    height: 320,
    corner: 36,
    tone: 'brand',
    shadow: true,
  },
  'paper-sheet': {
    value: '61',
    unit: 'KB',
    fa_label: 'کیلوبایت',
    value2: '10',
    unit2: 'KB',
    fa_label2: 'کیلوبایت',
    two_column: false,
    x: 470,
    y: 830,
  },
  server: { state: 'bad', accent: '', label: 'OLD', scale_pct: 90, x: 430, y: 400 },
  spark: { value: '1400', tone: 'brand', count: 5, x: 620, y: 600 },
  stream: {
    from_label: 'Django',
    to_label: 'Postgres',
    tone: 'bad',
    speed_pct: 250,
    x: 500,
    y: 500,
  },
  user: { x: 640, y: 330, radius: 68, tone: 'ok' },
};

/**
 * Font licence file and copyright line per `@font-face` family a
 * series block may declare (fix-round finding 1): the test checks the
 * licence of each family the block actually ships, so a Barlow font
 * beside only a Vazirmatn notice fails instead of passing on either
 * file existing. Blocks that draw no text ship no font and declare no
 * family.
 */
const FONT_LICENCE_BY_FAMILY: Readonly<
  Record<string, { readonly file: string; readonly copyright: string }>
> = {
  'Barlow Condensed': {
    file: 'OFL.txt',
    copyright: 'Copyright 2017 The Barlow Project Authors',
  },
  Geist: { file: 'Geist-LICENSE.txt', copyright: 'Copyright (c) 2023 Vercel' },
  'Geist Mono': { file: 'Geist-LICENSE.txt', copyright: 'Copyright (c) 2023 Vercel' },
  Vazirmatn: {
    file: 'OFL.txt',
    copyright: 'Copyright 2015 The Vazirmatn Project Authors',
  },
};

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
  /** Every fill style assigned, in order; tone and LED colours pin here. */
  readonly fillStyleValues: string[] = [];
  /** Every stroke style assigned, in order. */
  readonly strokeStyleValues: string[] = [];
  /** Every arc call as `[x, y, radius]`, in order. */
  readonly arcCalls: [number, number, number][] = [];
  /** Every `translate` call as `[x, y]`, in order (placement pins here). */
  readonly translateCalls: [number, number][] = [];
  /** Every `moveTo` call as `[x, y]`, in order. */
  readonly moveToCalls: [number, number][] = [];
  /** Every `roundRect` call as `[x, y, width, height]`, in order. */
  readonly roundRectCalls: [number, number, number, number][] = [];
  /** Every `fillRect` call as `[x, y, width, height]`, in order. */
  readonly fillRectCalls: [number, number, number, number][] = [];
  /** Every `rotate` angle, in order (spin speeds pin here). */
  readonly rotations: number[] = [];

  private fillStyleValue = '';
  get fillStyle(): string {
    return this.fillStyleValue;
  }
  set fillStyle(value: string) {
    this.fillStyleValue = value;
    this.fillStyleValues.push(value);
  }
  private strokeStyleValue = '';
  get strokeStyle(): string {
    return this.strokeStyleValue;
  }
  set strokeStyle(value: string) {
    this.strokeStyleValue = value;
    this.strokeStyleValues.push(value);
  }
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

  /** How often one fill style was assigned. */
  countFillStyle(style: string): number {
    return this.fillStyleValues.filter((value) => value === style).length;
  }

  /** Whether any `translate` call landed exactly on `[x, y]`. */
  translatedTo(x: number, y: number): boolean {
    return this.translateCalls.some(([tx, ty]) => tx === x && ty === y);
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
  moveTo(x: number, y: number): void {
    this.record('moveTo');
    this.moveToCalls.push([x, y]);
  }
  lineTo(): void {
    this.record('lineTo');
  }
  arc(x: number, y: number, radius: number): void {
    this.record('arc');
    this.arcCalls.push([x, y, radius]);
  }
  ellipse(): void {
    this.record('ellipse');
  }
  rect(): void {
    this.record('rect');
  }
  roundRect(x: number, y: number, width: number, height: number): void {
    this.record('roundRect');
    this.roundRectCalls.push([x, y, width, height]);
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
  fillRect(x: number, y: number, width: number, height: number): void {
    this.record('fillRect');
    this.fillRectCalls.push([x, y, width, height]);
  }
  clearRect(): void {
    this.record('clearRect');
  }
  translate(x: number, y: number): void {
    this.record('translate');
    this.translateCalls.push([x, y]);
  }
  rotate(angle: number): void {
    this.record('rotate');
    this.rotations.push(angle);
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
  phone: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  clock: (ctx: RecordingContext, x: number, y: number, hhmm: string, opts?: PropOptions) => number;
  pkg: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  cross: (ctx: RecordingContext, cx: number, cy: number, r: number, opts?: PropOptions) => void;
  user: (ctx: RecordingContext, cx: number, cy: number, r: number, opts?: PropOptions) => void;
  lock: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  key: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  wall: (
    ctx: RecordingContext,
    x: number,
    y0: number,
    y1: number,
    w: number,
    opts?: PropOptions,
  ) => void;
  arrow: (
    ctx: RecordingContext,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    opts?: PropOptions,
  ) => void;
  tag: (
    ctx: RecordingContext,
    cx: number,
    cy: number,
    s: number,
    label: string,
    opts?: PropOptions,
  ) => number;
  button: (ctx: RecordingContext, cx: number, cy: number, s: number, opts?: PropOptions) => void;
  magnifier: (
    ctx: RecordingContext,
    cx: number,
    cy: number,
    r: number,
    color: string,
    opts?: PropOptions,
  ) => void;
  pageGlyph: (
    ctx: RecordingContext,
    x: number,
    y: number,
    w: number,
    h: number,
    strokeColor: string,
    opts?: PropOptions,
  ) => void;
  chipBox: (
    ctx: RecordingContext,
    cx: number,
    cy: number,
    w: number,
    h: number,
    textStr: string,
    opts?: PropOptions,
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

/** The engine palette entries the variable pins compare colours by. */
interface SeriesPalette {
  red: string;
  green: string;
  blue: string;
  ember: string;
  dim: string;
  panel: string;
  text: string;
  band: string;
}

/** The loaded series libraries as one block page receives them. */
interface LoadedSeriesLibs {
  /** The props kit attached as `SeriesLib.P`. */
  props: PropsSurface;
  /** The paper kit attached as `SeriesLib.paper`. */
  paper: PaperSurface;
  /** The engine palette attached as `SeriesLib.C`. */
  palette: SeriesPalette;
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
  const seriesLib = fakeWindow.SeriesLib as
    { P?: unknown; paper?: unknown; C?: unknown } | undefined;
  if (seriesLib?.P === undefined || seriesLib.paper === undefined || seriesLib.C === undefined) {
    throw new Error(
      'the series libraries set no SeriesLib.P, SeriesLib.paper or SeriesLib.C surface.',
    );
  }
  return {
    props: seriesLib.P as PropsSurface,
    paper: seriesLib.paper as PaperSurface,
    palette: seriesLib.C as SeriesPalette,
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

/**
 * Runs one series block page in a vm sandbox (its beside-file engine,
 * props and paper copies in page order, then its inline script) with a
 * recording canvas context, seeks its timeline, and returns the
 * recording context. Native variables are the manifest defaults
 * layered under `cueVars`, exactly as HyperFrames layers
 * `data-variable-values` over the declared defaults, so a block that
 * reads a wrong variable id settles on its default here and fails the
 * per-variable pins below (fix-round finding 3).
 *
 * @param block - Discovered series block to run.
 * @param cueVars - Cue values layered over the manifest defaults.
 * @param seekSeconds - Timeline time to seek to after load.
 * @returns The recording context the block drew into.
 * @throws When the block carries no timeline or no manifest.
 */
function loadSeriesBlockAt(
  block: LoadedBlock,
  cueVars: Readonly<Record<string, unknown>>,
  seekSeconds: number,
): RecordingContext {
  if (block.manifest === undefined) {
    throw new Error(`series block ${block.name} carries no manifest to layer defaults from.`);
  }
  const defaults: Record<string, unknown> = {};
  for (const variable of block.manifest.variables) {
    if (Object.hasOwn(variable, 'default')) {
      defaults[variable.id] = variable.default;
    }
  }
  const compositionText = readFileSync(join(block.directory, 'index.html'), 'utf8');
  const ctx = new RecordingContext();
  const canvasStub = { getContext: (): RecordingContext => ctx };
  const sandbox: Record<string, unknown> = {
    document: { getElementById: (): typeof canvasStub => canvasStub },
  };
  sandbox.window = sandbox;
  sandbox.__hyperframes = {
    getVariables: (): Record<string, unknown> => ({ ...defaults, ...cueVars }),
  };
  const context = vm.createContext(sandbox);
  for (const match of compositionText.matchAll(/<script src="([^"]+)"><\/script>/g)) {
    const src = match[1];
    if (src === undefined) continue;
    const libFile = join(block.directory, src);
    vm.runInContext(readFileSync(libFile, 'utf8'), context, { filename: libFile });
  }
  for (const match of compositionText.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    const script = match[1];
    if (script === undefined) continue;
    vm.runInContext(script, context, { filename: `${block.name}/index.html` });
  }
  const timelines = sandbox.__timelines as
    Record<string, { seek: (timeSeconds: number) => void }> | undefined;
  const compositionId = /data-composition-id="([^"]+)"/.exec(compositionText)?.[1] ?? '';
  const timeline = timelines?.[compositionId];
  if (timeline === undefined) {
    throw new Error(`expected a timeline registered as ${compositionId} for ${block.name}`);
  }
  timeline.seek(seekSeconds);
  return ctx;
}

/**
 * Finds one discovered series block by its stem after `series/`.
 *
 * @param blocks - Discovered series blocks.
 * @param stem - Block stem, for example `server`.
 * @returns The block.
 * @throws When no discovered block carries the stem.
 */
function seriesBlockByStem(blocks: readonly LoadedBlock[], stem: string): LoadedBlock {
  const found = blocks.find((block) => block.name === `series/${stem}`);
  if (found === undefined) {
    throw new Error(`no discovered series block series/${stem}`);
  }
  return found;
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
  scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-series-props-'));
  const projectDir = join(scratchRoot, 'project');
  mkdirSync(join(projectDir, 'blocks'), { recursive: true });
  cpSync(join(REPO_ROOT, 'blocks', 'series'), join(projectDir, 'blocks', 'series'), {
    recursive: true,
  });

  const totalSeconds = EXPECTED_SERIES_BLOCK_NAMES.length * BLOCK_SECONDS;
  const hosts = EXPECTED_SERIES_BLOCK_NAMES.map((blockName, index) => {
    const compositionId = `series-${goldenStemOf(blockName)}`;
    // Non-default cue values ride the host mount the native way
    // (fix-round finding 3): HyperFrames layers them over the declared
    // defaults, so the goldens pin the variable ids and types, not
    // only the defaults. Apostrophes are entity-escaped so a value can
    // never break out of the single-quoted attribute.
    const cueValues = JSON.stringify(GOLDEN_CUE_VALUES[goldenStemOf(blockName)] ?? {}).replaceAll(
      "'",
      '&#39;',
    );
    return (
      `<div id="host-${goldenStemOf(blockName)}" class="clip" ` +
      `data-start="${String(index * BLOCK_SECONDS)}" data-duration="${String(BLOCK_SECONDS)}" ` +
      `data-track-index="0" data-composition-id="${compositionId}" ` +
      `data-composition-src="blocks/series/${goldenStemOf(blockName)}/index.html" ` +
      `data-variable-values='${cueValues}'></div>`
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
 * @returns True when CUTWRIGHT_UPDATE_GOLDEN=1 or --update-golden was passed.
 */
function updateGoldensRequested(): boolean {
  return process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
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

  it('draws the phone rings, clock digits, package tape and wall bricks differentially', () => {
    const { props } = loadSeriesLibs();
    // Quiet phone: only the bezel panel stroke. Buzzing adds the four
    // ring-arc strokes on both sides.
    const quietCtx = new RecordingContext();
    props.phone(quietCtx, 300, 300, 1, { f: 20, buzz: 0 });
    expect(quietCtx.countOf('stroke')).toBe(1);
    const buzzCtx = new RecordingContext();
    props.phone(buzzCtx, 300, 300, 1, { f: 20, buzz: 1 });
    expect(buzzCtx.countOf('stroke')).toBe(5);
    expect(buzzCtx.countOf('createLinearGradient')).toBe(1);

    // Clock: two numeral groups plus the colon, five filled texts.
    const clockCtx = new RecordingContext();
    const clockWidth = props.clock(clockCtx, 100, 300, '12:34', { f: 0 });
    expect(clockWidth).toBeGreaterThan(0);
    expect(clockCtx.texts).toEqual(['1', '2', ':', '3', '4']);

    // Package: the cross tape band appears only once the seal passes 0.6.
    const openCtx = new RecordingContext();
    props.pkg(openCtx, 300, 300, 1, { seal: 0.5 });
    const sealedCtx = new RecordingContext();
    props.pkg(sealedCtx, 300, 300, 1, { seal: 1 });
    expect(sealedCtx.countOf('fillRect')).toBe(openCtx.countOf('fillRect') + 1);

    // Wall: nothing at grow 0, a clipped brick field above it.
    const noWallCtx = new RecordingContext();
    props.wall(noWallCtx, 300, 200, 500, 80, { grow: 0 });
    expect(noWallCtx.countOf('rect')).toBe(0);
    const wallCtx = new RecordingContext();
    props.wall(wallCtx, 300, 200, 500, 80, { grow: 1 });
    expect(wallCtx.countOf('rect')).toBe(1);
    expect(wallCtx.countOf('clip')).toBe(1);
    expect(wallCtx.countOf('fill')).toBeGreaterThan(0);
  });

  it('draws cross, user, lock, key, arrow, tag and button with distinguishing calls', () => {
    const { props, palette } = loadSeriesLibs();
    const crossCtx = new RecordingContext();
    props.cross(crossCtx, 300, 300, 40, {});
    expect(crossCtx.countOf('lineTo')).toBe(2);
    expect(crossCtx.strokeStyleValues).toContain(palette.red);

    // User at alpha 0 draws nothing at all; visible, a head arc and a
    // shoulders ellipse, each filled.
    const hiddenUserCtx = new RecordingContext();
    props.user(hiddenUserCtx, 300, 300, 40, { alpha: 0 });
    expect(hiddenUserCtx.countOf('arc')).toBe(0);
    const userCtx = new RecordingContext();
    props.user(userCtx, 300, 300, 40, {});
    expect(userCtx.countOf('arc')).toBe(1);
    expect(userCtx.countOf('ellipse')).toBe(1);
    expect(userCtx.countOf('fill')).toBe(2);

    const lockCtx = new RecordingContext();
    props.lock(lockCtx, 300, 300, 1, { closed: 1 });
    expect(lockCtx.countOf('arc')).toBe(2);
    expect(lockCtx.countOf('fill')).toBeGreaterThanOrEqual(2);

    const keyCtx = new RecordingContext();
    props.key(keyCtx, 300, 300, 1, {});
    expect(keyCtx.countOf('arc')).toBe(1);
    expect(keyCtx.moveToCalls.length).toBeGreaterThanOrEqual(3);
    expect(keyCtx.countOf('lineTo')).toBeGreaterThanOrEqual(3);

    const arrowCtx = new RecordingContext();
    props.arrow(arrowCtx, 100, 100, 400, 100, {});
    expect(arrowCtx.countOf('stroke')).toBe(1);
    expect(arrowCtx.countOf('lineTo')).toBe(3);
    expect(arrowCtx.countOf('fill')).toBe(1);

    const tagCtx = new RecordingContext();
    props.tag(tagCtx, 300, 300, 1, 'API', {});
    expect(tagCtx.texts).toContain('API');
    expect(tagCtx.countOf('measureText')).toBeGreaterThan(0);

    const buttonCtx = new RecordingContext();
    props.button(buttonCtx, 300, 300, 1, { label: 'GO' });
    expect(buttonCtx.texts).toContain('GO');
    expect(buttonCtx.countOf('fill')).toBeGreaterThanOrEqual(2);
  });

  it('draws magnifier, page glyph and chip box, and honours their alpha gates', () => {
    const { props, palette } = loadSeriesLibs();
    const magnifierCtx = new RecordingContext();
    props.magnifier(magnifierCtx, 300, 300, 50, palette.green, {});
    expect(magnifierCtx.arcCalls.length).toBeGreaterThanOrEqual(2);
    expect(magnifierCtx.countOf('stroke')).toBe(2);

    const pageCtx = new RecordingContext();
    props.pageGlyph(pageCtx, 200, 200, 120, 160, palette.blue, {});
    expect(pageCtx.moveToCalls).toContainEqual([200, 200]);
    expect(pageCtx.countOf('fillRect')).toBe(3);
    expect(pageCtx.countOf('stroke')).toBe(1);
    const hiddenPageCtx = new RecordingContext();
    props.pageGlyph(hiddenPageCtx, 200, 200, 120, 160, palette.blue, { alpha: 0 });
    expect(hiddenPageCtx.countOf('fillRect')).toBe(0);

    const chipCtx = new RecordingContext();
    props.chipBox(chipCtx, 400, 300, 300, 120, 'Django', {});
    expect(chipCtx.texts).toContain('Django');

    const earlySparksCtx = new RecordingContext();
    props.sparks(earlySparksCtx, 0, 100, 400, 400, 200, palette.green, 6, -1);
    expect(earlySparksCtx.countOf('arc')).toBe(0);
    const liveSparksCtx = new RecordingContext();
    props.sparks(liveSparksCtx, 200, 100, 400, 400, 200, palette.green, 6, -1);
    expect(liveSparksCtx.countOf('arc')).toBe(6);
  });

  it('derives the server accent from state and lights boot rows progressively', () => {
    const { props, palette } = loadSeriesLibs();
    // No accent passed: bad lights red LEDs and a red stroke, ok green.
    const badCtx = new RecordingContext();
    props.server(badCtx, 540, 435, 1, { f: 30, state: 'bad', label: '' });
    expect(badCtx.strokeStyleValues).toContain(palette.red);
    expect(badCtx.countFillStyle(palette.red)).toBeGreaterThan(0);
    expect(badCtx.countFillStyle(palette.green)).toBe(0);
    const okCtx = new RecordingContext();
    props.server(okCtx, 540, 435, 1, { f: 30, state: 'ok', label: '' });
    expect(okCtx.countFillStyle(palette.green)).toBeGreaterThan(0);
    expect(okCtx.strokeStyleValues).not.toContain(palette.red);

    // Boot: the dim LED colour lights row by row as boot advances.
    const bootStartCtx = new RecordingContext();
    props.server(bootStartCtx, 540, 435, 1, { f: 0, state: 'boot', boot: 0, label: '' });
    expect(bootStartCtx.countFillStyle(palette.dim)).toBe(0);
    const bootHalfCtx = new RecordingContext();
    props.server(bootHalfCtx, 540, 435, 1, { f: 0, state: 'boot', boot: 0.5, label: '' });
    expect(bootHalfCtx.countFillStyle(palette.dim)).toBe(3);
    const bootDoneCtx = new RecordingContext();
    props.server(bootDoneCtx, 540, 435, 1, { f: 0, state: 'boot', boot: 1, label: '' });
    expect(bootDoneCtx.countFillStyle(palette.dim)).toBe(6);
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

  it('discovers exactly the seventeen series blocks and lints them clean at the manifest level', async () => {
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
      // Every declared font file exists under the block, and every
      // @font-face family carries its own licence text naming its own
      // copyright (fix-round finding 1): a Barlow font beside only a
      // Vazirmatn notice, or a family with no mapped licence, fails.
      const fontUrls = [...compositionText.matchAll(/url\('([^']+)'\)/g)].map((match) => match[1]);
      for (const fontUrl of fontUrls) {
        if (fontUrl === undefined) continue;
        expect(existsSync(join(block.directory, fontUrl)), `${block.name} font ${fontUrl}`).toBe(
          true,
        );
      }
      const fontFamilies = new Set<string>();
      for (const match of compositionText.matchAll(/font-family:\s*'([^']+)'/g)) {
        const family = match[1];
        if (family !== undefined) {
          fontFamilies.add(family);
        }
      }
      const fontsDir = join(block.directory, 'assets', 'fonts');
      for (const family of fontFamilies) {
        const licence = FONT_LICENCE_BY_FAMILY[family];
        if (licence === undefined) {
          throw new Error(`${block.name} declares unmapped font family '${family}'.`);
        }
        const licencePath = join(fontsDir, licence.file);
        expect(existsSync(licencePath), `${block.name} licence for ${family}`).toBe(true);
        expect(
          readFileSync(licencePath, 'utf8').includes(licence.copyright),
          `${block.name} ${family} licence names its copyright`,
        ).toBe(true);
      }
    }
  });

  it('sets every declared variable to a non-default cue value in the golden batch', () => {
    // Finding 3 coverage pin: every manifest variable of every block
    // appears in GOLDEN_CUE_VALUES, and every value there differs
    // from the declared default except an intentionally empty accent.
    const seriesBlocks = discoverSeriesBlocks();
    for (const block of seriesBlocks) {
      if (block.manifest === undefined) {
        throw new Error(`${block.name} carries no manifest.`);
      }
      const cueValues = GOLDEN_CUE_VALUES[goldenStemOf(block.name)] ?? {};
      for (const variable of block.manifest.variables) {
        expect(
          Object.hasOwn(cueValues, variable.id),
          `${block.name} golden cue values cover ${variable.id}`,
        ).toBe(true);
        const cueValue = cueValues[variable.id];
        const defaultValue = Object.hasOwn(variable, 'default') ? variable.default : undefined;
        if (variable.id === 'accent') {
          // Empty is the point: no accent cue derives colour from state.
          expect(cueValue, `${block.name} accent cue`).toBe('');
        } else {
          expect(
            JSON.stringify(cueValue) !== JSON.stringify(defaultValue),
            `${block.name} ${variable.id} cue value differs from its default`,
          ).toBe(true);
        }
      }
      for (const cueId of Object.keys(cueValues)) {
        expect(
          block.manifest.variables.some((variable) => variable.id === cueId),
          `${block.name} golden cue id ${cueId} is a declared variable`,
        ).toBe(true);
      }
    }
  });

  it('maps every reel 15 scene to blocks and variables in SCENE-MAP.md', () => {
    const mapText = readFileSync(join(REPO_ROOT, 'blocks', 'series', 'SCENE-MAP.md'), 'utf8');
    for (const sceneId of EXPECTED_REEL15_SCENES) {
      expect(mapText, `scene ${sceneId} in the map`).toContain(`- ${sceneId} (`);
    }
  });

  it('draws the server from state, accent, boot, label, scale and placement cues', () => {
    const { palette } = loadSeriesLibs();
    const blocks = discoverSeriesBlocks();
    const server = seriesBlockByStem(blocks, 'server');
    // state=bad with no accent cue colour: red, never the default ok green.
    const badCtx = loadSeriesBlockAt(
      server,
      { state: 'bad', accent: '', label: 'OLD', scale_pct: 90, x: 300, y: 300 },
      3,
    );
    expect(badCtx.texts).toContain('OLD');
    expect(badCtx.strokeStyleValues).toContain(palette.red);
    expect(badCtx.countFillStyle(palette.green)).toBe(0);
    expect(badCtx.arcCalls.some(([arcX]) => arcX > 300)).toBe(true);
    const okCtx = loadSeriesBlockAt(server, { state: 'ok', accent: '', label: '' }, 3);
    expect(okCtx.countFillStyle(palette.green)).toBeGreaterThan(0);
    expect(okCtx.strokeStyleValues).not.toContain(palette.red);
    // An explicit accent cue overrides the state colour.
    const accentCtx = loadSeriesBlockAt(server, { state: 'ok', accent: 'blue', label: '' }, 3);
    expect(accentCtx.strokeStyleValues).toContain(palette.blue);
    // Boot progresses with the cue clock: unlit at t=0 (plus the load
    // draw), five of six dim LEDs lit at t=3 of the 4 s block.
    const bootStartCtx = loadSeriesBlockAt(server, { state: 'boot', accent: '', label: '' }, 0);
    expect(bootStartCtx.countFillStyle(palette.dim)).toBe(0);
    const bootLateCtx = loadSeriesBlockAt(server, { state: 'boot', accent: '', label: '' }, 3);
    expect(bootLateCtx.countFillStyle(palette.dim)).toBe(5);
  });

  it('draws chip, gear, db and stream from their cue variables', () => {
    const { palette } = loadSeriesLibs();
    const blocks = discoverSeriesBlocks();

    const chip = seriesBlockByStem(blocks, 'chip');
    const filledCtx = loadSeriesBlockAt(
      chip,
      { label: 'Django', tone: 'bad', filled: true, width: 300, height: 120, x: 600, y: 390 },
      3,
    );
    expect(filledCtx.texts).toContain('Django');
    // Filled: the panel itself fills with the tone and the word sits in
    // band ink on top; plain: panel fill, tone-coloured word.
    expect(filledCtx.countFillStyle(palette.red)).toBeGreaterThan(0);
    expect(filledCtx.countFillStyle(palette.band)).toBeGreaterThan(0);
    expect(filledCtx.translatedTo(600, 390)).toBe(true);
    const plainCtx = loadSeriesBlockAt(
      chip,
      { label: 'Rust', tone: 'bad', filled: false, width: 360, height: 152, x: 540, y: 435 },
      3,
    );
    expect(plainCtx.countFillStyle(palette.panel)).toBeGreaterThan(0);
    expect(plainCtx.countFillStyle(palette.band)).toBe(0);

    const gear = seriesBlockByStem(blocks, 'gear');
    const gearCtx = loadSeriesBlockAt(
      gear,
      { tone: 'ok', radius: 95, speed_pct: 200, label: 'CPU', x: 450, y: 380 },
      3,
    );
    expect(gearCtx.texts).toContain('CPU');
    expect(gearCtx.arcCalls.some(([, , r]) => r === 95)).toBe(true);
    expect(gearCtx.rotations.some((angle) => Math.abs(angle - 14.4) < 0.01)).toBe(true);
    expect(gearCtx.translatedTo(450, 380)).toBe(true);
    expect(gearCtx.fillStyleValues).toContain(palette.green);

    const db = seriesBlockByStem(blocks, 'db');
    const emptyDbCtx = loadSeriesBlockAt(
      db,
      { tone: 'ok', fill_pct: 0, label: '', scale_pct: 95, x: 470, y: 480 },
      3,
    );
    expect(emptyDbCtx.countOf('fillRect')).toBe(0);
    const dbCtx = loadSeriesBlockAt(
      db,
      { tone: 'ok', fill_pct: 35, label: 'SQLite', scale_pct: 95, x: 470, y: 480 },
      3,
    );
    expect(dbCtx.countOf('fillRect')).toBeGreaterThan(0);
    expect(dbCtx.texts).toContain('SQLite');
    expect(dbCtx.translatedTo(470, 480)).toBe(true);

    const stream = seriesBlockByStem(blocks, 'stream');
    const streamCtx = loadSeriesBlockAt(
      stream,
      {
        from_label: 'Django',
        to_label: 'Postgres',
        tone: 'bad',
        speed_pct: 250,
        x: 500,
        y: 500,
      },
      3,
    );
    expect(streamCtx.texts).toContain('Django');
    expect(streamCtx.texts).toContain('Postgres');
    expect(streamCtx.strokeStyleValues).toContain(palette.red);
    expect(streamCtx.translatedTo(175, 500)).toBe(true);
    expect(streamCtx.translatedTo(825, 500)).toBe(true);
    const slowStreamCtx = loadSeriesBlockAt(
      stream,
      { from_label: 'A', to_label: 'B', tone: 'ok', speed_pct: 100, x: 540, y: 435 },
      1,
    );
    const fastStreamCtx = loadSeriesBlockAt(
      stream,
      { from_label: 'A', to_label: 'B', tone: 'ok', speed_pct: 400, x: 540, y: 435 },
      1,
    );
    expect(fastStreamCtx.arcCalls.length).toBeGreaterThan(slowStreamCtx.arcCalls.length);
  });

  it('draws counter, spark, browser, bar-compare and paper-sheet from their cue variables', () => {
    const { palette } = loadSeriesLibs();
    const blocks = discoverSeriesBlocks();

    const counter = seriesBlockByStem(blocks, 'counter');
    const counterCtx = loadSeriesBlockAt(
      counter,
      {
        value: '61',
        unit: 'KB',
        fa_label: 'کیلوبایت',
        tone: 'bad',
        x: 600,
        y: 500,
      },
      3,
    );
    expect(counterCtx.texts.join('')).toContain('61');
    expect(counterCtx.texts).toContain('KB');
    expect(counterCtx.texts).toContain('کیلوبایت');
    expect(counterCtx.fillStyleValues).toContain(palette.red);
    expect(counterCtx.translateCalls.some(([tx]) => tx === 600)).toBe(true);

    const spark = seriesBlockByStem(blocks, 'spark');
    const sparkCtx = loadSeriesBlockAt(
      spark,
      { value: '1400', tone: 'brand', count: 4, x: 620, y: 600 },
      3,
    );
    expect(sparkCtx.texts.join('')).toContain('1400');
    expect(sparkCtx.arcCalls.length).toBe(4);
    expect(sparkCtx.fillStyleValues).toContain(palette.ember);

    const browser = seriesBlockByStem(blocks, 'browser');
    const browserCtx = loadSeriesBlockAt(
      browser,
      {
        url: 'studio.example/series',
        tone: 'brand',
        width: 600,
        height: 300,
        x: 100,
        y: 250,
      },
      3,
    );
    expect(browserCtx.texts).toContain('studio.example/series');
    expect(browserCtx.strokeStyleValues).toContain(palette.ember);
    expect(browserCtx.roundRectCalls).toContainEqual([100, 250, 600, 300]);
    expect(browserCtx.translatedTo(400, 400)).toBe(true);

    const barCompare = seriesBlockByStem(blocks, 'bar-compare');
    const barCtx = loadSeriesBlockAt(
      barCompare,
      {
        old_value: 280,
        old_unit: 'ms',
        old_tone: 'dim',
        new_value: 700,
        new_unit: 'ms',
        new_tone: 'ok',
        scale_max: 700,
        x: 470,
        y: 430,
      },
      3,
    );
    expect(barCtx.texts.join('')).toContain('280');
    expect(barCtx.texts.join('')).toContain('700');
    expect(barCtx.texts).toContain('ms');
    expect(barCtx.fillRectCalls.some(([, , w]) => w === 888)).toBe(true);
    expect(barCtx.translatedTo(-70, 30)).toBe(true);

    const paperSheet = seriesBlockByStem(blocks, 'paper-sheet');
    const singleCtx = loadSeriesBlockAt(
      paperSheet,
      {
        value: '61',
        unit: 'KB',
        fa_label: 'کیلوبایت',
        value2: '99',
        unit2: 'GB',
        fa_label2: 'رم',
        two_column: false,
        x: 470,
        y: 830,
      },
      3,
    );
    expect(singleCtx.texts.join('')).toContain('61');
    expect(singleCtx.texts.join('')).not.toContain('99');
    expect(singleCtx.translatedTo(-70, -70)).toBe(true);
    const pairCtx = loadSeriesBlockAt(
      paperSheet,
      {
        value: '61',
        unit: 'KB',
        fa_label: 'کیلوبایت',
        value2: '99',
        unit2: 'GB',
        fa_label2: 'رم',
        two_column: true,
        x: 540,
        y: 900,
      },
      3,
    );
    expect(pairCtx.texts.join('')).toContain('99');
  });

  it('draws the fix-round prop blocks from their cue variables at their placement', () => {
    const { palette } = loadSeriesLibs();
    const blocks = discoverSeriesBlocks();

    const check = seriesBlockByStem(blocks, 'check');
    const tickCtx = loadSeriesBlockAt(
      check,
      { x: 430, y: 330, radius: 84, tone: 'blue', progress_pct: 100 },
      3,
    );
    expect(tickCtx.arcCalls).toContainEqual([430, 330, 84]);
    expect(tickCtx.countOf('lineTo')).toBeGreaterThan(0);
    const bareCtx = loadSeriesBlockAt(
      check,
      { x: 430, y: 330, radius: 84, tone: 'blue', progress_pct: 0 },
      3,
    );
    expect(bareCtx.countOf('lineTo')).toBe(0);

    const cross = seriesBlockByStem(blocks, 'cross');
    const crossCtx = loadSeriesBlockAt(
      cross,
      { x: 640, y: 500, radius: 70, tone: 'bad', stroke: 14 },
      3,
    );
    expect(crossCtx.translatedTo(640, 500)).toBe(true);
    expect(crossCtx.strokeStyleValues).toContain(palette.red);
    expect(crossCtx.countOf('lineTo')).toBeGreaterThan(0);

    const user = seriesBlockByStem(blocks, 'user');
    const userCtx = loadSeriesBlockAt(user, { x: 640, y: 330, radius: 68, tone: 'ok' }, 3);
    expect(userCtx.arcCalls.some(([arcX, , r]) => arcX === 640 && r === 34)).toBe(true);
    expect(userCtx.fillStyleValues).toContain(palette.green);

    const magnifier = seriesBlockByStem(blocks, 'magnifier');
    const magnifierCtx = loadSeriesBlockAt(
      magnifier,
      { x: 620, y: 520, radius: 78, tone: 'brand', angle_deg: 25 },
      3,
    );
    expect(magnifierCtx.arcCalls).toContainEqual([620, 520, 78 * 0.9]);
    expect(magnifierCtx.strokeStyleValues).toContain(palette.ember);

    const pageGlyph = seriesBlockByStem(blocks, 'page-glyph');
    const pageCtx = loadSeriesBlockAt(
      pageGlyph,
      { x: 360, y: 240, width: 260, height: 330, tone: 'ok' },
      3,
    );
    expect(pageCtx.moveToCalls).toContainEqual([360, 240]);
    expect(pageCtx.countOf('fillRect')).toBeGreaterThan(0);
    expect(pageCtx.strokeStyleValues).toContain(palette.green);

    const flow = seriesBlockByStem(blocks, 'flow');
    const flowCtx = loadSeriesBlockAt(
      flow,
      {
        x: 180,
        y: 300,
        x2: 900,
        y2: 600,
        tone: 'bad',
        speed_pct: 250,
        travel: 24,
        dot_radius: 9,
      },
      3,
    );
    expect(flowCtx.arcCalls.length).toBeGreaterThan(0);
    expect(
      flowCtx.arcCalls.some(([arcX, arcY]) => arcX > 180 && arcX < 900 && arcY > 300 && arcY < 600),
    ).toBe(true);
    expect(flowCtx.countFillStyle(palette.red)).toBeGreaterThan(0);

    const panel = seriesBlockByStem(blocks, 'panel');
    const panelCtx = loadSeriesBlockAt(
      panel,
      { x: 180, y: 300, width: 720, height: 320, corner: 36, tone: 'brand', shadow: true },
      3,
    );
    expect(panelCtx.roundRectCalls).toContainEqual([180, 300, 720, 320]);
    expect(panelCtx.strokeStyleValues).toContain(palette.ember);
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
