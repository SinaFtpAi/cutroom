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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// `@cutroom/render` declares no workspace dependencies yet, and this task
// may not add one, so the corpus YAML parser and the DOM helpers are
// reached through `@cutroom/text` by relative path. The package direction
// rule allows render to depend on text (architecture section 2).
import { captionLineToHtml, captionLinesToHtml } from '../../text/src/index.js';
import { parse as parseYaml } from '../../text/node_modules/yaml/dist/index.js';

/**
 * HyperFrames lint contract and golden still tests for the story caption
 * block (task P3.06). The block at `blocks/captions/story/` must pass
 * `hyperframes lint` (pinned 0.10.27 from `@cutroom/render`) with no
 * errors, and every valid Persian corpus line must render to the golden
 * still in `tests/golden/story-captions/` at PSNR at least 45 dB
 * (`plan/testing.md` section 3, browser path).
 *
 * Goldens are stills from one batch composition: each valid corpus line
 * is one caption clip of one second, built with the shipped block files
 * and the `dom.ts` line HTML, captured in a single headless snapshot run
 * with `PRODUCER_DISABLE_GPU=1` and `--no-browser-gpu` (one worker, no
 * network). One extra golden instead goes through the shipped mount
 * path itself: `captionLinesToHtml` markup handed to the block script
 * as `window.__CUTROOM__.vars.lines_html`, proving the wrapper stack
 * the generator mounts renders stacked and centred. Regenerate the
 * goldens with `CUTROOM_UPDATE_GOLDEN=1` (or `--update-golden`) on the
 * test command, and say why in the ledger.
 */

/**
 * Repository root, from `packages/render/test/`.
 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * The shipped story caption block folder.
 */
const BLOCK_DIR = join(REPO_ROOT, 'blocks', 'captions', 'story');
/**
 * Golden stills for this suite.
 */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'story-captions');
/**
 * Golden id of the multiline still captured through the shipped
 * `window.__CUTROOM__.vars.lines_html` mount script.
 */
const MULTILINE_GOLDEN_ID = 'multiline-lines-html';
/**
 * The pinned HyperFrames CLI entry point inside `@cutroom/render`.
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
 * ExtraBold Vazirmatn (preset weight 800), fetched by `setup.sh` into the
 * gitignored `assets/fonts/`; goldens must never be made with a fallback
 * font, because the fallback would silently change every pixel.
 */
const FONT_FILE = join(REPO_ROOT, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf');
/**
 * Browser-path golden floor from `plan/testing.md` section 3.
 */
const MIN_GOLDEN_PSNR_DB = 45;
/**
 * Golden still ceiling from `plan/testing.md` section 3.
 */
const MAX_GOLDEN_BYTES = 200_000;
/**
 * The one upstream lint warning a single-file static caption block
 * cannot avoid: HyperFrames asks for rich text inside a timeline clip
 * to move to a sub-composition file, which the P5.04 composition
 * generator provides when it mounts this block. New warning codes here
 * fail the contract test on purpose.
 */
const ALLOWED_LINT_WARNING_CODES: ReadonlySet<string> = new Set([
  'nested_structure_needs_subcomposition',
  // The block font is referenced from the project server root
  // (`/assets/fonts/...` in style.css): HyperFrames render and snapshot
  // serve the project at that root, and a relative `../../../assets/...`
  // path would traverse above the block folder when the block is linted
  // as its own project. Cutroom preview (P7) must serve generated
  // projects at the server root too, or this warning is the reminder.
  'root_path_missing_in_preview',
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
 * golden.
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
 * Runs the pinned HyperFrames CLI with the CPU software browser, the
 * same headless settings as `scripts/hf-ab/run.sh` (one worker is the
 * snapshot default; the GPU is off in the browser and the environment).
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
 * Scratch folders for the batch composition and its stills, removed
 * after the suite. Null until `beforeAll` builds them.
 */
let scratchRoot: string | undefined;
/**
 * Rendered still per corpus case id, filled by `beforeAll`.
 */
let renderedStills: Map<string, string> | undefined;

/**
 * Builds the batch composition from the shipped block files and captures
 * one still per valid corpus line in a single snapshot run.
 *
 * @throws When the block, its markers or the font are missing, or when
 *   HyperFrames fails to capture a still.
 */
function captureGoldenStills(cases: readonly GoldenCase[]): Map<string, string> {
  if (!existsSync(FONT_FILE)) {
    throw new Error(
      'Vazirmatn-ExtraBold.ttf is missing from assets/fonts; run bash setup.sh ' +
        '(or fetch the files in scripts/fonts.json) before making caption goldens.',
    );
  }
  const indexHtmlPath = join(BLOCK_DIR, 'index.html');
  const shipped = readFileSync(indexHtmlPath, 'utf8');
  const startMarker = '<!-- caption-clips:start -->';
  const endMarker = '<!-- caption-clips:end -->';
  const startIndex = shipped.indexOf(startMarker);
  const endIndex = shipped.indexOf(endMarker);
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    throw new Error(
      'blocks/captions/story/index.html must hold caption-clips:start/end markers for the golden harness.',
    );
  }

  scratchRoot = mkdtempSync(join(tmpdir(), 'cutroom-story-captions-'));
  const projectDir = join(scratchRoot, 'project');
  const projectBlockDir = join(projectDir, 'blocks', 'captions', 'story');
  mkdirSync(projectBlockDir, { recursive: true });
  mkdirSync(join(projectDir, 'assets'), { recursive: true });
  // The stylesheet reaches the font as /assets/fonts/... from the
  // project server root, so mirror the repo layout under the project
  // folder and link the real (gitignored) font folder into it.
  symlinkSync(join(REPO_ROOT, 'assets', 'fonts'), join(projectDir, 'assets', 'fonts'), 'dir');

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
  // per valid corpus line, on the root and the band alike.
  const batchHtml = patched.replaceAll(
    'data-duration="2"',
    `data-duration="${String(cases.length)}"`,
  );
  writeFileSync(join(projectBlockDir, 'index.html'), batchHtml);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectBlockDir, 'style.css'));
  // Snapshot needs a root composition at the project folder; it mounts
  // the shipped block as a sub-composition for the whole batch, the same
  // way the P5.04 composition generator mounts blocks. Both roots carry
  // data-no-timeline because neither registers a GSAP timeline: clip
  // visibility alone drives what is on screen at each instant.
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="golden-root" data-composition-id="golden-root" data-start="0" data-duration="${String(cases.length)}" data-width="1080" data-height="1920" data-no-timeline>\n` +
    `<div id="captions-host" class="clip" data-start="0" data-duration="${String(cases.length)}" data-track-index="0" ` +
    'data-composition-id="captions-story" data-composition-src="blocks/captions/story/index.html" data-no-timeline></div>\n' +
    '</div>\n</body>\n</html>\n';
  writeFileSync(join(projectDir, 'index.html'), rootHtml);

  const outDir = join(scratchRoot, 'stills');
  const times = Array.from(cases.keys(), (index) => `${String(index)}.5`).join(',');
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
 * Captures the multiline golden through the shipped mount path: a copy
 * of the block composition whose `window.__CUTROOM__.vars.lines_html`
 * holds two `captionLinesToHtml` lines, set before the block's own
 * mount script runs (exactly where the composition generator puts it).
 * The shipped script itself must read the vars and replace the host
 * contents; nothing in the harness touches the host directly.
 *
 * @returns The rendered still path.
 * @throws When the scratch project or the snapshot fails.
 */
function captureMultilineStill(): string {
  if (scratchRoot === undefined) {
    throw new Error('Multiline capture ran before the scratch folder was created.');
  }
  const linesHtml = captionLinesToHtml([
    { text: 'سلام دنیا' },
    {
      text: 'من skill Superpowers را دوست دارم',
      highlights: [{ text: 'Superpowers', tone: 'blue' }],
    },
  ]);
  const shipped = readFileSync(join(BLOCK_DIR, 'index.html'), 'utf8');
  const mainClose = shipped.indexOf('</main>');
  if (mainClose < 0) {
    throw new Error('blocks/captions/story/index.html has no </main> for the vars script.');
  }
  // Encode `<` so caption markup can never terminate the script element.
  const varsScript =
    `<script>window.__CUTROOM__ = { vars: { lines_html: ` +
    `${JSON.stringify(linesHtml).replaceAll('<', String.raw`\u003c`)} } };</script>\n`;
  const patched =
    shipped.slice(0, mainClose + '</main>'.length) +
    varsScript +
    shipped.slice(mainClose + '</main>'.length);

  const projectDir = join(scratchRoot, 'multiline-project');
  mkdirSync(join(projectDir, 'assets'), { recursive: true });
  symlinkSync(join(REPO_ROOT, 'assets', 'fonts'), join(projectDir, 'assets', 'fonts'), 'dir');
  writeFileSync(join(projectDir, 'index.html'), patched);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectDir, 'style.css'));

  const outDir = join(scratchRoot, 'multiline-stills');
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
      `hyperframes multiline snapshot failed (exit ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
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
 * @returns True when CUTROOM_UPDATE_GOLDEN=1 or --update-golden was passed.
 */
function updateGoldensRequested(): boolean {
  return process.env.CUTROOM_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

describe('story caption block', () => {
  const cases = loadValidCases();

  beforeAll(() => {
    renderedStills = captureGoldenStills(cases);
    renderedStills.set(MULTILINE_GOLDEN_ID, captureMultilineStill());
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

  it('renders every valid corpus line to its golden still', () => {
    if (renderedStills === undefined) {
      throw new Error('Golden stills were not captured.');
    }
    const update = updateGoldensRequested();
    mkdirSync(GOLDEN_DIR, { recursive: true });
    for (const goldenCase of cases) {
      const rendered = renderedStills.get(goldenCase.id);
      if (rendered === undefined) {
        throw new Error(`No captured still for corpus case ${goldenCase.id}.`);
      }
      expectStillMatchesGolden(goldenCase.id, rendered, update);
    }
    const multilineRendered = renderedStills.get(MULTILINE_GOLDEN_ID);
    if (multilineRendered === undefined) {
      throw new Error('No captured multiline still.');
    }
    expectStillMatchesGolden(MULTILINE_GOLDEN_ID, multilineRendered, update);
  }, 300_000);
});
