import { finding, toFrame } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { bidiRuns } from '@cutroom/text';

import { compositeOver, contrastRatio, minimumContrastRatio, parseCssColor } from './color.js';
import { rectInsideSafeZone } from './safe-zones.js';
import {
  CHECK_CAPTION_OVERLAP_CODE,
  CHECK_CONTRAST_CODE,
  CHECK_MISSING_FONT_CODE,
  CHECK_PERSIAN_ORDER_CODE,
  CHECK_SAFE_ZONE_CODE,
  CHECK_TEXT_OVERFLOW_CODE,
} from './types.js';
import type {
  CheckRect,
  ExportSafeZone,
  PageAuditOptions,
  PageElement,
  PageRun,
  PageSnapshot,
} from './types.js';

/** Pixel tolerance for browser layout rounding in overflow and overlap checks. */
const LAYOUT_TOLERANCE_PX = 1;

/** Vertical tolerance in pixels for grouping runs that share one visual line. */
const LINE_TOLERANCE_PX = 8;

/** One expected or captured direction run for ordering comparisons. */
interface DirectionRun {
  /** Trimmed run text. */
  text: string;
  /** Run reading direction. */
  dir: 'ltr' | 'rtl';
}

/**
 * Merges adjacent runs of one direction, trims them and drops
 * whitespace-only runs, so DOM text split across highlight spans or
 * browser text nodes compares equal to the runs the caption text
 * implies. Whitespace-only runs separate two same-direction runs in
 * both the browser extractor and `bidiRuns`, so they never merge
 * across a dropped separator.
 *
 * @param runs - Runs in logical order.
 * @returns Normalised direction runs.
 */
function normalizeDirectionRuns(runs: readonly DirectionRun[]): DirectionRun[] {
  const merged: DirectionRun[] = [];
  for (const run of runs) {
    const previous = merged[merged.length - 1];
    if (previous?.dir === run.dir) {
      previous.text = `${previous.text}${run.text}`;
    } else {
      merged.push({ text: run.text, dir: run.dir });
    }
  }
  return merged
    .map((run) => ({ text: run.text.trim(), dir: run.dir }))
    .filter((run) => run.text !== '');
}

/**
 * Builds one page audit finding carrying the frame, selector and still
 * path the task requires, so every page finding points at one frame
 * and one element.
 *
 * @param code - Registered check audit code.
 * @param snapshot - Page snapshot the finding came from.
 * @param selector - CSS selector of the offending element.
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the fix.
 * @param options - Audit options with the still path for this frame.
 * @param data - Additional machine-readable detail.
 * @returns The finding.
 */
function pageFinding(
  code: string,
  snapshot: PageSnapshot,
  selector: string,
  message: string,
  hint: string,
  options: PageAuditOptions,
  data: Record<string, unknown> = {},
): Finding {
  return finding(code, {
    message,
    hint,
    location: { frame: toFrame(Math.max(0, snapshot.frame)), selector },
    data: {
      page: snapshot.page,
      frame: snapshot.frame,
      selector,
      still: options.stillPath ?? null,
      ...data,
    },
  });
}

/**
 * Tests whether two rectangles overlap by more than the layout
 * tolerance on both axes. Touching edges do not count as an overlap.
 *
 * @param first - First rectangle.
 * @param second - Second rectangle.
 * @returns True when the boxes share pixels.
 */
function rectsOverlap(first: CheckRect, second: CheckRect): boolean {
  const overlapX =
    Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  const overlapY =
    Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
  return overlapX > LAYOUT_TOLERANCE_PX && overlapY > LAYOUT_TOLERANCE_PX;
}

/**
 * Rounds a ratio to two decimals for stable finding data and tests.
 *
 * @param value - Number to round.
 * @returns The rounded number.
 */
function roundRatio(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Splits one caption text into the expected sequence of left-to-right
 * Latin runs and right-to-left runs. The browser collection yields
 * runs from the DOM; this function yields the runs the text itself
 * implies, so an unisolated Latin word inside an RTL line fails the
 * comparison (constitution C8).
 *
 * @param text - Visible caption text in DOM order.
 * @param baseDir - Direction of non-Latin runs, from the caption line.
 * @returns Expected runs with trimmed non-empty text.
 */
export function expectedDirectionRuns(
  text: string,
  baseDir: 'ltr' | 'rtl' = 'rtl',
): DirectionRun[] {
  // `bidiRuns` splits Latin sequences with the shared Persian typography
  // rules (ZWNJ suffixes, handles, connectors) and marks the rest RTL;
  // an LTR line maps those non-Latin runs onto its own base direction,
  // which is how a plain LTR caption line was compared before.
  const runs: DirectionRun[] = bidiRuns(text).map((run) => ({
    text: run.text,
    dir: run.dir === 'ltr' ? 'ltr' : baseDir,
  }));
  return normalizeDirectionRuns(runs);
}

/**
 * Merges adjacent DOM runs that share a direction and drops
 * whitespace-only runs, so a line split by highlight spans or text
 * nodes compares equal to the expected runs of its text.
 *
 * @param runs - Captured runs in DOM order.
 * @returns Normalised direction runs.
 */
function normalizeCapturedRuns(runs: readonly PageRun[]): DirectionRun[] {
  return normalizeDirectionRuns(runs.map((run) => ({ text: run.text, dir: run.dir })));
}

/**
 * Compares two direction-run lists by direction and text.
 *
 * @param expected - Expected runs from the caption text.
 * @param captured - Captured DOM runs.
 * @returns True when every run matches in order.
 */
function directionRunsMatch(
  expected: readonly DirectionRun[],
  captured: readonly DirectionRun[],
): boolean {
  if (expected.length !== captured.length) {
    return false;
  }
  return expected.every((run, index) => {
    const candidate = captured[index];
    return candidate?.dir === run.dir && candidate.text === run.text;
  });
}

/**
 * Clusters runs into visual lines by their vertical position. A wrapped
 * caption resets x at every line break, so monotonicity must be tested
 * per line rather than across the whole caption line.
 *
 * @param runs - Captured runs in DOM order.
 * @returns Runs grouped by visual line, keeping DOM order inside each line.
 */
function clusterRunsByLine(runs: readonly PageRun[]): PageRun[][] {
  const lines: PageRun[][] = [];
  const lineTops: number[] = [];
  for (const run of runs) {
    const existingIndex = lineTops.findIndex(
      (top) => Math.abs(top - run.lineY) <= LINE_TOLERANCE_PX,
    );
    const existing = existingIndex === -1 ? undefined : lines[existingIndex];
    if (existing === undefined) {
      lineTops.push(run.lineY);
      lines.push([run]);
    } else {
      existing.push(run);
    }
  }
  return lines;
}

/**
 * Checks that visible runs sit in the visual order their direction
 * implies on each visual line: right to left in an RTL line, left to
 * right in an LTR line. Skipped on a line with fewer than two distinct
 * run positions.
 *
 * @param runs - Captured runs with x positions and line tops in DOM order.
 * @param direction - Computed direction of the caption line.
 * @returns True when the positions respect the reading order on every line.
 */
function runsInVisualOrder(runs: readonly PageRun[], direction: 'ltr' | 'rtl'): boolean {
  const positioned = runs.filter((run) => run.text.trim() !== '');
  if (positioned.length < 2) {
    return true;
  }
  for (const line of clusterRunsByLine(positioned)) {
    if (line.length < 2) {
      continue;
    }
    const distinct = new Set(line.map((run) => Math.round(run.x)));
    if (distinct.size < 2) {
      continue;
    }
    for (let index = 1; index < line.length; index += 1) {
      const previous = line[index - 1];
      const current = line[index];
      if (previous === undefined || current === undefined) {
        continue;
      }
      if (
        direction === 'rtl'
          ? current.x > previous.x + LAYOUT_TOLERANCE_PX
          : current.x + LAYOUT_TOLERANCE_PX < previous.x
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Audits text overflow of every text-bearing element against its box.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Safe zones and still path.
 * @returns One finding per overflowing element.
 */
function overflowFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  for (const element of snapshot.elements) {
    if (element.text === '') {
      continue;
    }
    if (element.overflowX <= LAYOUT_TOLERANCE_PX && element.overflowY <= LAYOUT_TOLERANCE_PX) {
      continue;
    }
    findings.push(
      pageFinding(
        CHECK_TEXT_OVERFLOW_CODE,
        snapshot,
        element.selector,
        `Text in ${element.selector} overflows its box by ${String(Math.round(element.overflowX))}px across and ${String(Math.round(element.overflowY))}px down.`,
        'Shorten the line, widen the box, or reduce the font size so the text fits inside its box.',
        options,
        { overflowX: element.overflowX, overflowY: element.overflowY },
      ),
    );
  }
  return findings;
}

/**
 * Scales an export preset safe rectangle from the preset's delivery
 * pixel space into the audited snapshot's pixel space, so a page
 * generated at the preset format size is compared against every
 * export zone in the same coordinates.
 *
 * @param zone - Export safe zone in output pixels.
 * @param snapshot - Page snapshot whose width and height define the target space.
 * @returns The safe rectangle in snapshot pixels.
 */
function safeZoneInSnapshotSpace(zone: ExportSafeZone, snapshot: PageSnapshot): CheckRect {
  const scaleX = zone.width > 0 ? snapshot.width / zone.width : 1;
  const scaleY = zone.height > 0 ? snapshot.height / zone.height : 1;
  return {
    x: zone.safe.x * scaleX,
    y: zone.safe.y * scaleY,
    width: zone.safe.width * scaleX,
    height: zone.safe.height * scaleY,
  };
}

/**
 * Audits every text-bearing element against each export preset's safe
 * zone.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Export safe zones and still path.
 * @returns One finding per element and preset whose safe zone it leaves.
 */
function safeZoneFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  for (const element of snapshot.elements) {
    if (element.text === '') {
      continue;
    }
    for (const zone of options.safeZones) {
      const safe = safeZoneInSnapshotSpace(zone, snapshot);
      if (rectInsideSafeZone(element.rect, safe)) {
        continue;
      }
      findings.push(
        pageFinding(
          CHECK_SAFE_ZONE_CODE,
          snapshot,
          element.selector,
          `${element.selector} leaves the ${zone.preset} safe zone.`,
          `Move or shrink ${element.selector} so its box stays inside the ${zone.preset} safe zone.`,
          options,
          { preset: zone.preset, rect: element.rect, safeZone: safe },
        ),
      );
    }
  }
  return findings;
}

/**
 * Tests whether an element is a caption line or box root rather than a
 * nested highlight or word span inside one.
 *
 * @param element - Page element to inspect.
 * @returns True when the element starts a caption line or box.
 */
function isCaptionRoot(element: PageElement): boolean {
  if (!element.isCaption) {
    return false;
  }
  // Older synthetic snapshots omit captionBoxId; treat each caption
  // element as its own root there so overlap checks keep working.
  return element.captionBoxId === undefined || element.captionBoxId === element.selector;
}

/**
 * Audits caption text contrast against its effective background for
 * every caption element, including nested highlight and word spans
 * (task P7.01 names caption text). One defect per distinct style per
 * caption line is reported, so tokenised word spans and highlight
 * children sharing a style never duplicate the same finding.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Still path and other audit options.
 * @returns One finding per failing style on each caption line.
 */
function contrastFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  const reportedStyles = new Set<string>();
  for (const element of snapshot.elements) {
    if (element.text === '' || !element.isCaption) {
      continue;
    }
    const lineKey = element.captionBoxId ?? element.selector;
    const styleKey = [
      lineKey,
      element.style.color,
      element.style.background,
      String(element.style.fontSizePx),
      String(element.style.fontWeight),
    ].join('\u0000');
    if (reportedStyles.has(styleKey)) {
      continue;
    }
    const background = parseCssColor(element.style.background);
    const textColor = compositeOver(parseCssColor(element.style.color), background);
    const ratio = contrastRatio(textColor, background);
    const required = minimumContrastRatio(element.style.fontSizePx, element.style.fontWeight);
    if (ratio >= required) {
      continue;
    }
    reportedStyles.add(styleKey);
    findings.push(
      pageFinding(
        CHECK_CONTRAST_CODE,
        snapshot,
        element.selector,
        `Text in ${element.selector} has contrast ${String(roundRatio(ratio))}:1, below the required ${String(required)}:1.`,
        'Darken the background or lighten the text until the contrast ratio meets the WCAG AA floor.',
        options,
        {
          ratio: roundRatio(ratio),
          required,
          fontSizePx: element.style.fontSizePx,
          color: element.style.color,
          background: element.style.background,
        },
      ),
    );
  }
  return findings;
}

/**
 * Audits Persian caption run order against the runs its text implies.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Still path and other audit options.
 * @returns One finding per caption line whose DOM run order or visual order is wrong.
 */
function persianOrderFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  for (const element of snapshot.elements) {
    if (element.runs === undefined) {
      continue;
    }
    const expected = expectedDirectionRuns(element.text, element.style.direction);
    const captured = normalizeCapturedRuns(element.runs);
    const orderWrong = !directionRunsMatch(expected, captured);
    const positionWrong = !orderWrong && !runsInVisualOrder(element.runs, element.style.direction);
    if (!orderWrong && !positionWrong) {
      continue;
    }
    findings.push(
      pageFinding(
        CHECK_PERSIAN_ORDER_CODE,
        snapshot,
        element.selector,
        orderWrong
          ? `Caption ${element.selector} has DOM runs that do not match the expected Persian and Latin run order.`
          : `Caption ${element.selector} lays its runs out in the wrong visual order for its direction.`,
        'Render each Latin run as an isolated bdi with dir="ltr" inside the dir="rtl" caption line.',
        options,
        { expected, captured, direction: element.style.direction },
      ),
    );
  }
  return findings;
}

/**
 * Audits caption boxes for pairwise overlap at one frame.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Still path and other audit options.
 * @returns One finding per overlapping caption box pair.
 */
function captionOverlapFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  const boxes = snapshot.elements.filter(isCaptionRoot);
  for (let leftIndex = 0; leftIndex < boxes.length; leftIndex += 1) {
    const left = boxes[leftIndex];
    if (left === undefined) {
      continue;
    }
    for (let rightIndex = leftIndex + 1; rightIndex < boxes.length; rightIndex += 1) {
      const right = boxes[rightIndex];
      if (right === undefined || !rectsOverlap(left.rect, right.rect)) {
        continue;
      }
      findings.push(
        pageFinding(
          CHECK_CAPTION_OVERLAP_CODE,
          snapshot,
          left.selector,
          `Caption boxes ${left.selector} and ${right.selector} overlap at frame ${String(snapshot.frame)}.`,
          'Move or shorten one caption so the caption boxes no longer share pixels.',
          options,
          {
            selector: left.selector,
            otherSelector: right.selector,
            rect: left.rect,
            otherRect: right.rect,
          },
        ),
      );
    }
  }
  return findings;
}

/**
 * Normalises a CSS font weight word to its numeric string so `normal`
 * and `400` (or `bold` and `700`) compare as the same face.
 *
 * @param weight - FontFace weight as the browser reports it.
 * @returns The numeric weight string.
 */
function normalizeFontWeight(weight: string): string {
  const trimmed = weight.trim().toLowerCase();
  if (trimmed === 'normal') {
    return '400';
  }
  if (trimmed === 'bold') {
    return '700';
  }
  return trimmed;
}

/**
 * Audits declared page fonts for a failed load. A failed `@font-face`
 * whose family and weight still has a loaded face (for example the
 * layer page's own copy beside a block's duplicate declaration) is not
 * a missing font and is skipped, so one font family never reports twice.
 *
 * @param snapshot - Page snapshot at one frame.
 * @param options - Still path and other audit options.
 * @returns One finding per font family and weight with no loaded face.
 */
function missingFontFindings(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  const findings: Finding[] = [];
  const loadedFaces = new Set(
    snapshot.fonts
      .filter((font) => font.status === 'loaded')
      .map((font) => `${font.family}\u0000${normalizeFontWeight(font.weight)}`),
  );
  const reportedFaces = new Set<string>();
  for (const font of snapshot.fonts) {
    if (font.status !== 'error') {
      continue;
    }
    const faceKey = `${font.family}\u0000${normalizeFontWeight(font.weight)}`;
    if (loadedFaces.has(faceKey) || reportedFaces.has(faceKey)) {
      continue;
    }
    reportedFaces.add(faceKey);
    const selector = font.selector ?? `@font-face ${font.family}`;
    findings.push(
      pageFinding(
        CHECK_MISSING_FONT_CODE,
        snapshot,
        selector,
        `Font "${font.family}" (weight ${font.weight}) failed to load.`,
        'Add the font file named by the @font-face rule under assets/fonts, or use a font that exists.',
        options,
        { family: font.family, weight: font.weight, status: font.status },
      ),
    );
  }
  return findings;
}

/**
 * Runs every page audit on one frame snapshot: overflow, safe zones,
 * contrast, Persian run order, caption overlap and missing fonts. The
 * result order is deterministic: code order groups the findings by
 * audit, and each group keeps snapshot element order (constitution C3).
 *
 * @param snapshot - Page snapshot collected from the browser at one frame.
 * @param options - Export safe zones and still path.
 * @returns Every finding for this page and frame, possibly none.
 */
export function auditPageSnapshot(snapshot: PageSnapshot, options: PageAuditOptions): Finding[] {
  return [
    ...overflowFindings(snapshot, options),
    ...safeZoneFindings(snapshot, options),
    ...contrastFindings(snapshot, options),
    ...persianOrderFindings(snapshot, options),
    ...captionOverlapFindings(snapshot, options),
    ...missingFontFindings(snapshot, options),
  ];
}
