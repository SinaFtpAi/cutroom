import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { type LoadedBlock, lintBlock } from '../src/registry.js';
import {
  EXPECTED_BLOCK_NAMES,
  REPO_ROOT,
  compositionTextOf,
  declaredVariablesOf,
  discoverStarterBlocks,
  fallbackTextOf,
  manifestDefaultVars,
} from './starter-harness.js';
import { loadBlockTimeline } from './starter-vm-harness.js';
import { withHeavyProcessGuards } from './support.js';

/**
 * Pins the starter set statically (task P5.11, as corrected by the P5.11
 * review): twenty Cutwright-authored talking-head blocks under
 * `blocks/starter/` that discover and lint clean, carry Persian-safe
 * text variables whose defaults agree across every copy, and ship a
 * golden still each. Seek behaviour lives in `starter-motion.test.ts` and
 * `starter-numeric.test.ts`; the harnesses are `starter-harness.ts` and
 * `starter-vm-harness.ts` (findings 7 and fix-round finding 5).
 *
 * These blocks are authored starters, not HyperFrames registry installs;
 * real registry items still arrive through `blocks add` into
 * `blocks/registry/<name>/`. A proposed ruling recording that
 * redefinition lives in the P5.11 fix-round report, because workers may
 * not edit `plan/decisions.md`.
 *
 * This file stays together because the agreement test walks every copy
 * of each variable default (declaration, manifest, markup fallback,
 * script fallback) in one loop over one discovered set; splitting
 * those pins apart would thread the same block list and default maps
 * through several files for one static contract.
 */

/**
 * Interim golden pin (P5.11 review finding 3): SHA-256 of each
 * `golden.png`, recorded because the frame comparator required by
 * `plan/testing.md` section 3 (PSNR >= 45 dB for browser paths) does not
 * exist in this repo yet. This pin hashes the committed still bytes, so
 * a rendering change in `index.html` only fails once snapshots are
 * recaptured; the comparator follow-up below is what closes that gap.
 * Updating a hash needs a fresh snapshot at the block's midpoint plus a
 * commit that says why the still changed.
 *
 * TODO(#P5.05/P5.07|lead): replace the SHA-256 golden pins with frame
 * comparator checks; fix when the `plan/testing.md` section 3 comparator
 * (PSNR >= 45 dB) lands in this repo, shared with the P5.05/P5.07 suites.
 */
const GOLDEN_SHA256_BY_BLOCK = new Map<string, string>([
  ['starter/bar-chart', '4ddac2322cfdd0499a1b508e2ec9e9ade57335e85fd7ce0c36cbf49aa63468c0'],
  ['starter/callout-card', '1a370dafb47bcdf0108955a5428a5cf7b00dca4363f732316b2bbcbd34ccb046'],
  ['starter/chapter-title', 'caec0d1199ca90ff0d3bae7dcd5e4e39ccc58e56488e4fc392f5c717d4a4833d'],
  ['starter/checklist-card', 'c20fb31fe6d50753a03abf8c9dd93bee7f3a73e0d3aeaa26d7ed602d0c20caea'],
  ['starter/comment-bubble', 'd71c1617afe4b6837d526e86bbb175e3cb1de9970b74516717c84faf7e2243bf'],
  ['starter/compare-card', 'ddc508110ab4b91b00a60ea0ff127c3c02fc19cad991dc99b25b7f4dc0f51e37'],
  ['starter/donut-chart', 'a4fa516f0b9104bfa881a7281373f1ee0bbdf22498c2ec7dedc956dd2d72d166'],
  ['starter/logo-reveal', 'a1b732251fbcaaf0e391af96a30763678db873659b7c158e90aaaf1a1cfac778'],
  ['starter/lt-accent-rule', '8fe41abf5289f24e5fde64b72b798e937bff3ec6705d45c69b7fe6ce0449dc68'],
  ['starter/lt-clean-bar', '9aa0124e835f4becdbfd122c3a699e033e7f9f1cefbc2ace3a60900f611344f7'],
  ['starter/lt-dark-card', '019d14fa76ca3f5dd76e5bfc8cb480eab8bc9cc3a475244ee1374203ad8323c4'],
  ['starter/lt-kicker-name', '9666ad07a644f659aa4c4cbc1b1d8ed130d69f5dc8b0dda9a6154800779f7163'],
  ['starter/poll-card', '0c780ccf4716cd57d4c86aa43821d51320cfc1b1331184e0055e5834b76e441a'],
  ['starter/progress-bar', '904c0e5f966fcd5bf28b7fcf1a7cc66ccd14c20bb9084a11a9eb7e3bcb8faeb8'],
  ['starter/question-card', 'efc7646217608e2d0a9fc4c05cdb54c4b787abc01d3c18f5a7db84662c4c76e8'],
  ['starter/quote-card', '6cdca9a2bad2e9970992aeb5dde65bfa105a7f6a02674c39f65c7c57e7700528'],
  ['starter/stat-counter', 'ccd250d58450a178476f10351424895c7e35f96d9d408312fa7153cf7fc21e1b'],
  ['starter/steps-row', 'f5154ddcf17182b97cde652533368bbd75b5264139e561b1af8b9d0093463ee9'],
  ['starter/subscribe-cta', '32f81b68def9437c0f73064e1f57657f253bf1ef797bc4b4a0d6bfb75c73d6a3'],
  ['starter/trend-card', '6fdeb1eebbeb87241fdb670765601627d894a3ee92bdcb1a6e5c30a913f97196'],
]);

/**
 * Expected SHA-256 digests of the midpoint frames the render test
 * below produces for the default, Persian-override, and
 * mixed-script-override question-card renders (CPU browser, one
 * worker). Filled from the fixed renders; a stray glyph or bidi
 * change in the current markup changes a digest and fails the pin
 * instead of passing silently until the next golden recapture.
 */
const EXPECTED_FRAME_DIGESTS: Readonly<Record<string, string>> = {
  default: '8b70cdf973b055e755968821f8770a9977ef4f5476803581e48a214da52e8d6e',
  persian: 'f67308759a64ef3e0e3ab09d3298a0fa4bdaaf91befc2b29bb24ead58d8fc748',
  mixed: '77334aba500e65a01d94b8bc430fe0c7ea18c3228a5562efcb19b132bc30c9c9',
};

/** Arabic-script letters, so a default is Persian text and not Latin placeholder copy. */
const ARABIC_SCRIPT_PATTERN = /[\u0600-\u06FF]/;

/** Em dash and en dash, banned from user-visible text (constitution C8). */
const BANNED_DASH_PATTERN = /[\u2013\u2014]/;

/** PNG file signature bytes every golden still must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Script-fallback variable ids per numeric block, in script order
 * (finding 4). Each id's `finitePercent(...) ?? <n>` fallback in the
 * block script must equal its manifest default; the count also pins
 * that no fallback line escapes the parser by changing shape.
 */
const SCRIPT_FALLBACK_VAR_IDS: Readonly<Record<string, readonly string[]>> = {
  'bar-chart': ['value1', 'value2', 'value3'],
  'donut-chart': ['percent'],
  'poll-card': ['percent1', 'percent2'],
  'progress-bar': ['percent'],
  'stat-counter': ['percent'],
};

/**
 * Escapes a literal string for embedding in a regular expression.
 *
 * @param literalText - Text to escape.
 * @returns The escaped pattern fragment.
 */
function escapeRegExp(literalText: string): string {
  return literalText.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Returns the manifest variable of one block by id, failing when absent.
 *
 * @param block - Starter block to read.
 * @param variableId - Variable id to look up.
 * @returns The matching manifest variable.
 */
function manifestVariableOf(block: LoadedBlock, variableId: string) {
  const variable = block.manifest?.variables.find((candidate) => candidate.id === variableId);
  if (variable === undefined) {
    throw new Error(`expected manifest variable ${variableId} in ${block.name}`);
  }
  return variable;
}

describe('starter set (P5.11)', () => {
  it('discovers exactly the twenty starter blocks', () => {
    const blocks = discoverStarterBlocks();
    expect(blocks.map((block) => block.name)).toEqual(EXPECTED_BLOCK_NAMES);
  });

  // This test pins Cutwright manifest lint only. HyperFrames lint itself is
  // pinned exactly by the CLI `blocks lint` test in
  // `packages/cli/test/blocks.test.ts`, which runs the real runner over
  // the scaffold plus these twenty blocks (P5.11 review finding 8).
  it('lints every starter block clean at the Cutwright manifest level', async () => {
    for (const block of discoverStarterBlocks()) {
      const findings = await lintBlock(block);
      expect(findings, block.name).toEqual([]);
    }
  });

  it('gives every text variable a Persian default bound right-to-left', () => {
    for (const block of discoverStarterBlocks()) {
      expect(block.manifest, block.name).toBeDefined();
      const manifest = block.manifest;
      if (manifest === undefined) {
        throw new Error(`expected a manifest for ${block.name}`);
      }
      const compositionText = compositionTextOf(block);
      const manifestText = readFileSync(join(block.directory, 'block.yaml'), 'utf8');
      expect(compositionText, block.name).toContain('data-composition-variables');
      expect(compositionText, block.name).toContain('dir="rtl"');
      expect(compositionText, block.name).not.toMatch(BANNED_DASH_PATTERN);
      expect(manifestText, block.name).not.toMatch(BANNED_DASH_PATTERN);
      // The per-block font copies carry an owner-and-trigger TODO (finding 6).
      expect(compositionText, block.name).toContain(
        'TODO(#P5.04|lead): dedupe per-block Vazirmatn',
      );
      const stringVariables = manifest.variables.filter((variable) => variable.type === 'string');
      expect(stringVariables.length, block.name).toBeGreaterThan(0);
      for (const variable of stringVariables) {
        expect(typeof variable.default, `${block.name}:${variable.id}`).toBe('string');
        const defaultText = String(variable.default);
        expect(ARABIC_SCRIPT_PATTERN.test(defaultText), `${block.name}:${variable.id}`).toBe(true);
        expect(compositionText, `${block.name}:${variable.id}`).toContain(
          `data-var-text="${variable.id}"`,
        );
      }
    }
  });

  it('keeps declaration, manifest and fallback defaults in agreement', () => {
    let colorVariableCount = 0;
    for (const block of discoverStarterBlocks()) {
      if (block.manifest === undefined) {
        throw new Error(`expected a manifest for ${block.name}`);
      }
      const compositionText = compositionTextOf(block);
      const manifestById = new Map(
        block.manifest.variables.map((variable) => [variable.id, variable]),
      );
      const declared = declaredVariablesOf(compositionText);
      expect(declared.map((variable) => variable.id).sort(), block.name).toEqual(
        [...manifestById.keys()].sort(),
      );
      for (const declaration of declared) {
        const manifestVariable = manifestById.get(declaration.id);
        expect(manifestVariable, `${block.name}:${declaration.id}`).toBeDefined();
        // Declaration default == manifest (block.yaml) default, always.
        expect(declaration.default, `${block.name}:${declaration.id}`).toEqual(
          manifestVariable?.default,
        );
        if (declaration.type === 'string') {
          // Fallback text == default for every bound string variable.
          expect(
            fallbackTextOf(compositionText, declaration.id),
            `${block.name}:${declaration.id}`,
          ).toBe(String(declaration.default));
        } else if (declaration.type === 'number') {
          // Number default == inline style value (width or conic ring).
          const defaultText = String(declaration.default);
          const inlinePattern = new RegExp(
            `(?:width:\\s*${defaultText}%|conic-gradient\\([^)]*?${defaultText}%)`,
          );
          expect(inlinePattern.test(compositionText), `${block.name}:${declaration.id}`).toBe(true);
        } else if (declaration.type === 'color') {
          colorVariableCount += 1;
          // Color default == the CSS fallback hex, searched outside the
          // declaration attribute (finding 2). The previous assertion
          // used includes() over the whole file, which matched the hex
          // inside the `data-composition-variables` JSON itself and
          // passed even when the CSS fallback drifted.
          const outsideDeclaration = compositionText.replace(
            /data-composition-variables='[^']*'/,
            '',
          );
          const cssFallbackPattern = new RegExp(
            `var\\(--${escapeRegExp(declaration.id)},\\s*${escapeRegExp(String(declaration.default))}\\)`,
          );
          expect(
            cssFallbackPattern.test(outsideDeclaration),
            `${block.name}:${declaration.id}`,
          ).toBe(true);
        }
      }
    }
    // Both color variables in the set (the two lower thirds) are pinned;
    // a set with none would pass the branch above vacuously.
    expect(colorVariableCount).toBe(2);
  });

  it('pins every script number fallback to its manifest default', () => {
    const blocks = discoverStarterBlocks();
    for (const [slug, expectedVarIds] of Object.entries(SCRIPT_FALLBACK_VAR_IDS)) {
      const block = blocks.find((candidate) => candidate.name === `starter/${slug}`);
      if (block === undefined) {
        throw new Error(`expected starter block ${slug} to be discovered`);
      }
      const compositionText = compositionTextOf(block);
      // `<var>RawValue = scopedVars.<id> ?? <declared default>` next
      // to `<var>Target = finitePercent(<var>RawValue) ?? <fallback>`:
      // the native mount value wins, then the declared default (task
      // P5.14: the removed Cutwright vars path is gone, so no starter
      // script may mention it at all).
      expect(compositionText, block.name).not.toContain('__CUTWRIGHT__.vars');
      const fallbackPattern =
        /const (\w+)RawValue = scopedVars\.(\w+) \?\? ([\d.]+);\s*const \1Target = finitePercent\(\1RawValue\) \?\? ([\d.]+);/g;
      const matches = [...compositionText.matchAll(fallbackPattern)];
      // The cue-variable mapping and count are pinned in script order,
      // so a renamed or extra fallback line fails here instead of
      // silently escaping the agreement check (finding 4).
      expect(
        matches.map((match) => match[2]),
        `${block.name} fallback variable ids`,
      ).toEqual([...expectedVarIds]);
      // No fallback-shaped line escapes the parser above.
      const fallbackLines =
        compositionText.match(/finitePercent\(\w+RawValue\) \?\? [\d.]+/g) ?? [];
      expect(fallbackLines, block.name).toHaveLength(matches.length);
      for (const match of matches) {
        const variableId = match[2] ?? '';
        const manifestVariable = manifestVariableOf(block, variableId);
        // Both the scopedVars declared default and the
        // finitePercent fallback pin the manifest default.
        expect(Number(match[3]), `${block.name}:${variableId}`).toBe(
          Number(manifestVariable.default),
        );
        expect(Number(match[4]), `${block.name}:${variableId}`).toBe(
          Number(manifestVariable.default),
        );
      }
    }
  });

  it('isolates every starter text binding and script label for bidi', () => {
    // Regression (finding 8): plain RTL spans let embedded Latin runs
    // and numbers in a cue override reorder against the surrounding
    // Persian text. Every data-var-text binding, and every label a
    // block script writes directly, must be bidi-isolated no matter
    // what text the cue supplies. The isolation is the CSS
    // `unicode-bidi: isolate` equivalent of <bdi>: a literal <bdi>
    // element cannot be used here because HyperFrames lint treats
    // <bdi> as a timeline element that needs a sub-composition
    // (nested_structure_needs_subcomposition), which would break the
    // clean-lint gate. CSS isolation on the bound element itself
    // survives HyperFrames replacing its text.
    for (const block of discoverStarterBlocks()) {
      const compositionText = compositionTextOf(block);
      const boundTags = [
        ...compositionText.matchAll(/<([a-zA-Z][\w-]*)[^>]*\bdata-var-text="([^"]+)"/g),
      ];
      expect(boundTags.length, block.name).toBeGreaterThan(0);
      expect(compositionText, block.name).toContain('unicode-bidi: isolate');
      expect(compositionText, block.name).toMatch(
        /\[data-var-text\][^{]*\{[^}]*unicode-bidi: isolate/,
      );
      // Labels a script writes via textContent (derived numbers) are
      // isolated too: bar values, poll percents, donut center, and
      // the progress percent text share the same isolation rule.
      for (const selector of [
        '.bar-value',
        '.opt-percent',
        '#donut-chart-center',
        '#progress-bar-percent-text',
      ]) {
        expect(compositionText, `${block.name}:${selector}`).toContain(selector);
      }
      // Codex R2 finding 6: whole-element isolation alone leaves an
      // embedded Latin run inside mixed Persian text without its own
      // boundary, so every script also wraps Latin runs in Unicode
      // FSI/PDI marks (U+2068/U+2069) when it seeks.
      expect(compositionText, block.name).toContain('isolateLatinRuns');
      expect(compositionText, block.name).toContain('\\u2068$&\\u2069');
    }
  });

  it('carries no stray > text nodes in any starter markup', () => {
    // Regression (Codex R2 finding 6): the <bdi>-to-<span> conversion
    // left stray `>` characters after closing tags in eleven
    // starters, rendering as visible text. Strictly scan every
    // markup text node (style and script bodies excluded) for a
    // lone or leading `>`.
    for (const block of discoverStarterBlocks()) {
      const markupText = compositionTextOf(block)
        .split('<script>')[0]
        ?.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
      expect(markupText, block.name).toBeDefined();
      if (markupText === undefined) {
        continue;
      }
      expect(markupText, block.name).not.toContain('>>');
      for (const match of markupText.matchAll(/>([^<]*)</g)) {
        const textNode = (match[1] ?? '').trim();
        expect(textNode.startsWith('>'), `${block.name} stray > text node`).toBe(false);
      }
    }
  });

  it('wraps embedded Latin runs in FSI/PDI marks on seek, idempotently', () => {
    // Regression (Codex R2 finding 6): a mixed Persian/Latin cue
    // value bound into a starter element gains its own isolation
    // boundary around the Latin run, and seeking again must not
    // wrap it twice.
    const blocks = discoverStarterBlocks();
    const questionBlock = blocks.find((candidate) => candidate.name === 'starter/question-card');
    if (questionBlock === undefined) {
      throw new Error('expected the question-card starter block');
    }
    const harness = loadBlockTimeline(
      questionBlock,
      manifestDefaultVars(questionBlock),
      new Set(),
      {
        question: 'نتیجه Q4 را کجا دیدی؟',
        hint: 'عدد Q4 و ۱۴۰۰',
      },
    );
    harness.timeline.seek(harness.timeline.duration());
    harness.timeline.seek(0);
    harness.timeline.seek(harness.timeline.duration());
    const questionText = harness.elementsByDataVarText.get('question')?.textContent ?? '';
    expect(questionText).toContain('\u2068Q4\u2069');
    expect(questionText.split('\u2068')).toHaveLength(2);
    const hintText = harness.elementsByDataVarText.get('hint')?.textContent ?? '';
    expect(hintText).toContain('\u2068Q4\u2069');
    for (const element of harness.allElements) {
      expect(element.textContent.trim(), questionBlock.name).not.toBe('>');
    }
  });

  it('renders current starter HTML with Persian and mixed-script overrides', async () => {
    // Regression (finding 8, Codex R2 findings 6 and 7): the golden
    // hash pin hashes committed PNGs, so a rendering change in
    // index.html passes until someone recaptures. This test renders
    // the current question-card HTML through the pinned HyperFrames
    // (on a byte-identical copy, so renderer state never lands in
    // the checkout) with a Persian override and a mixed
    // Persian/Latin/number override, extracts the midpoint frame
    // from each render, and pins each frame to its expected digest
    // so a stray glyph or a bidi-order change fails here instead of
    // shipping in a still. Every browser/media launch runs under
    // the heavy lock through the memory-capped runner with the CPU
    // browser configuration (`--no-browser-gpu`, one worker).
    const sourceDir = join(REPO_ROOT, 'blocks/starter/question-card');
    const workDir = mkdtempSync(join(tmpdir(), 'cutwright-starter-render-'));
    try {
      const blockDir = join(workDir, 'question-card');
      cpSync(sourceDir, blockDir, {
        recursive: true,
        filter: (src) => !src.includes('.hyperframes'),
      });
      await withHeavyProcessGuards(async (runGuarded) => {
        const renderFrameAtMidpoint = async (
          label: string,
          variables?: Record<string, string>,
        ): Promise<Buffer> => {
          const videoFile = join(workDir, `${label}.mp4`);
          const stillFile = join(workDir, `${label}.png`);
          await runGuarded(
            'pnpm',
            [
              '--filter',
              '@cutwright/render',
              'exec',
              'hyperframes',
              'render',
              blockDir,
              ...(variables === undefined ? [] : ['--variables', JSON.stringify(variables)]),
              '--output',
              videoFile,
              '--quality',
              'draft',
              '--no-browser-gpu',
              '--workers=1',
            ],
            { cwd: REPO_ROOT, timeoutMs: 180_000 },
          );
          await runGuarded(
            'ffmpeg',
            ['-y', '-ss', '2.5', '-i', videoFile, '-frames:v', '1', stillFile],
            { timeoutMs: 60_000, memoryMb: 1024 },
          );
          return readFileSync(stillFile);
        };
        const frames = {
          default: await renderFrameAtMidpoint('default'),
          persian: await renderFrameAtMidpoint('persian', {
            question: 'تو از کجا شروع می‌کنی که نتیجه بگیری؟',
            hint: 'در بخش دیدگاه‌ها بنویس',
          }),
          mixed: await renderFrameAtMidpoint('mixed', {
            question: 'نتیجه Q4 را کجا دیدی؟',
            hint: 'عدد ۱۴۰۰ و Q4',
          }),
        };
        const digests = new Map<string, string>();
        for (const [label, frameBytes] of Object.entries(frames)) {
          expect(frameBytes.subarray(0, PNG_SIGNATURE.length), label).toEqual(PNG_SIGNATURE);
          expect(frameBytes.readUInt32BE(16), `${label} width`).toBe(1080);
          expect(frameBytes.readUInt32BE(20), `${label} height`).toBe(1920);
          expect(frameBytes.length, label).toBeGreaterThan(4096);
          expect(new Set(frameBytes).size, label).toBeGreaterThan(100);
          digests.set(label, createHash('sha256').update(frameBytes).digest('hex'));
        }
        expect(digests.get('persian'), 'Persian override changes the render').not.toBe(
          digests.get('default'),
        );
        expect(digests.get('mixed'), 'mixed-script override changes the render').not.toBe(
          digests.get('default'),
        );
        expect(digests.get('mixed')).not.toBe(digests.get('persian'));
        for (const [label, expectedDigest] of Object.entries(EXPECTED_FRAME_DIGESTS)) {
          expect(digests.get(label), `${label} frame matches its expected frame`).toBe(
            expectedDigest,
          );
        }
        // Rendered-DOM check (finding 6): load the current markup in
        // the real HyperFrames browser with a Latin run in the bound
        // text, dump the DOM, and require zero stray `>` text nodes
        // plus the FSI/PDI isolation marks around the Latin run.
        const browserPathResult = await runGuarded(
          'pnpm',
          ['--filter', '@cutwright/render', 'exec', 'hyperframes', 'browser', 'path'],
          { cwd: REPO_ROOT, timeoutMs: 60_000, memoryMb: 1024 },
        );
        const browserPath = browserPathResult.stdout.trim().split('\n').at(-1) ?? '';
        expect(browserPath, 'HyperFrames browser path').not.toBe('');
        const domIndexFile = join(blockDir, 'index.html');
        const domMarkup = readFileSync(domIndexFile, 'utf8').replaceAll(
          'تو از کجا شروع می‌کنی؟',
          'نتیجه Q4 را کجا دیدی؟',
        );
        writeFileSync(domIndexFile, domMarkup, 'utf8');
        const dumpResult = await runGuarded(
          browserPath,
          [
            '--headless=new',
            '--no-sandbox',
            '--disable-gpu',
            '--virtual-time-budget=5000',
            '--dump-dom',
            pathToFileURL(domIndexFile).href,
          ],
          { timeoutMs: 60_000, memoryMb: 1024 },
        );
        const renderedMarkup = dumpResult.stdout
          .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
        expect(renderedMarkup).not.toContain('>>');
        for (const match of renderedMarkup.matchAll(/>([^<]*)</g)) {
          expect((match[1] ?? '').trim().startsWith('>'), 'stray > text node in rendered DOM').toBe(
            false,
          );
        }
        expect(renderedMarkup).toContain('\u2068Q4\u2069');
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 300_000);

  it('hash-pins a 1080x1920 golden still for every starter block (interim comparator pin)', () => {
    // The interim pin is a known stand-in, not a silent one (finding 5):
    // both this suite and the starter README carry the TODO naming the
    // lead-owned comparator work that replaces it.
    const starterReadme = readFileSync(join(REPO_ROOT, 'blocks/starter/README.md'), 'utf8');
    expect(starterReadme).toContain('TODO(#P5.05/P5.07|lead): replace the SHA-256 golden pins');
    for (const block of discoverStarterBlocks()) {
      const goldenFile = join(block.directory, 'golden.png');
      const goldenBytes = readFileSync(goldenFile);
      expect(goldenBytes.subarray(0, PNG_SIGNATURE.length), block.name).toEqual(PNG_SIGNATURE);
      // PNG IHDR carries width and height as big-endian 32-bit integers.
      expect(goldenBytes.readUInt32BE(16), `${block.name} width`).toBe(1080);
      expect(goldenBytes.readUInt32BE(20), `${block.name} height`).toBe(1920);
      const goldenSize = statSync(goldenFile).size;
      expect(goldenSize, block.name).toBeGreaterThan(1024);
      // Golden stills stay small (plan/testing.md section 3: under 200 KB).
      expect(goldenSize, block.name).toBeLessThan(200 * 1024);
      const digest = createHash('sha256').update(goldenBytes).digest('hex');
      expect(digest, block.name).toBe(GOLDEN_SHA256_BY_BLOCK.get(block.name));
    }
  });

  it('records the starter set and its font in NOTICE', () => {
    const noticeText = readFileSync(join(REPO_ROOT, 'NOTICE'), 'utf8');
    expect(noticeText).toContain('Starter blocks');
    expect(noticeText).toContain('authored starter set');
    expect(noticeText).toContain('not HyperFrames registry installs');
    expect(noticeText).toContain('Vazirmatn');
    expect(noticeText).toContain('TODO(#P5.04|lead): dedupe per-block Vazirmatn');
  });

  it('keeps vendored font licences free of trailing whitespace', () => {
    for (const block of discoverStarterBlocks()) {
      const licenceText = readFileSync(join(block.directory, 'assets/fonts/OFL.txt'), 'utf8');
      for (const line of licenceText.split('\n')) {
        expect(/[ \t]$/.test(line), `${block.name} OFL line`).toBe(false);
      }
    }
  });
});
