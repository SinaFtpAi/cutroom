import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { captionLineToHtml } from '../packages/text/src/index.js';

/**
 * Real-world parity for the series band captions (task P5.06 done-when,
 * `@real`): the eight reel 15 caption groups at frames 16, 48, 100, 152,
 * 186, 215, 244, and 2888 render through the shipped band block, are
 * composited over the matching frames of the old variant B final, and
 * the caption region must match the old final within PSNR 35 dB at every
 * one of the eight frames (the task done-when, asserted per frame with
 * the per-frame values published in the failure messages). The old
 * caption already sits in those frames at the same place, so compositing
 * ours over it keeps every background pixel identical by construction;
 * the comparison therefore measures caption placement, size, colour, and
 * shape fidelity, which is exactly what the port must preserve. That
 * compositing cannot see a missing caption at all (a transparent render
 * reproduces the old frame exactly), so each rendered still must first
 * prove real ink inside the caption crop, centred near (520, 1385),
 * before its PSNR is read.
 * Fixtures
 * live under `$CUTWRIGHT_FIXTURES` (default `/home/sina/projects/studio`);
 * a missing fixture skips the suite like the other `@real` suites.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const FIXTURES_ROOT = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 stage folder holding `data.js` (variant B caption groups). */
const STAGE_DIR = join(FIXTURES_ROOT, 'creators/sina/reels/15-twenty-times-faster/stage');
/** The old variant B final the captions must match. */
const OLD_FINAL = join(
  FIXTURES_ROOT,
  'creators/sina/reels/15-twenty-times-faster/renders/reel-15-twenty-times-faster-B.mp4',
);
/** Repository root, from `tests/`. */
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
/** The shipped band caption block folder. */
const BLOCK_DIR = join(REPO_ROOT, 'blocks', 'captions', 'band');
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
/** Reel frames whose caption groups the parity check renders. */
const PARITY_FRAMES = [16, 48, 100, 152, 186, 215, 244, 2888] as const;
/** Caption region crop: `x:y:w:h` region of the 1080x1920 frame. */
const CAPTION_CROP = { x: 60, y: 1185, w: 960, h: 400 };
/** Done-when PSNR floor for the caption region, per frame (`plan/tasks/P5.md`). */
const MIN_PSNR_DB = 35;
/** Rendered still width in pixels. */
const FRAME_WIDTH = 1080;
/** Rendered still height in pixels. */
const FRAME_HEIGHT = 1920;
/** Centre the rendered caption ink must sit near: the block's (520, 1385) anchor. */
const CAPTION_CENTRE = { x: 520, y: 1385 };
/** Allowed ink bounding-box centre offset from the anchor, in pixels. */
const CENTRE_TOLERANCE_PX = 120;
/**
 * Minimum ink pixels (alpha above the threshold) inside the caption
 * crop. The smallest reel 15 group carries over 12,000 such pixels in
 * its golden still; 2,000 leaves a wide margin under every real group
 * while a blank or clipped render (zero ink here) still fails.
 */
const MIN_INK_PIXELS = 2000;
/** Alpha value above which a rendered pixel counts as caption ink. */
const INK_ALPHA_THRESHOLD = 32;

/**
 * Ink coverage of one rendered still inside the caption crop: how
 * many pixels carry caption ink (alpha above the threshold) and where
 * their bounding box centres. Centres are NaN when nothing was found.
 */
interface RenderedInkStats {
  /** Ink pixel count inside the caption crop. */
  count: number;
  /** Bounding-box centre x in frame pixels, or NaN when empty. */
  centreX: number;
  /** Bounding-box centre y in frame pixels, or NaN when empty. */
  centreY: number;
}

/**
 * One reel 15 caption group as stored in the stage `data.js`.
 */
interface CaptionGroup {
  /** Caption text in logical order. */
  text: string;
  /** Highlight pairs `[phrase, tone]` as stored by the Studio stage. */
  hl: readonly (readonly [string, string])[];
  /** Hook size flag from the Studio group. */
  hook: boolean;
  /** First reel frame of the group. */
  f0: number;
  /** First frame after the group. */
  f1: number;
}

/**
 * Narrows an unknown JSON value to a string record.
 *
 * @param value - Parsed JSON value.
 * @param label - Fixture field path, for the failure message.
 * @returns The record.
 * @throws When the value is not a plain record.
 */
function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object in the Studio fixture`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one finite number field from a fixture record.
 *
 * @param record - Record holding the field.
 * @param label - Fixture field path, for the failure message.
 * @returns The number.
 * @throws When the field is not a finite number.
 */
function numberField(record: Record<string, unknown>, label: string): number {
  const value = record[label];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`expected ${label} to be a finite number in the Studio fixture`);
  }
  return value;
}

/**
 * Reads one string field from a fixture record.
 *
 * @param record - Record holding the field.
 * @param label - Fixture field path, for the failure message.
 * @returns The string.
 * @throws When the field is not a string.
 */
function stringField(record: Record<string, unknown>, label: string): string {
  const value = record[label];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`expected ${label} to be a non-empty string in the Studio fixture`);
  }
  return value;
}

/**
 * Loads the eight parity caption groups from the reel 15 stage data:
 * the group holding each pinned frame, exactly as the Studio stage
 * stored it (text, highlight pairs, hook flag).
 *
 * @returns The groups in `PARITY_FRAMES` order.
 * @throws When a pinned frame has no group or a field is malformed.
 */
function loadParityGroups(): CaptionGroup[] {
  const dataText = readFileSync(join(STAGE_DIR, 'data.js'), 'utf8');
  const parsed: unknown = JSON.parse(
    dataText
      .slice(dataText.indexOf('=') + 1)
      .trim()
      .replace(/;$/, ''),
  );
  const data = recordOf(parsed, 'window.DATA');
  const rawCaptions = data.captions;
  if (!Array.isArray(rawCaptions)) {
    throw new Error('expected window.DATA.captions to be a list in the Studio fixture');
  }
  const groups = rawCaptions.map((entry, index) => {
    const record = recordOf(entry, `captions[${String(index)}]`);
    const rawHighlights = record.hl;
    if (!Array.isArray(rawHighlights)) {
      throw new Error(`expected captions[${String(index)}].hl to be a list`);
    }
    const hl = rawHighlights.map((pair, pairIndex) => {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new Error(
          `expected captions[${String(index)}].hl[${String(pairIndex)}] to be a pair`,
        );
      }
      const phrase: unknown = pair[0];
      const tone: unknown = pair[1];
      if (typeof phrase !== 'string' || typeof tone !== 'string') {
        throw new Error(`expected captions[${String(index)}].hl[${String(pairIndex)}] strings`);
      }
      return [phrase, tone] as const;
    });
    return {
      text: stringField(record, 'text'),
      hl,
      hook: record.hook === true,
      f0: numberField(record, 'f0'),
      f1: numberField(record, 'f1'),
    };
  });
  return PARITY_FRAMES.map((frame) => {
    const group = groups.find((candidate) => frame >= candidate.f0 && frame < candidate.f1);
    if (group === undefined) {
      throw new Error(`no reel 15 caption group holds frame ${String(frame)}`);
    }
    return group;
  });
}

/**
 * Runs one external command to completion with captured output.
 *
 * @param command - Executable path.
 * @param args - Arguments after the executable.
 * @param label - What the command is for, in failure messages.
 * @throws When the command exits non-zero.
 */
function runChecked(command: string, args: readonly string[], label: string): void {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (exit ${String(result.status)}):\n${result.stdout}\n${result.stderr}`,
    );
  }
}

/**
 * Extracts the frame at `frame` (30 fps) from the old final as a PNG
 * still. Frames are extracted one process at a time in sequence, so
 * memory stays bounded (one 1080x1920 frame per process).
 *
 * @param frame - Reel frame number at 30 fps.
 * @param outPath - Destination PNG path.
 */
function extractOldFrame(frame: number, outPath: string): void {
  const seconds = (frame / 30).toFixed(3);
  runChecked(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      seconds,
      '-i',
      OLD_FINAL,
      '-frames:v',
      '1',
      '-threads',
      '2',
      outPath,
    ],
    `extracting old frame ${String(frame)}`,
  );
}

/**
 * Measures the rendered ink inside the caption crop of one still by
 * decoding its alpha channel through ffmpeg rawvideo (the band and
 * ASS suites decode stills the same way, so no PNG decoder is needed).
 * The crop is the same region the PSNR check reads, so ink outside it
 * (for example a wrapper anchored at double the caption centre) never
 * counts. A transparent or empty render reports zero ink here even
 * though compositing it over the old final would reproduce that frame
 * exactly, which is why the parity test asserts these stats first.
 *
 * @param rendered - Our transparent 1080x1920 caption still.
 * @returns Ink count and bounding-box centre inside the caption crop.
 * @throws When ffmpeg cannot decode the still at the expected size.
 */
function renderedInkInCaptionCrop(rendered: string): RenderedInkStats {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      rendered,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-',
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg raw decode failed for ${rendered}:\n${result.stderr.toString()}`);
  }
  const pixels: Buffer = result.stdout;
  const expectedBytes = FRAME_WIDTH * FRAME_HEIGHT * 4;
  if (pixels.length !== expectedBytes) {
    throw new Error(
      `expected ${rendered} to decode to ${String(FRAME_WIDTH)}x${String(FRAME_HEIGHT)} rgba ` +
        `(${String(expectedBytes)} bytes), got ${String(pixels.length)} bytes`,
    );
  }
  let count = 0;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = -1;
  const cropRight = CAPTION_CROP.x + CAPTION_CROP.w;
  const cropBottom = CAPTION_CROP.y + CAPTION_CROP.h;
  for (let y = CAPTION_CROP.y; y < cropBottom; y += 1) {
    for (let x = CAPTION_CROP.x; x < cropRight; x += 1) {
      const alpha = pixels[(y * FRAME_WIDTH + x) * 4 + 3] ?? 0;
      if (alpha <= INK_ALPHA_THRESHOLD) {
        continue;
      }
      count += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (count === 0) {
    return { count, centreX: Number.NaN, centreY: Number.NaN };
  }
  return { count, centreX: (minX + maxX) / 2, centreY: (minY + maxY) / 2 };
}

/**
 * Composites our transparent caption still over the old still and
 * returns the PSNR of the caption region against the old still.
 *
 * @param rendered - Our transparent 1080x1920 caption still.
 * @param oldStill - The old final frame still.
 * @returns The caption-region average PSNR in dB.
 * @throws When ffmpeg cannot composite or compare the stills.
 */
function regionPsnrDb(rendered: string, oldStill: string): number {
  const crop = `crop=${String(CAPTION_CROP.w)}:${String(CAPTION_CROP.h)}:${String(CAPTION_CROP.x)}:${String(CAPTION_CROP.y)}`;
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      oldStill,
      '-i',
      rendered,
      '-filter_complex',
      `[0:v]split[a][b];[a][1:v]overlay=0:0[comp];[comp]${crop}[ra];[b]${crop}[rb];[ra][rb]psnr`,
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  let average: string | undefined;
  for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
    average = match[1];
  }
  if (average === undefined) {
    throw new Error(`ffmpeg psnr produced no summary:\n${output}`);
  }
  return average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
}

/**
 * Renders one still per parity group through the shipped band block in
 * a single batch snapshot run (one one-second clip per group, hook
 * groups carrying the `band-hook` wrapper class).
 *
 * @param groups - The eight caption groups in frame order.
 * @param scratchRoot - Scratch folder for the project and stills.
 * @returns The rendered still path per group, in group order.
 * @throws When the block markers are missing or the snapshot fails.
 */
function captureGroupStills(groups: readonly CaptionGroup[], scratchRoot: string): string[] {
  const shipped = readFileSync(join(BLOCK_DIR, 'index.html'), 'utf8');
  const startMarker = '<!-- caption-clips:start -->';
  const endMarker = '<!-- caption-clips:end -->';
  const startIndex = shipped.indexOf(startMarker);
  const endIndex = shipped.indexOf(endMarker);
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    throw new Error('blocks/captions/band/index.html must hold caption-clips:start/end markers.');
  }
  const projectDir = join(scratchRoot, 'project');
  const projectBlockDir = join(projectDir, 'blocks', 'captions', 'band');
  mkdirSync(projectBlockDir, { recursive: true });
  symlinkSync(join(BLOCK_DIR, 'assets'), join(projectBlockDir, 'assets'), 'dir');
  const clips = groups
    .map((group, index) => {
      const spans = group.hl.map(([phrase, tone]) => ({
        start: group.text.indexOf(phrase),
        end: group.text.indexOf(phrase) + phrase.length,
        tone,
      }));
      const lineHtml = captionLineToHtml(group.text, spans);
      const wrapperClass = group.hook ? ' band-hook' : '';
      return (
        `<div id="caption-${String(index)}" class="clip caption-clip${wrapperClass}" ` +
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
  const batchHtml = patched.replaceAll(
    'data-duration="2"',
    `data-duration="${String(groups.length)}"`,
  );
  writeFileSync(join(projectBlockDir, 'index.html'), batchHtml);
  copyFileSync(join(BLOCK_DIR, 'style.css'), join(projectBlockDir, 'style.css'));
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="parity-root" data-composition-id="parity-root" data-start="0" data-duration="${String(groups.length)}" data-width="1080" data-height="1920" data-no-timeline>\n` +
    `<div id="captions-host" class="clip" data-start="0" data-duration="${String(groups.length)}" data-track-index="0" ` +
    'data-composition-id="captions-band" data-composition-src="blocks/captions/band/index.html" data-no-timeline></div>\n' +
    '</div>\n</body>\n</html>\n';
  writeFileSync(join(projectDir, 'index.html'), rootHtml);
  const outDir = join(scratchRoot, 'stills');
  const times = Array.from(groups.keys(), (index) => `${String(index)}.5`).join(',');
  runChecked(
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
    'band parity snapshot',
  );
  return groups.map((_, index) => join(outDir, `at-${String(index)}.5s.png`));
}

describe('band captions parity with the reel 15 old final (@real)', () => {
  const fixturesPresent = existsSync(join(STAGE_DIR, 'data.js')) && existsSync(OLD_FINAL);
  it.skipIf(!fixturesPresent)(
    'matches the old final within PSNR 35 dB on the caption region at 8 frames',
    () => {
      const groups = loadParityGroups();
      const scratchRoot = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'cutwright-band-real-'));
      try {
        const rendered = captureGroupStills(groups, scratchRoot);
        const psnrByFrame: number[] = [];
        for (const [index, frame] of PARITY_FRAMES.entries()) {
          const oldStill = join(scratchRoot, `old-${String(frame)}.png`);
          extractOldFrame(frame, oldStill);
          const renderedStill = rendered[index];
          if (renderedStill === undefined) {
            throw new Error(`no rendered still for frame ${String(frame)}`);
          }
          // Ink first: compositing a transparent or off-frame render
          // over the old final reproduces the old caption exactly and
          // would pass any PSNR floor, so the render itself must prove
          // ink centred at the caption anchor before PSNR is read.
          const ink = renderedInkInCaptionCrop(renderedStill);
          expect(
            ink.count,
            `frame ${String(frame)} rendered ink pixels in caption crop (centre ${String(ink.centreX)},${String(ink.centreY)})`,
          ).toBeGreaterThanOrEqual(MIN_INK_PIXELS);
          expect(
            Math.abs(ink.centreX - CAPTION_CENTRE.x),
            `frame ${String(frame)} ink centre x ${String(ink.centreX)} near ${String(CAPTION_CENTRE.x)}`,
          ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
          expect(
            Math.abs(ink.centreY - CAPTION_CENTRE.y),
            `frame ${String(frame)} ink centre y ${String(ink.centreY)} near ${String(CAPTION_CENTRE.y)}`,
          ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
          const psnr = regionPsnrDb(renderedStill, oldStill);
          psnrByFrame.push(psnr);
        }
        // Every frame must clear the done-when floor on its own; the
        // full per-frame list rides on each assertion so a failure
        // publishes all eight values, not only those before it.
        const publishedPsnr = psnrByFrame
          .map((value, index) => `${String(PARITY_FRAMES[index])}:${value.toFixed(2)}`)
          .join(', ');
        for (const [index, frame] of PARITY_FRAMES.entries()) {
          expect(
            psnrByFrame[index],
            `frame ${String(frame)} caption region PSNR vs old final (per-frame PSNR dB by frame: ${publishedPsnr})`,
          ).toBeGreaterThanOrEqual(MIN_PSNR_DB);
        }
      } finally {
        rmSync(scratchRoot, { recursive: true, force: true });
      }
    },
    900_000,
  );
});
