import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { captionLineToHtml, captionLinesToHtml } from '../../text/src/index.js';
import { parse as parseYaml } from '../../text/node_modules/yaml/dist/index.js';

/**
 * Contract and golden tests for the series band caption block and the
 * series engine library (task P5.06): `blocks/captions/band/` must pass
 * `hyperframes lint` with no errors, its eight reel-15 caption groups
 * must render to the golden stills in `tests/golden/band-captions/` at
 * PSNR at least 45 dB (browser path, `plan/testing.md` section 3), the
 * shipped mount script must apply the `on_paper` ink mode and the
 * wrapper `captionLinesToHtml` markup at hook size through native
 * variables, and `blocks/series/_lib/engine.js` must keep the exact
 * series palette and deterministic helper values ported from the
 * Studio stage engine, reading generator-shaped timeline data and
 * throwing coded `CR-E6104` lookup failures. The `@real` parity suite against the reel 15
 * variant B final lives in `tests/band-captions.real.test.ts`.
 * Regenerate goldens with `CUTWRIGHT_UPDATE_GOLDEN=1` on the test command.
 */

/** Repository root, from `packages/render/test/`. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The shipped band caption block folder. */
const BLOCK_DIR = join(REPO_ROOT, 'blocks', 'captions', 'band');
/** The series engine library ported by this task. */
const LIB_FILE = join(REPO_ROOT, 'blocks', 'series', '_lib', 'engine.js');
/** Golden stills for this suite. */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'band-captions');
/** Golden id of the ink-on-paper still captured through the mount script. */
const PAPER_GOLDEN_ID = 'paper-mount';
/**
 * Golden id of the two-line mount still: `captionLinesToHtml` output
 * plus `hook: true` through the mount script, the wrapper shape a
 * mounted cue actually receives (the unwrapped clips cannot see the
 * wrapper-offset regression this golden pins).
 */
const MULTILINE_HOOK_GOLDEN_ID = 'multiline-hook-mount';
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
/** The block's pinned Vazirmatn ExtraBold copy (scripts/fonts.json). */
const FONT_FILE = join(BLOCK_DIR, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf');
/** Browser-path golden floor from `plan/testing.md` section 3. */
const MIN_GOLDEN_PSNR_DB = 45;
/** Golden still ceiling from `plan/testing.md` section 3. */
const MAX_GOLDEN_BYTES = 200_000;
/**
 * The one upstream lint warning a single-file static caption block
 * cannot avoid without a sub-composition mount (see the story suite).
 */
const ALLOWED_LINT_WARNING_CODES: ReadonlySet<string> = new Set([
  'nested_structure_needs_subcomposition',
]);

/**
 * One reel 15 caption group as the golden harness renders it. The eight
 * groups are copied from the reel 15 stage `data.js` captions (variant
 * B cut): three hook lines at frames 16, 48, and 100, four plain lines,
 * and the brand-highlighted Latin line at frame 2888.
 */
interface GoldenCase {
  /** Golden file name stem; also the clip id stem. */
  id: string;
  /** Caption text in logical order. */
  text: string;
  /** Highlighted phrase inside the text, when the group sets one. */
  highlight?: string;
  /** Highlight tone (bad, safe, blue, brand), when highlighted. */
  highlightTone?: string;
  /** Hook size (84 px instead of 66 px), as in the Studio groups. */
  hook?: boolean;
}

/** The eight reel 15 groups pinned by this suite, in frame order. */
const GOLDEN_CASES: readonly GoldenCase[] = [
  { id: 'reel15-hook-plain', text: 'سایتم قبلا ثانیه‌ای', hook: true },
  {
    id: 'reel15-hook-bad',
    text: '۷۰ تا صفحه جواب',
    highlight: '۷۰ تا',
    highlightTone: 'bad',
    hook: true,
  },
  {
    id: 'reel15-hook-safe',
    text: 'می‌داد الان ۱۴۰۰ تا',
    highlight: '۱۴۰۰ تا',
    highlightTone: 'safe',
    hook: true,
  },
  { id: 'reel15-plain-server', text: 'سایتم روی سرور' },
  {
    id: 'reel15-blue',
    text: 'ارزونه با یه هسته',
    highlight: 'یه هسته',
    highlightTone: 'blue',
  },
  { id: 'reel15-plain-only', text: 'و فقط من' },
  { id: 'reel15-plain-changed', text: 'کدشو عوض کردم' },
  {
    id: 'reel15-brand-latin',
    text: 'داخل سایتم نوشتم کلمه‌ی speed',
    highlight: 'speed',
    highlightTone: 'brand',
  },
];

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
 * Narrows an unknown value to a string.
 *
 * @param value - Value to narrow.
 * @param what - Description for the error message.
 * @returns The string.
 * @throws When the value is not a string.
 */
function asString(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected ${what} to be a string.`);
  }
  return value;
}

/**
 * Runs the pinned HyperFrames CLI with the CPU software browser (one
 * worker, no GPU, no network), as in the story caption suite.
 *
 * @param args - CLI arguments after the binary.
 * @param timeoutMs - Hard timeout for the child process.
 * @returns Exit status and captured output.
 */
function runHyperframes(
  args: readonly string[],
  timeoutMs: number,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [HYPERFRAMES_BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PRODUCER_DISABLE_GPU: '1' },
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Average PSNR in dB between two PNG stills, from the ffmpeg `psnr`
 * filter summary (`average:` value; `inf` when identical).
 *
 * @param first - First still path.
 * @param second - Second still path.
 * @returns The average PSNR.
 * @throws When ffmpeg cannot compare the stills.
 */
function psnrAverageDb(first: string, second: string): number {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      first,
      '-i',
      second,
      '-filter_complex',
      '[0:v][1:v]psnr',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  let average: string | undefined;
  for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
    average = match[1];
  }
  if (average === undefined) {
    throw new Error(`ffmpeg psnr produced no summary for ${first} vs ${second}:\n${output}`);
  }
  return average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
}

/** Scratch folders for the batch composition and its stills. */
let scratchRoot: string | undefined;
/** Rendered still per golden case id, filled by `beforeAll`. */
let renderedStills: Map<string, string> | undefined;

/**
 * Builds the batch composition from the shipped block files (one
 * one-second clip per golden case, hook cases carrying the `band-hook`
 * wrapper class the mount script sets from the `hook` variable) and
 * captures one still per case in a single snapshot run.
 *
 * @returns The rendered still per case id, plus the paper mount still.
 * @throws When the block, its markers, or the font are missing.
 */
function captureGoldenStills(): Map<string, string> {
  if (!existsSync(FONT_FILE)) {
    throw new Error(
      'Vazirmatn-ExtraBold.ttf is missing from blocks/captions/band/assets/fonts; ' +
        'restore the pinned file from scripts/fonts.json before making caption goldens.',
    );
  }
  const shipped = readFileSync(join(BLOCK_DIR, 'index.html'), 'utf8');
  const startMarker = '<!-- caption-clips:start -->';
  const endMarker = '<!-- caption-clips:end -->';
  const startIndex = shipped.indexOf(startMarker);
  const endIndex = shipped.indexOf(endMarker);
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    throw new Error(
      'blocks/captions/band/index.html must hold caption-clips:start/end markers for the golden harness.',
    );
  }

  scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-band-captions-'));
  const projectDir = join(scratchRoot, 'project');
  const projectBlockDir = join(projectDir, 'blocks', 'captions', 'band');
  mkdirSync(projectBlockDir, { recursive: true });
  symlinkSync(join(BLOCK_DIR, 'assets'), join(projectBlockDir, 'assets'), 'dir');

  const clips = GOLDEN_CASES.map((goldenCase, index) => {
    const highlightSpans =
      goldenCase.highlight === undefined
        ? []
        : [
            {
              start: goldenCase.text.indexOf(goldenCase.highlight),
              end: goldenCase.text.indexOf(goldenCase.highlight) + goldenCase.highlight.length,
              ...(goldenCase.highlightTone === undefined ? {} : { tone: goldenCase.highlightTone }),
            },
          ];
    const lineHtml = captionLineToHtml(goldenCase.text, highlightSpans);
    const wrapperClass = goldenCase.hook === true ? ' band-hook' : '';
    return (
      `<div id="caption-${goldenCase.id}" class="clip caption-clip${wrapperClass}" ` +
      `data-start="${String(index)}" data-duration="1" data-track-index="0">${lineHtml}</div>`
    );
  }).join('\n');
  const patched =
    shipped.slice(0, startIndex + startMarker.length) +
    '\n' +
    clips +
    '\n' +
    shipped.slice(endIndex);
  const batchHtml = patched.replaceAll(
    'data-duration="2"',
    `data-duration="${String(GOLDEN_CASES.length)}"`,
  );
  writeFileSync(join(projectBlockDir, 'index.html'), batchHtml);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectBlockDir, 'style.css'));

  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="golden-root" data-composition-id="golden-root" data-start="0" data-duration="${String(GOLDEN_CASES.length)}" data-width="1080" data-height="1920" data-no-timeline>\n` +
    `<div id="captions-host" class="clip" data-start="0" data-duration="${String(GOLDEN_CASES.length)}" data-track-index="0" ` +
    'data-composition-id="captions-band" data-composition-src="blocks/captions/band/index.html" data-no-timeline></div>\n' +
    '</div>\n</body>\n</html>\n';
  writeFileSync(join(projectDir, 'index.html'), rootHtml);

  const outDir = join(scratchRoot, 'stills');
  const times = Array.from(GOLDEN_CASES.keys(), (index) => `${String(index)}.5`).join(',');
  const run = runHyperframes(
    [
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
    600_000,
  );
  if (run.status !== 0) {
    throw new Error(
      `hyperframes snapshot failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
  const stills = new Map<string, string>();
  for (const [index, goldenCase] of GOLDEN_CASES.entries()) {
    const stillPath = join(outDir, `at-${String(index)}.5s.png`);
    if (!existsSync(stillPath)) {
      throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
    }
    stills.set(goldenCase.id, stillPath);
  }
  stills.set(PAPER_GOLDEN_ID, capturePaperStill());
  stills.set(MULTILINE_HOOK_GOLDEN_ID, captureMultilineHookStill());
  return stills;
}

/**
 * Captures the two-line hook golden through the shipped mount path: a
 * copy of the block composition whose native variables carry two
 * `captionLinesToHtml` lines (the brand-highlighted reel 15 line split
 * into its two spoken lines) with `hook: true`, served by a
 * `getVariables()` stub installed before the block's own mount script
 * runs. The shipped script itself must insert the wrapper markup and
 * switch the root to hook size; without the static-wrapper CSS the
 * wrapper anchors at double the caption centre and the still is blank.
 *
 * @returns The rendered still path.
 * @throws When the scratch project or the snapshot fails.
 */
function captureMultilineHookStill(): string {
  if (scratchRoot === undefined) {
    throw new Error('Multiline hook capture ran before the scratch folder was created.');
  }
  const linesHtml = captionLinesToHtml([
    { text: 'داخل سایتم نوشتم' },
    { text: 'کلمه‌ی speed', highlights: [{ text: 'speed', tone: 'brand' }] },
  ]);
  const shipped = readFileSync(join(BLOCK_DIR, 'index.html'), 'utf8');
  const mainClose = shipped.indexOf('</main>');
  if (mainClose < 0) {
    throw new Error('blocks/captions/band/index.html has no </main> for the variables script.');
  }
  const varsScript =
    `<script>window.__hyperframes = Object.assign(window.__hyperframes || {}, { ` +
    `getVariables: () => ({ lines_html: ${JSON.stringify(linesHtml).replaceAll('<', String.raw`\u003c`)}` +
    `, hook: true, on_paper: false }) });</script>\n`;
  const patched =
    shipped.slice(0, mainClose + '</main>'.length) +
    varsScript +
    shipped.slice(mainClose + '</main>'.length);

  const projectDir = join(scratchRoot, 'multiline-hook-project');
  mkdirSync(join(projectDir, 'assets'), { recursive: true });
  symlinkSync(join(BLOCK_DIR, 'assets', 'fonts'), join(projectDir, 'assets', 'fonts'), 'dir');
  writeFileSync(join(projectDir, 'index.html'), patched);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectDir, 'style.css'));

  const outDir = join(scratchRoot, 'multiline-hook-stills');
  const run = runHyperframes(
    [
      'snapshot',
      projectDir,
      '--at',
      '0.5',
      '--no-end',
      '--keep',
      '-o',
      outDir,
      '--no-browser-gpu',
      '--json',
    ],
    600_000,
  );
  if (run.status !== 0) {
    throw new Error(
      `hyperframes multiline hook snapshot failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
  const stillPath = join(outDir, 'at-0.5s.png');
  if (!existsSync(stillPath)) {
    throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
  }
  return stillPath;
}

/**
 * Captures the ink-on-paper golden through the shipped mount path: a
 * copy of the block composition whose native variables carry the
 * bad-highlight line with `on_paper: true`, served by a `getVariables()`
 * stub installed before the block's own mount script runs. The shipped
 * script itself must read the variables and switch the root to ink
 * mode; nothing in the harness touches the host directly.
 *
 * @returns The rendered still path.
 * @throws When the scratch project or the snapshot fails.
 */
function capturePaperStill(): string {
  if (scratchRoot === undefined) {
    throw new Error('Paper capture ran before the scratch folder was created.');
  }
  const caseData = GOLDEN_CASES[1];
  if (caseData?.highlight === undefined) {
    throw new Error('Paper case needs the bad-highlight golden case.');
  }
  const start = caseData.text.indexOf(caseData.highlight);
  const linesHtml = captionLineToHtml(caseData.text, [
    { start, end: start + caseData.highlight.length, tone: 'bad' },
  ]);
  const shipped = readFileSync(join(BLOCK_DIR, 'index.html'), 'utf8');
  const mainClose = shipped.indexOf('</main>');
  if (mainClose < 0) {
    throw new Error('blocks/captions/band/index.html has no </main> for the variables script.');
  }
  const varsScript =
    `<script>window.__hyperframes = Object.assign(window.__hyperframes || {}, { ` +
    `getVariables: () => ({ lines_html: ${JSON.stringify(linesHtml).replaceAll('<', String.raw`\u003c`)}` +
    `, hook: false, on_paper: true }) });</script>\n`;
  const patched =
    shipped.slice(0, mainClose + '</main>'.length) +
    varsScript +
    shipped.slice(mainClose + '</main>'.length);

  const projectDir = join(scratchRoot, 'paper-project');
  mkdirSync(join(projectDir, 'assets'), { recursive: true });
  symlinkSync(join(BLOCK_DIR, 'assets', 'fonts'), join(projectDir, 'assets', 'fonts'), 'dir');
  writeFileSync(join(projectDir, 'index.html'), patched);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectDir, 'style.css'));

  const outDir = join(scratchRoot, 'paper-stills');
  const run = runHyperframes(
    [
      'snapshot',
      projectDir,
      '--at',
      '0.5',
      '--no-end',
      '--keep',
      '-o',
      outDir,
      '--no-browser-gpu',
      '--json',
    ],
    600_000,
  );
  if (run.status !== 0) {
    throw new Error(
      `hyperframes paper snapshot failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
  const stillPath = join(outDir, 'at-0.5s.png');
  if (!existsSync(stillPath)) {
    throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
  }
  return stillPath;
}

/**
 * Asserts one rendered still matches its golden still at the browser
 * PSNR floor, regenerating the golden first when update mode is on.
 *
 * @param caseId - Golden file name stem.
 * @param rendered - Rendered still path.
 * @param update - Whether to copy the render over the golden first.
 */
function expectStillMatchesGolden(caseId: string, rendered: string, update: boolean): void {
  const golden = join(GOLDEN_DIR, `${caseId}.png`);
  if (update) {
    copyFileSync(rendered, golden);
  }
  expect(existsSync(golden), `missing golden still for ${caseId}`).toBe(true);
  const goldenBytes = statSync(golden).size;
  expect(goldenBytes, `golden ${caseId} size`).toBeLessThan(MAX_GOLDEN_BYTES);
  expect(goldenBytes).toBeGreaterThan(0);
  const psnr = psnrAverageDb(rendered, golden);
  expect(psnr, `golden ${caseId} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
}

/**
 * Whether this run should regenerate goldens instead of comparing them.
 *
 * @returns True when CUTWRIGHT_UPDATE_GOLDEN=1 or --update-golden was passed.
 */
function updateGoldensRequested(): boolean {
  return process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

/**
 * One series engine segment in the generator shape the library
 * lookups read (`LayerDataDocument` segments, plus the runtime
 * segment's optional `lineId` grouping jump-cut pieces of one line).
 */
interface LibSegment {
  /** Segment id referenced by words and cues, such as `L04`. */
  id: string;
  /** First frame of the segment, inclusive. */
  startFrame: number;
  /** First frame after the segment, exclusive. */
  endFrame: number;
  /** Spoken line the segment belongs to, when the caller tracks lines. */
  lineId?: string;
}

/**
 * One aligned word in the generator/runtime shape (`CutwrightWord`):
 * frames, not seconds.
 */
interface LibWord {
  /** Segment the word was spoken in, such as `L01`. */
  segmentId: string;
  /** Word text exactly as aligned. */
  text: string;
  /** First frame of the word, inclusive. */
  startFrame: number;
  /** First frame after the word, exclusive. */
  endFrame: number;
}

/**
 * The coded error a failed library lookup throws: a plain `Error`
 * carrying the registered `CR-E6104` finding shape, the same record
 * the `@cutwright/graphics` runtime bundle throws (no imports needed).
 */
interface CodedLookupError extends Error {
  /** Registered finding code, always `CR-E6104` for a failed lookup. */
  code: string;
  /** Finding-shaped record a host can render like any finding. */
  finding: {
    /** Registered finding code. */
    code: string;
    /** Always `error`: a thrown lookup stops the draw. */
    severity: string;
    /** What was looked up and not found. */
    message: string;
    /** The exact fix. */
    hint: string;
    /** Generated docs page for the code. */
    docs: string;
  };
}

/**
 * The subset of the series library this suite loads and pins. The
 * library is plain browser JavaScript (`window.SeriesLib`); the suite
 * runs it in a `vm` context with a fake `window`, so helpers are
 * asserted through the same object a block receives in the browser.
 */
interface SeriesLib {
  /** The exact series palette (`C` in the Studio engine). */
  C: Record<string, string>;
  /** Timeline band height in output pixels. */
  BAND_H: number;
  /** Band scene zone rectangle in scene pixels. */
  ZONE: { x0: number; y0: number; x1: number; y1: number };
  /** Clamps a value into a range. */
  clamp: (x: number, a?: number, b?: number) => number;
  /** Linear interpolation between two values. */
  lerp: (a: number, b: number, t: number) => number;
  /** Cubic ease-out over 0 to 1. */
  easeOutCubic: (t: number) => number;
  /** Critically damped 0 to 1 settle that reaches 1 at `dur` frames. */
  damp: (f: number, start: number, dur?: number) => number;
  /** Appear envelope: opacity and scale from frame `start`. */
  appear: (f: number, start: number, dur?: number) => { a: number; s: number };
  /** Leave envelope: 1 until `start`, then down to 0. */
  leave: (f: number, start: number, dur?: number) => number;
  /** Slam envelope: a hit that lands with no overshoot. */
  slam: (f: number, start: number, dur?: number, from?: number) => { a: number; s: number };
  /** Deterministic value noise in -1 to 1. */
  noise: (n: number, seed?: number) => number;
  /** Mixes two hex colours into an `rgb()` string. */
  mix: (hexA: string, hexB: string, t: number) => string;
  /** Builds an `rgba()` string from a hex colour and alpha. */
  rgba: (hex: string, a: number) => string;
  /** Music kick strength at a frame from measured `[frame, strength]` kicks. */
  kick: (f: number, kicks: readonly (readonly [number, number])[]) => number;
  /** Finds the segment holding a frame (the last segment past the end). */
  segAt: (segments: readonly LibSegment[], f: number) => LibSegment;
  /** Camera state at a frame: fractional frames floor, range clamps. */
  camAt: (camera: readonly { layout?: string }[], f: number) => { layout?: string };
  /** Word frame lookup: start frame of the n-th word, throws when absent. */
  W: (words: readonly LibWord[], seg: string, w: string, n?: number, end?: boolean) => number;
  /** Band push scale at a frame: grows per line run, capped. */
  pushAt: (segments: readonly LibSegment[], f: number, fps?: number) => number;
}

/**
 * Loads `blocks/series/_lib/engine.js` into a fresh `vm` context whose
 * only global is a fake `window`, and returns its `SeriesLib` object.
 *
 * @returns The loaded library surface.
 * @throws When the file is missing or sets no `window.SeriesLib`.
 */
function loadSeriesLib(): SeriesLib {
  const source = readFileSync(LIB_FILE, 'utf8');
  const fakeWindow: Record<string, unknown> = {};
  const context = vm.createContext({ window: fakeWindow });
  vm.runInContext(source, context, { filename: LIB_FILE });
  const lib = fakeWindow.SeriesLib;
  if (typeof lib !== 'object' || lib === null) {
    throw new Error('blocks/series/_lib/engine.js set no window.SeriesLib.');
  }
  return lib as SeriesLib;
}

describe('series band caption block', () => {
  beforeAll(() => {
    renderedStills = captureGoldenStills();
  }, 900_000);

  afterAll(() => {
    if (scratchRoot !== undefined) {
      rmSync(scratchRoot, { recursive: true, force: true });
      scratchRoot = undefined;
    }
  });

  it('passes hyperframes lint with no errors', () => {
    const run = runHyperframes(['lint', '--json', BLOCK_DIR], 180_000);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const report = asRecord(parseYaml(run.stdout) as unknown, 'hyperframes lint report');
    expect(report.ok).toBe(true);
    expect(report.errorCount).toBe(0);
    const findings = report.findings;
    if (!Array.isArray(findings)) {
      throw new Error('Expected hyperframes lint to return a findings list.');
    }
    for (const finding of findings) {
      const record = asRecord(finding, 'hyperframes lint finding');
      const code = asString(record.code, 'lint finding code');
      expect(record.severity, `lint finding ${code}`).toBe('warning');
      expect(ALLOWED_LINT_WARNING_CODES.has(code), `unexpected lint finding ${code}`).toBe(true);
    }
  }, 240_000);

  it('renders every reel 15 caption group to its golden still', () => {
    if (renderedStills === undefined) {
      throw new Error('Golden stills were not captured.');
    }
    const update = updateGoldensRequested();
    mkdirSync(GOLDEN_DIR, { recursive: true });
    for (const goldenCase of GOLDEN_CASES) {
      const rendered = renderedStills.get(goldenCase.id);
      if (rendered === undefined) {
        throw new Error(`No captured still for ${goldenCase.id}.`);
      }
      expectStillMatchesGolden(goldenCase.id, rendered, update);
    }
    const paperRendered = renderedStills.get(PAPER_GOLDEN_ID);
    if (paperRendered === undefined) {
      throw new Error('No captured paper still.');
    }
    expectStillMatchesGolden(PAPER_GOLDEN_ID, paperRendered, update);
    const multilineHookRendered = renderedStills.get(MULTILINE_HOOK_GOLDEN_ID);
    if (multilineHookRendered === undefined) {
      throw new Error('No captured multiline hook still.');
    }
    expectStillMatchesGolden(MULTILINE_HOOK_GOLDEN_ID, multilineHookRendered, update);
  }, 300_000);
});

describe('series engine library (blocks/series/_lib)', () => {
  it('keeps the exact series palette and caption highlight swatches', () => {
    const lib = loadSeriesLib();
    expect(lib.C.band).toBe('#0E0E11');
    expect(lib.C.band2).toBe('#14141A');
    expect(lib.C.capBad).toBe('#FF6B6B');
    expect(lib.C.capSafe).toBe('#34D399');
    expect(lib.C.capBlue).toBe('#5BA8FF');
    expect(lib.C.capBrand).toBe('#FF8A4C');
    expect(lib.BAND_H).toBe(760);
    expect(lib.ZONE).toEqual({ x0: 60, y0: 190, x1: 1020, y1: 680 });
    // The band block stylesheet must carry the same swatches, so the DOM
    // captions and canvas props drawn from the library never drift apart.
    const css = readFileSync(join(BLOCK_DIR, 'style.css'), 'utf8').toLowerCase();
    for (const highlightSwatch of [lib.C.capBad, lib.C.capSafe, lib.C.capBlue, lib.C.capBrand]) {
      const swatchText = highlightSwatch ?? '';
      expect(css, `band style.css carries ${swatchText}`).toContain(swatchText.toLowerCase());
    }
    // Latin runs render in Geist 700 (the Studio stage pairing), so the
    // stylesheet must load the block's pinned Geist copy, not fall back.
    expect(css, 'band style.css loads the pinned Geist 700 font').toContain(
      'geist-sans-latin-700-normal.woff2',
    );
    // No nondeterministic or network API may enter the library or block.
    const libSource = readFileSync(LIB_FILE, 'utf8');
    for (const banned of [
      'Math.random',
      'Date.now',
      'new Date',
      'fetch(',
      'setTimeout',
      'setInterval',
    ]) {
      expect(libSource, `engine.js must not use ${banned}`).not.toContain(banned);
    }
  });

  it('pins timing helper values at their edges', () => {
    const lib = loadSeriesLib();
    expect(lib.clamp(2)).toBe(1);
    expect(lib.clamp(-1)).toBe(0);
    expect(lib.lerp(10, 20, 0.25)).toBe(12.5);
    expect(lib.easeOutCubic(0)).toBe(0);
    expect(lib.easeOutCubic(1)).toBe(1);
    expect(lib.damp(0, 0)).toBe(0);
    expect(lib.damp(12, 0, 12)).toBe(1);
    expect(lib.appear(0, 10)).toEqual({ a: 0, s: 0.9 });
    expect(lib.appear(17, 10, 7)).toEqual({ a: 1, s: 1 });
    expect(lib.leave(9, 10)).toBe(1);
    expect(lib.leave(18, 10, 8)).toBe(0);
    expect(lib.slam(9, 10).a).toBe(0);
    expect(lib.slam(14, 10, 5).s).toBeCloseTo(1.0028, 4);
    expect(lib.slam(15, 10, 5)).toEqual({ a: 1, s: 1 });
    expect(lib.noise(3, 1)).toBe(lib.noise(3, 1));
    expect(Math.abs(lib.noise(7, 2))).toBeLessThanOrEqual(1);
    expect(lib.mix('#000000', '#FFFFFF', 0)).toBe('rgb(0,0,0)');
    expect(lib.mix('#000000', '#FFFFFF', 1)).toBe('rgb(255,255,255)');
    expect(lib.rgba('#FF6B6B', 0.5)).toBe('rgba(255,107,107,0.5)');
  });

  it('pins kick decay, word lookup, and the per-line band push', () => {
    const lib = loadSeriesLib();
    const kicks: readonly (readonly [number, number])[] = [[100, 1]];
    expect(lib.kick(100, kicks)).toBe(1);
    expect(lib.kick(99, kicks)).toBe(0);
    expect(lib.kick(200, kicks)).toBe(0);
    expect(lib.kick(103, kicks)).toBeLessThan(1);

    // Generator-shaped segments (`LayerDataDocument`): frames under
    // startFrame/endFrame. The runtime lineId groups the L01 jump-cut
    // pieces, so the push run starts at frame 0 for both; L02 carries
    // no lineId and is its own line, restarting the push.
    const segments: LibSegment[] = [
      { id: 'L01', startFrame: 0, endFrame: 100, lineId: 'L01' },
      { id: 'L01b', startFrame: 100, endFrame: 200, lineId: 'L01' },
      { id: 'L02', startFrame: 200, endFrame: 300 },
    ];
    expect(lib.segAt(segments, 150).id).toBe('L01b');
    expect(lib.segAt(segments, 999).id).toBe('L02');
    // Push grows from the line run start, so a jump cut inside the line
    // (L01b) does not snap the band back; a new line restarts it.
    expect(lib.pushAt(segments, 0)).toBe(1);
    expect(lib.pushAt(segments, 150)).toBeGreaterThan(1);
    expect(lib.pushAt(segments, 200)).toBe(1);
    expect(lib.pushAt(segments, 10_000)).toBeLessThanOrEqual(1.04);
    // Bare LayerDataDocument segments (no lineId anywhere) each form
    // their own line: back-to-back L02 at frame 150 pushes from 100.
    const bareSegments: LibSegment[] = [
      { id: 'L01', startFrame: 0, endFrame: 100 },
      { id: 'L02', startFrame: 100, endFrame: 200 },
    ];
    expect(lib.pushAt(bareSegments, 150)).toBeCloseTo(1.0167, 4);

    // Camera lookups floor fractional frames like the runtime
    // cameraAtFrame (1.9 is frame 1, never rounded up to frame 2).
    const camera = [{ layout: 'F' }, { layout: 'S' }, { layout: 'P' }];
    expect(lib.camAt(camera, 0).layout).toBe('F');
    expect(lib.camAt(camera, 1.9).layout).toBe('S');
    expect(lib.camAt(camera, 500).layout).toBe('P');
    expect(lib.camAt(camera, -4).layout).toBe('F');

    // Generator-shaped words (`CutwrightWord`): frames already, under
    // segmentId/startFrame/endFrame, so no seconds conversion happens.
    const words: LibWord[] = [
      { segmentId: 'L01', text: 'سلام', startFrame: 15, endFrame: 24 },
      { segmentId: 'L01', text: 'سلام', startFrame: 45, endFrame: 57 },
    ];
    expect(lib.W(words, 'L01', 'سلام')).toBe(15);
    expect(lib.W(words, 'L01', 'سلام', 1, true)).toBe(57);
    // A missing word throws the coded CR-E6104 finding shape (quality
    // section 3 item 5), never a bare Error.
    let thrown: unknown;
    try {
      lib.W(words, 'L01', 'غایب');
    } catch (error) {
      thrown = error;
    }
    // The library ran in a vm realm, so its Error is that realm's:
    // pin the name and message instead of a host-realm instanceof.
    expect(thrown).toBeTypeOf('object');
    const coded = thrown as CodedLookupError;
    expect(coded.name).toBe('CutwrightRuntimeError');
    expect(coded.message).toBeTypeOf('string');
    expect(coded.code).toBe('CR-E6104');
    expect(coded.finding).toMatchObject({
      code: 'CR-E6104',
      severity: 'error',
      docs: 'docs/findings/CR-E6104.md',
    });
    expect(coded.message).toContain('غایب');
    expect(coded.message).toContain('L01');
    expect(coded.finding.message).toBe(coded.message);
    expect(coded.finding.hint).toContain('L01');
  });
});
