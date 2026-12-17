import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

import { afterAll, describe, expect, it } from 'vitest';

// `@cutwright/render` declares no workspace dependencies, so the corpus
// YAML parser and the DOM helpers are reached through `@cutwright/text`
// by relative path, exactly as `story-captions.test.ts` does.
import { captionLineToHtml, captionLinesToHtml } from '../../text/src/index.js';
import { parse as parseYaml } from '../../text/node_modules/yaml/dist/index.js';

/**
 * HyperFrames lint, manifest contract and golden still tests for the
 * five reel caption styles (task P5.05, feature F-41): `highlight`,
 * `karaoke-box`, `pop`, `bold-stack` and `minimal`. Each style is a
 * caption block under `blocks/captions/<style>/` that mounts caption
 * group lines built by `@cutwright/text` (`captionLinesToHtml` output as
 * the native `lines_html` variable), colours preset highlight tones
 * through colour variables, and advances word-level emphasis from the
 * `words_json` variable (word start and end times in seconds relative
 * to the cue start).
 *
 * Every valid Persian corpus line renders to a golden still per style
 * in `tests/golden/caption-styles/<style>/`, captured in one batch
 * snapshot per style (one one-second clip per corpus line, word times
 * spread evenly over the clip so the middle word is active at the
 * capture instant) and compared at PSNR at least 45 dB
 * (`plan/testing.md` section 3, browser path). Regenerate the goldens
 * with `CUTWRIGHT_UPDATE_GOLDEN=1` on the test command, and say why in
 * the ledger. One mounted still per style additionally captures the
 * shipped block unmodified through a host mount whose
 * `data-variable-values` carries `captionLinesToHtml` output plus
 * `words_json`, at an instant past the authored 2 second preview
 * duration, so the production mount path (not only the spliced batch
 * clips) is pinned by a golden.
 */

/**
 * Repository root, from `packages/render/test/`.
 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The five P5.05 caption styles and their composition ids.
 */
const CAPTION_STYLES: readonly { slug: string; compositionId: string }[] = [
  { slug: 'highlight', compositionId: 'captions-highlight' },
  { slug: 'karaoke-box', compositionId: 'captions-karaoke-box' },
  { slug: 'pop', compositionId: 'captions-pop' },
  { slug: 'bold-stack', compositionId: 'captions-bold-stack' },
  { slug: 'minimal', compositionId: 'captions-minimal' },
];

/**
 * Preset highlight tone defaults shared by every style: the four band
 * swatches of `presets/base/story.yaml` (`captions.highlights`), so a
 * cue that sets no colour variable matches the preset, and a preset
 * change reaches every style through its cue variables.
 */
const HIGHLIGHT_TONE_VARS: readonly { id: string; tone: string; defaultColor: string }[] = [
  { id: 'highlight_bad', tone: 'bad', defaultColor: '#ff7a7a' },
  { id: 'highlight_safe', tone: 'safe', defaultColor: '#71e39b' },
  { id: 'highlight_blue', tone: 'blue', defaultColor: '#7ec8ff' },
  { id: 'highlight_brand', tone: 'brand', defaultColor: '#ffd166' },
];

/**
 * Golden stills for this suite, one folder per style.
 */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'caption-styles');

/**
 * The pinned HyperFrames CLI entry point inside `@cutwright/render`.
 */
const HYPERFRAMES_BIN = join(
  REPO_ROOT,
  'packages',
  'render',
  'node_modules',
  'hyperframes',
  'bin',
  'hyperframes.mjs',
);

/**
 * Browser-path golden floor from `plan/testing.md` section 3.
 */
const MIN_GOLDEN_PSNR_DB = 45;

/**
 * Golden still ceiling from `plan/testing.md` section 3.
 */
const MAX_GOLDEN_BYTES = 200_000;

/**
 * Host duration of the mounted-lines still, in seconds: past the
 * authored 2 second preview duration of every style block, while every
 * mounted word timing still falls inside the host window.
 */
const MOUNTED_DURATION_SECONDS = 4.5;

/**
 * Capture instant of the mounted still, in seconds: past the authored
 * 2 seconds and inside the `Docker` word with its Persian suffix (one
 * logical word split across bidi runs), whose fragments must carry
 * that word's timing together.
 */
const MOUNTED_CAPTURE_SECONDS = 2.5;

/**
 * The one upstream lint warning a static caption block cannot avoid
 * (the same allowance as the story caption suite): rich text inside a
 * timeline clip wants a sub-composition file, which the P5.04
 * composition generator provides when it mounts the block. New
 * warning codes here fail the contract test on purpose.
 */
const ALLOWED_LINT_WARNING_CODES: ReadonlySet<string> = new Set([
  'nested_structure_needs_subcomposition',
]);

/**
 * One valid corpus line as the golden harness needs it.
 */
interface GoldenCase {
  /** Corpus case id; also the golden file name stem. */
  id: string;
  /** Normalised line text. */
  normalized: string;
  /** Highlighted phrase, when the case sets one. */
  highlight?: string;
  /** Highlight tone, when the case sets one. */
  highlightTone?: string;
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
 * Narrows an unknown value to a string when present.
 *
 * @param value - Value to narrow.
 * @param what - Description for the error message.
 * @returns The string, or undefined when absent.
 * @throws When the value is present but not a string.
 */
function asOptionalString(value: unknown, what: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return asString(value, what);
}

/**
 * Loads the valid corpus lines (no error finding) from the Persian
 * corpus fixture. Lines with a thousands separator or an em or en dash
 * are lint errors and never reach a caption block, so they have no
 * golden, exactly as in the story caption suite.
 *
 * @returns Valid cases in corpus order.
 */
function loadValidCases(): GoldenCase[] {
  const corpusPath = join(REPO_ROOT, 'tests', 'fixtures', 'persian', 'corpus.yaml');
  const corpus = asRecord(parseYaml(readFileSync(corpusPath, 'utf8')) as unknown, 'corpus');
  const rawCases = corpus.cases;
  if (!Array.isArray(rawCases)) {
    throw new Error('Expected the Persian corpus to hold a cases list.');
  }
  const cases: GoldenCase[] = [];
  for (const rawCase of rawCases) {
    const record = asRecord(rawCase, 'corpus case');
    const id = asString(record.id, 'corpus case id');
    const findings = record.findings;
    if (!Array.isArray(findings)) {
      throw new Error(`Expected corpus case ${id} to hold a findings list.`);
    }
    const hasError = findings.some((code) => typeof code === 'string' && code.startsWith('CR-E'));
    if (hasError) {
      continue;
    }
    const highlight = asOptionalString(record.highlight, `corpus case ${id} highlight`);
    const highlightTone = asOptionalString(record.highlightTone, `corpus case ${id} highlightTone`);
    cases.push({
      id,
      normalized: asString(record.normalized, `corpus case ${id} normalized`),
      ...(highlight === undefined ? {} : { highlight }),
      ...(highlightTone === undefined ? {} : { highlightTone }),
    });
  }
  return cases;
}

/**
 * Runs the pinned HyperFrames CLI with the CPU software browser.
 *
 * @param args - CLI arguments after the binary.
 * @param timeoutMs - Hard timeout for the child process.
 * @returns Exit status and captured output.
 */
async function runHyperframes(
  args: readonly string[],
  timeoutMs: number,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [HYPERFRAMES_BIN, ...args], {
      env: { ...process.env, PRODUCER_DISABLE_GPU: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    const finish = (status: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };
    child.on('error', () => {
      finish(-1);
    });
    child.on('close', (code) => {
      finish(code ?? -1);
    });
  });
}

/**
 * Average PSNR in dB between two PNG stills, from the ffmpeg `psnr`
 * filter summary (`average:` value; `inf` when identical).
 *
 * @param first - First still path.
 * @param second - Second still path.
 * @returns The average PSNR, or Infinity when identical.
 * @throws When ffmpeg cannot compare the stills (for example mismatched
 *   dimensions).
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

/**
 * Folder of one caption style block.
 *
 * @param slug - Style slug, such as `karaoke-box`.
 * @returns The block folder path.
 */
function blockDirOf(slug: string): string {
  return join(REPO_ROOT, 'blocks', 'captions', slug);
}

/**
 * Splits one corpus line into the words the block tokenizer will see:
 * the line split on single spaces, because `dom.ts` keeps the logical
 * spaces as text and the block script wraps one span per space
 * separated token (ZWNJ joins stay inside one token).
 *
 * @param text - Normalised corpus line text.
 * @returns Word texts in logical order.
 */
function wordsOfLine(text: string): string[] {
  return text.split(' ').filter((word) => word !== '');
}

/**
 * Builds the batch project for one style and captures one still per
 * valid corpus line in a single snapshot run. The shipped block files
 * are copied to a scratch project; the host mount serves the
 * concatenated `words_json` through native `data-variable-values`
 * (each clip word timed inside its one-second clip, so the middle
 * word is active at the capture instant), and the demo line between the
 * caption-clips markers is replaced by one clip per corpus line built
 * with `captionLineToHtml`, the `dom.ts` Persian runs. The block is
 * mounted as a sub-composition, the same way the P5.04 composition
 * generator mounts blocks.
 *
 * @param slug - Style slug.
 * @param compositionId - Composition id declared by the block.
 * @param cases - Valid corpus cases in order.
 * @param scratchRoot - Scratch folder to build the project in.
 * @returns Rendered still path per corpus case id.
 * @throws When the block, its markers or the font are missing, or when
 *   HyperFrames fails to capture a still.
 */
async function captureStyleStills(
  slug: string,
  compositionId: string,
  cases: readonly GoldenCase[],
  scratchRoot: string,
): Promise<Map<string, string>> {
  const blockDir = blockDirOf(slug);
  const fontFile = join(blockDir, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf');
  if (!existsSync(fontFile)) {
    throw new Error(
      `Vazirmatn-ExtraBold.ttf is missing from blocks/captions/${slug}/assets/fonts; ` +
        'restore the pinned file from scripts/fonts.json before making caption goldens.',
    );
  }
  const shipped = readFileSync(join(blockDir, 'index.html'), 'utf8');
  const startMarker = '<!-- caption-clips:start -->';
  const endMarker = '<!-- caption-clips:end -->';
  const startIndex = shipped.indexOf(startMarker);
  const endIndex = shipped.indexOf(endMarker);
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    throw new Error(
      `blocks/captions/${slug}/index.html must hold caption-clips:start/end markers for the golden harness.`,
    );
  }

  const wordsJson: { text: string; start: number; end: number }[] = [];
  const clips = cases
    .map((goldenCase, index) => {
      const highlightSpans =
        goldenCase.highlight === undefined
          ? []
          : [
              {
                start: goldenCase.normalized.indexOf(goldenCase.highlight),
                end:
                  goldenCase.normalized.indexOf(goldenCase.highlight) + goldenCase.highlight.length,
                ...(goldenCase.highlightTone === undefined
                  ? {}
                  : { tone: goldenCase.highlightTone }),
              },
            ];
      const lineWords = wordsOfLine(goldenCase.normalized);
      for (const [wordIndex, wordText] of lineWords.entries()) {
        wordsJson.push({
          text: wordText,
          start: index + wordIndex / lineWords.length,
          end: index + (wordIndex + 1) / lineWords.length,
        });
      }
      const lineHtml = captionLineToHtml(goldenCase.normalized, highlightSpans);
      return (
        `<div id="caption-${goldenCase.id}" class="clip caption-clip" ` +
        `data-start="${String(index)}" data-duration="1" data-track-index="0">${lineHtml}</div>`
      );
    })
    .join('\n');
  const patched =
    shipped.slice(0, startIndex + startMarker.length) +
    '\n' +
    clips +
    '\n' +
    shipped.slice(endIndex);
  // The shipped demo composition runs 2 s; the batch runs one second
  // per valid corpus line, on the root and the words alike.
  const batchBlock = patched.replaceAll(
    'data-duration="2"',
    `data-duration="${String(cases.length)}"`,
  );

  const projectDir = join(scratchRoot, `${slug}-project`);
  const projectBlockDir = join(projectDir, 'blocks', 'captions', slug);
  mkdirSync(projectBlockDir, { recursive: true });
  symlinkSync(join(blockDir, 'assets'), join(projectBlockDir, 'assets'), 'dir');
  writeFileSync(join(projectBlockDir, 'index.html'), batchBlock);
  copyFileSync(join(blockDir, 'style.css'), join(projectBlockDir, 'style.css'));
  // Word timings reach the block through the host mount's native
  // data-variable-values, exactly as the composition generator mounts a
  // cue (task P5.14); HyperFrames answers getVariables() from it. The
  // attribute is single-quoted and the JSON holds no single quote.
  const variableValues = JSON.stringify({ words_json: JSON.stringify(wordsJson) });
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="golden-root" data-composition-id="golden-root" data-start="0" data-duration="${String(cases.length)}" data-width="1080" data-height="1920" data-no-timeline>\n` +
    `<div id="captions-host" class="clip" data-start="0" data-duration="${String(cases.length)}" data-track-index="0" ` +
    `data-composition-id="${compositionId}" data-composition-src="blocks/captions/${slug}/index.html" ` +
    `data-variable-values='${variableValues}'></div>\n` +
    '</div>\n</body>\n</html>\n';
  writeFileSync(join(projectDir, 'index.html'), rootHtml);

  const outDir = join(scratchRoot, `${slug}-stills`);
  const times = Array.from(cases.keys(), (index) => `${String(index)}.5`).join(',');
  const run = await runHyperframes(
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
      `hyperframes snapshot for ${slug} failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
  const stills = new Map<string, string>();
  for (const [index, goldenCase] of cases.entries()) {
    const stillPath = join(outDir, `at-${String(index)}.5s.png`);
    if (!existsSync(stillPath)) {
      throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
    }
    stills.set(goldenCase.id, stillPath);
  }
  return stills;
}

/**
 * Captures one still per style through the production mount path: a
 * copy of the shipped block, byte for byte (no marker splice and no
 * authored-duration patch), mounted by a host page whose clip runs
 * past the authored 2 second preview duration and whose native
 * `data-variable-values` carries `captionLinesToHtml` output as
 * `lines_html` plus `words_json`, exactly as the composition
 * generator mounts a cue. The capture instant sits past 2 seconds
 * inside the Latin word with a Persian suffix, so deleting the
 * `lines_html` mount renders the demo line instead, an authored clip
 * window on the lines container renders nothing, and splitting the
 * suffixed word into two timed fragments styles it with the wrong
 * word's timing: each regression mismatches the golden.
 *
 * @param slug - Style slug.
 * @param compositionId - Composition id declared by the block.
 * @param scratchRoot - Scratch folder to build the project in.
 * @returns The rendered still path.
 * @throws When the font is missing or HyperFrames fails to capture.
 */
async function captureMountedStill(
  slug: string,
  compositionId: string,
  scratchRoot: string,
): Promise<string> {
  const blockDir = blockDirOf(slug);
  const fontFile = join(blockDir, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf');
  if (!existsSync(fontFile)) {
    throw new Error(
      `Vazirmatn-ExtraBold.ttf is missing from blocks/captions/${slug}/assets/fonts; ` +
        'restore the pinned file from scripts/fonts.json before making caption goldens.',
    );
  }
  const tatweelWord = 'Docker\u0640ه';
  const linesHtml = captionLinesToHtml([
    { text: 'سلام دنیا' },
    { text: `من ${tatweelWord} را دارم`, highlights: [{ text: tatweelWord, tone: 'blue' }] },
  ]);
  const words = [
    { text: 'سلام', start: 0, end: 0.7 },
    { text: 'دنیا', start: 0.7, end: 1.4 },
    { text: 'من', start: 1.4, end: 2.1 },
    { text: tatweelWord, start: 2.1, end: 2.8 },
    { text: 'را', start: 2.8, end: 3.5 },
    { text: 'دارم', start: 3.5, end: 4.2 },
  ];
  const variableValues = JSON.stringify({
    lines_html: linesHtml,
    words_json: JSON.stringify(words),
  }).replaceAll("'", '&#39;');

  const projectDir = join(scratchRoot, `${slug}-mounted-project`);
  const projectBlockDir = join(projectDir, 'blocks', 'captions', slug);
  mkdirSync(projectBlockDir, { recursive: true });
  symlinkSync(join(blockDir, 'assets'), join(projectBlockDir, 'assets'), 'dir');
  copyFileSync(join(blockDir, 'index.html'), join(projectBlockDir, 'index.html'));
  copyFileSync(join(blockDir, 'style.css'), join(projectBlockDir, 'style.css'));
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="mount-root" data-composition-id="mount-root" data-start="0" data-duration="${String(MOUNTED_DURATION_SECONDS)}" data-width="1080" data-height="1920" data-no-timeline>\n` +
    `<div id="captions-host" class="clip" data-start="0" data-duration="${String(MOUNTED_DURATION_SECONDS)}" data-track-index="0" ` +
    `data-composition-id="${compositionId}" data-composition-src="blocks/captions/${slug}/index.html" ` +
    `data-variable-values='${variableValues}'></div>\n` +
    '</div>\n</body>\n</html>\n';
  writeFileSync(join(projectDir, 'index.html'), rootHtml);

  const outDir = join(scratchRoot, `${slug}-mounted-stills`);
  const run = await runHyperframes(
    [
      'snapshot',
      projectDir,
      '--at',
      String(MOUNTED_CAPTURE_SECONDS),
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
      `hyperframes mounted snapshot for ${slug} failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
  const stillPath = join(outDir, `at-${String(MOUNTED_CAPTURE_SECONDS)}s.png`);
  if (!existsSync(stillPath)) {
    throw new Error(`hyperframes snapshot did not write ${stillPath}.`);
  }
  return stillPath;
}

/**
 * Asserts one rendered still matches its golden still at the browser
 * PSNR floor, regenerating the golden first when update mode is on.
 *
 * @param golden - Golden still path.
 * @param rendered - Rendered still path.
 * @param update - Whether to copy the render over the golden first.
 */
function expectStillMatchesGolden(golden: string, rendered: string, update: boolean): void {
  if (update) {
    mkdirSync(join(golden, '..'), { recursive: true });
    copyFileSync(rendered, golden);
  }
  expect(existsSync(golden), `missing golden still for ${golden}`).toBe(true);
  const goldenBytes = statSync(golden).size;
  expect(goldenBytes, `golden ${golden} size`).toBeLessThan(MAX_GOLDEN_BYTES);
  expect(goldenBytes).toBeGreaterThan(0);
  const psnr = psnrAverageDb(rendered, golden);
  expect(psnr, `golden ${golden} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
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
 * Scratch folder for the batch projects and stills, removed after the
 * suite. Null until `beforeAll` builds it (typed as a mutable holder so
 * the capture helper and the suite share one folder).
 */
const scratchHolder: { root: string | undefined } = { root: undefined };

/**
 * Returns the shared scratch folder, creating it on first use so the
 * batch captures and the mounted captures can run in any order.
 *
 * @returns The scratch folder path.
 */
function ensureScratchRoot(): string {
  scratchHolder.root ??= mkdtempSync(join(tmpdir(), 'cutwright-caption-styles-'));
  return scratchHolder.root;
}

/**
 * Captures every style batch into the scratch folder.
 *
 * @param cases - Valid corpus cases in order.
 * @returns Rendered stills keyed by `${slug}/${caseId}`.
 */
async function captureAllStyleStills(
  cases: readonly GoldenCase[],
): Promise<Map<string, Map<string, string>>> {
  const scratchRoot = ensureScratchRoot();
  const all = new Map<string, Map<string, string>>();
  for (const style of CAPTION_STYLES) {
    all.set(
      style.slug,
      await captureStyleStills(style.slug, style.compositionId, cases, scratchRoot),
    );
  }
  return all;
}

describe('caption style blocks (P5.05)', () => {
  const cases = loadValidCases();
  /**
   * Rendered still per style slug and corpus case id, filled lazily by
   * the golden test (one shared capture across the suite).
   */
  let renderedByStyle: Map<string, Map<string, string>> | undefined;

  /**
   * Returns the shared batch captures, building them on first use so
   * the static contract tests stay fast when they fail first.
   *
   * @returns Rendered stills keyed by style slug.
   */
  async function renderedStillsByStyle(): Promise<Map<string, Map<string, string>>> {
    renderedByStyle ??= await captureAllStyleStills(cases);
    return renderedByStyle;
  }

  /**
   * Rendered mounted still per style slug, filled lazily by the
   * mounted-lines test (one shared capture across the suite).
   */
  let mountedByStyle: Map<string, string> | undefined;

  /**
   * Returns the shared mounted captures, building them on first use.
   *
   * @returns Rendered mounted still per style slug.
   */
  async function mountedStillsByStyle(): Promise<Map<string, string>> {
    if (mountedByStyle === undefined) {
      mountedByStyle = new Map();
      const scratchRoot = ensureScratchRoot();
      for (const style of CAPTION_STYLES) {
        mountedByStyle.set(
          style.slug,
          await captureMountedStill(style.slug, style.compositionId, scratchRoot),
        );
      }
    }
    return mountedByStyle;
  }

  afterAll(() => {
    if (scratchHolder.root !== undefined) {
      rmSync(scratchHolder.root, { recursive: true, force: true });
      scratchHolder.root = undefined;
    }
  });

  it('ships a valid manifest and composition per style', () => {
    const pins = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'fonts.json'), 'utf8')) as {
      files: { file: string; sha256: string }[];
    };
    const pinned = pins.files.find((entry) => entry.file === 'Vazirmatn-ExtraBold.ttf');
    expect(pinned, 'Vazirmatn-ExtraBold.ttf pin').toBeDefined();
    for (const style of CAPTION_STYLES) {
      const blockDir = blockDirOf(style.slug);
      const manifest = asRecord(
        parseYaml(readFileSync(join(blockDir, 'block.yaml'), 'utf8')) as unknown,
        `${style.slug} block.yaml`,
      );
      expect(manifest.name, style.slug).toBe(`captions/${style.slug}`);
      expect(manifest.layer, style.slug).toEqual(['front']);
      expect(manifest.composition, style.slug).toBe('index.html');
      const rawVariables = manifest.variables;
      if (!Array.isArray(rawVariables)) {
        throw new Error(`Expected ${style.slug} manifest variables to be a list.`);
      }
      const variables = rawVariables.map((raw) => asRecord(raw, `${style.slug} variable`));
      const expectedVariables = [
        { id: 'lines_html', type: 'string', default: '' },
        { id: 'words_json', type: 'string', default: '' },
        ...HIGHLIGHT_TONE_VARS.map((tone) => ({
          id: tone.id,
          type: 'color',
          default: tone.defaultColor,
        })),
      ];
      expect(
        variables.map((variable) => ({
          id: variable.id,
          type: variable.type,
          default: variable.default,
        })),
        style.slug,
      ).toEqual(expectedVariables);

      const indexHtml = readFileSync(join(blockDir, 'index.html'), 'utf8');
      const styleCss = readFileSync(join(blockDir, 'style.css'), 'utf8');
      // The declared HyperFrames variables must agree with the manifest.
      const declarationMatch = /data-composition-variables='(\[[^']*\])'/.exec(indexHtml);
      expect(declarationMatch, style.slug).not.toBeNull();
      const declared = JSON.parse(declarationMatch?.[1] ?? '[]') as {
        id: string;
        type: string;
        default?: unknown;
      }[];
      expect(
        declared.map((variable) => ({
          id: variable.id,
          type: variable.type,
          default: variable.default,
        })),
        style.slug,
      ).toEqual(expectedVariables);
      expect(indexHtml, style.slug).toContain(`data-composition-id="${style.compositionId}"`);
      expect(indexHtml, style.slug).toContain('dir="rtl"');
      expect(indexHtml, style.slug).toContain('getVariables');
      expect(indexHtml, style.slug).toContain('words_json');
      expect(indexHtml, style.slug).toContain('lines_html');
      expect(indexHtml, style.slug).not.toContain('__CUTWRIGHT__.vars');
      expect(indexHtml, style.slug).toContain('<!-- caption-clips:start -->');
      expect(indexHtml, style.slug).not.toMatch(/[\u2013\u2014]/);
      expect(styleCss, style.slug).not.toMatch(/[\u2013\u2014]/);
      expect(styleCss, style.slug).toContain("url('assets/fonts/Vazirmatn-ExtraBold.ttf')");
      expect(styleCss, style.slug).not.toContain("url('/assets/");
      for (const tone of HIGHLIGHT_TONE_VARS) {
        expect(styleCss, `${style.slug}:${tone.tone}`).toContain(`[data-tone='${tone.tone}']`);
        expect(styleCss, `${style.slug}:${tone.id}`).toContain(
          `var(--${tone.id}, ${tone.defaultColor})`,
        );
      }
      // The block carries the pinned font copy, block-relative, with its
      // licence, so goldens are never made with a fallback font.
      const fontBytes = readFileSync(join(blockDir, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf'));
      expect(createHash('sha256').update(fontBytes).digest('hex'), style.slug).toBe(pinned?.sha256);
      expect(existsSync(join(blockDir, 'assets', 'fonts', 'OFL.txt')), style.slug).toBe(true);
    }
  });

  it('keeps one logical word index across a bidi split and settles pop at 1', () => {
    // Cheap pins beside the goldens, which regenerate under
    // CUTWRIGHT_UPDATE_GOLDEN=1: the tokenizer must carry its in-word
    // state across text nodes inside one line (so a Latin word with a
    // Persian suffix is one logical word for words_json), seek must
    // resolve timings through that stamped index, the lines container
    // must not carry an authored clip window that cuts a mounted cue
    // off at the preview duration, and the pop curve must settle to
    // exactly 1 instead of resting at its overshoot.
    for (const style of CAPTION_STYLES) {
      const indexHtml = readFileSync(join(blockDirOf(style.slug), 'index.html'), 'utf8');
      expect(indexHtml, style.slug).toContain('inWord');
      expect(indexHtml, style.slug).toContain('wordSpan.dataset.wordIndex = String(wordIndex)');
      expect(indexHtml, style.slug).toContain('wordTimings[timingIndex]');
      expect(indexHtml, style.slug).not.toContain('class="clip caption-lines"');
      expect(indexHtml, style.slug).not.toMatch(/id="caption-lines"[^>]*data-duration/);
    }
    const popHtml = readFileSync(join(blockDirOf('pop'), 'index.html'), 'utf8');
    expect(popHtml).not.toContain('0.55 + 0.63 * easeOutCubic(popProgress)');
    expect(popHtml).toContain('function popScaleAt');
    expect(popHtml).toContain('return 1 + 0.18 * (1 - smooth);');
  });

  it('passes hyperframes lint with no errors for every style', async () => {
    for (const style of CAPTION_STYLES) {
      const run = await runHyperframes(['lint', '--json', blockDirOf(style.slug)], 180_000);
      expect(run.status, `${style.slug}: ${run.stdout}${run.stderr}`).toBe(0);
      const report = asRecord(parseYaml(run.stdout) as unknown, 'hyperframes lint report');
      expect(report.ok, style.slug).toBe(true);
      expect(report.errorCount, style.slug).toBe(0);
      const findings = report.findings;
      if (!Array.isArray(findings)) {
        throw new Error('Expected hyperframes lint to return a findings list.');
      }
      for (const finding of findings) {
        const record = asRecord(finding, 'hyperframes lint finding');
        const code = asString(record.code, 'lint finding code');
        expect(record.severity, `${style.slug} lint finding ${code}`).toBe('warning');
        expect(
          ALLOWED_LINT_WARNING_CODES.has(code),
          `${style.slug} unexpected lint finding ${code}`,
        ).toBe(true);
      }
    }
  }, 600_000);

  it('renders every valid corpus line to its golden still in every style', async () => {
    const update = updateGoldensRequested();
    const byStyle = await renderedStillsByStyle();
    for (const style of CAPTION_STYLES) {
      const stills = byStyle.get(style.slug);
      if (stills === undefined) {
        throw new Error(`No captured stills for style ${style.slug}.`);
      }
      for (const goldenCase of cases) {
        const rendered = stills.get(goldenCase.id);
        if (rendered === undefined) {
          throw new Error(`No captured still for ${style.slug}/${goldenCase.id}.`);
        }
        expectStillMatchesGolden(
          join(GOLDEN_DIR, style.slug, `${goldenCase.id}.png`),
          rendered,
          update,
        );
      }
    }
  }, 1_800_000);

  it('mounts lines_html past the authored 2s duration in every style', async () => {
    const update = updateGoldensRequested();
    const byStyle = await mountedStillsByStyle();
    for (const style of CAPTION_STYLES) {
      const rendered = byStyle.get(style.slug);
      if (rendered === undefined) {
        throw new Error(`No mounted still for style ${style.slug}.`);
      }
      expectStillMatchesGolden(join(GOLDEN_DIR, style.slug, 'mounted.png'), rendered, update);
    }
  }, 600_000);

  it('renders styles that differ from each other on the same corpus line', async () => {
    // A style that accidentally ships another style's stylesheet would
    // still pass its own golden after a recapture; the cross-style
    // check pins that the five looks are actually five looks.
    const byStyle = await renderedStillsByStyle();
    const plain = byStyle.get('highlight')?.get('plain-persian');
    const karaoke = byStyle.get('karaoke-box')?.get('plain-persian');
    const pop = byStyle.get('pop')?.get('plain-persian');
    const boldStack = byStyle.get('bold-stack')?.get('plain-persian');
    const minimal = byStyle.get('minimal')?.get('plain-persian');
    if (
      plain === undefined ||
      karaoke === undefined ||
      pop === undefined ||
      boldStack === undefined ||
      minimal === undefined
    ) {
      throw new Error('Missing a captured plain-persian still for a caption style.');
    }
    const pairs: readonly [string, string][] = [
      [plain, karaoke],
      [plain, pop],
      [plain, boldStack],
      [plain, minimal],
      [karaoke, pop],
      [karaoke, minimal],
      [pop, minimal],
    ];
    for (const [first, second] of pairs) {
      expect(psnrAverageDb(first, second)).toBeLessThan(MIN_GOLDEN_PSNR_DB);
    }
  }, 600_000);
});
