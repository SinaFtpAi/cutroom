import { toFrame } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import {
  CHECK_BLACK_EDGE_CODE,
  CHECK_CAPTION_OVERLAP_CODE,
  CHECK_CONTRAST_CODE,
  CHECK_FROZEN_EDGE_CODE,
  CHECK_LOUDNESS_CODE,
  CHECK_MISSING_FONT_CODE,
  CHECK_PERSIAN_ORDER_CODE,
  CHECK_SAFE_ZONE_CODE,
  CHECK_TEXT_OVERFLOW_CODE,
  EXPORT_SAFE_ZONES,
  auditLoudness,
  auditMediaEdges,
  auditPageSnapshot,
  compositeOver,
  contrastRatio,
  expectedDirectionRuns,
  meanAbsoluteDifference,
  meanLuma,
  minimumContrastRatio,
  parseCssColor,
  parsePageSnapshot,
  rectInsideSafeZone,
  resolveExportSafeZones,
  safeZoneForPreset,
} from '../src/index.js';
import type { PageElement, PageElementStyle, PageSnapshot, PageFont } from '../src/index.js';

/** Default visible style of an audited element: white text on black. */
const STYLE: PageElementStyle = {
  color: 'rgb(255, 255, 255)',
  background: 'rgb(0, 0, 0)',
  fontSizePx: 20,
  fontWeight: 400,
  fontFamily: 'sans-serif',
  direction: 'ltr',
  unicodeBidi: 'normal',
};

/**
 * Builds one synthetic page element for the audit tests.
 *
 * @param overrides - Fields to override on the safe default.
 * @returns The element.
 */
function element(overrides: Partial<PageElement> = {}): PageElement {
  return {
    selector: '#element',
    text: 'Text',
    rect: { x: 100, y: 400, width: 500, height: 100 },
    overflowX: 0,
    overflowY: 0,
    style: { ...STYLE },
    isCaption: false,
    ...overrides,
  };
}

/**
 * Builds one synthetic page snapshot with default page geometry.
 *
 * @param elements - Visible elements in the page.
 * @param fonts - Declared fonts; none by default.
 * @returns The snapshot.
 */
function snapshot(elements: readonly PageElement[], fonts: readonly PageFont[] = []): PageSnapshot {
  return {
    page: 'fixture',
    frame: 12,
    width: 1080,
    height: 1920,
    elements,
    fonts,
  };
}

describe('check page audits', () => {
  it('reports one overflow finding with the frame, selector and still path', () => {
    const findings = auditPageSnapshot(snapshot([element({ overflowX: 40, overflowY: 2 })]), {
      safeZones: resolveExportSafeZones(undefined),
      stillPath: '/tmp/still-12.png',
    });
    expect(findings.map((item) => item.code)).toContain(CHECK_TEXT_OVERFLOW_CODE);
    const overflow = findings.find((item) => item.code === CHECK_TEXT_OVERFLOW_CODE);
    expect(overflow?.location?.frame).toBe(12);
    expect(overflow?.location?.selector).toBe('#element');
    expect(overflow?.data?.still).toBe('/tmp/still-12.png');
  });

  it('reports the safe zone violation for every export preset it leaves', () => {
    const findings = auditPageSnapshot(
      snapshot([element({ rect: { x: 0, y: 0, width: 300, height: 60 } })]),
      { safeZones: resolveExportSafeZones(['reel', 'feed45']) },
    );
    const safeZones = findings.filter((item) => item.code === CHECK_SAFE_ZONE_CODE);
    expect(safeZones).toHaveLength(2);
    expect(safeZones.map((item) => item.data?.preset)).toEqual(['reel', 'feed45']);
  });

  it('reports low contrast for caption text but passes a large bold line at the AA ratio', () => {
    const low = auditPageSnapshot(
      snapshot([
        element({
          isCaption: true,
          style: {
            ...STYLE,
            color: 'rgb(106, 106, 106)',
            background: 'rgb(122, 122, 122)',
            fontSizePx: 18,
          },
        }),
      ]),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(low.map((item) => item.code)).toContain(CHECK_CONTRAST_CODE);
    const large = auditPageSnapshot(
      snapshot([
        element({
          isCaption: true,
          style: {
            ...STYLE,
            color: 'rgb(120, 120, 120)',
            background: 'rgb(0, 0, 0)',
            fontSizePx: 32,
            fontWeight: 700,
          },
        }),
      ]),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(large.map((item) => item.code)).not.toContain(CHECK_CONTRAST_CODE);
  });

  it('skips contrast for non-caption text while the same caption fails', () => {
    const lowStyle = {
      ...STYLE,
      color: 'rgb(106, 106, 106)',
      background: 'rgb(122, 122, 122)',
      fontSizePx: 18,
    };
    const nonCaption = auditPageSnapshot(
      snapshot([element({ selector: '#card', isCaption: false, style: { ...lowStyle } })]),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(nonCaption.map((item) => item.code)).not.toContain(CHECK_CONTRAST_CODE);
    const caption = auditPageSnapshot(
      snapshot([element({ selector: '#caption', isCaption: true, style: { ...lowStyle } })]),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(caption.map((item) => item.code)).toContain(CHECK_CONTRAST_CODE);
    expect(
      caption
        .filter((item) => item.code === CHECK_CONTRAST_CODE)
        .map((item) => item.location?.selector),
    ).toEqual(['#caption']);
  });

  it('reports one contrast finding for a failing nested caption highlight', () => {
    const line = element({
      selector: '#line',
      text: 'سلام مهم خیلی خوب',
      isCaption: true,
      captionBoxId: '#line',
    });
    const failingStyle = {
      ...STYLE,
      color: 'rgb(106, 106, 106)',
      background: 'rgb(0, 0, 0)',
      fontSizePx: 18,
    };
    const firstWord = element({
      selector: '#highlight-word-1',
      text: 'مهم',
      isCaption: true,
      captionBoxId: '#line',
      style: { ...failingStyle },
    });
    const secondWord = element({
      selector: '#highlight-word-2',
      text: 'خیلی',
      isCaption: true,
      captionBoxId: '#line',
      style: { ...failingStyle },
    });
    const findings = auditPageSnapshot(snapshot([line, firstWord, secondWord]), {
      safeZones: resolveExportSafeZones(undefined),
    });
    const contrast = findings.filter((item) => item.code === CHECK_CONTRAST_CODE);
    expect(contrast).toHaveLength(1);
    expect(contrast[0]?.location?.selector).toBe('#highlight-word-1');
    expect(findings.map((item) => item.code)).not.toContain(CHECK_CAPTION_OVERLAP_CODE);
  });

  it('reports a safe-zone violation in the snapshot pixel space for a differently sized export', () => {
    const feed45 = safeZoneForPreset('feed45');
    const insideOld = element({
      selector: '#top-copy',
      rect: { x: 60, y: 120, width: 960, height: 100 },
    });
    const findings = auditPageSnapshot(snapshot([insideOld]), { safeZones: [feed45] });
    const safeZone = findings.find((item) => item.code === CHECK_SAFE_ZONE_CODE);
    expect(safeZone?.data?.preset).toBe('feed45');
    const scaled = auditPageSnapshot(
      snapshot([
        element({
          selector: '#inside-scaled',
          rect: { x: 60, y: 1300, width: 960, height: 100 },
        }),
      ]),
      { safeZones: [feed45] },
    );
    expect(scaled.map((item) => item.code)).not.toContain(CHECK_SAFE_ZONE_CODE);
  });

  it('reports wrong Persian run order when a Latin run is not isolated', () => {
    const findings = auditPageSnapshot(
      snapshot([
        element({
          text: 'سلام speed خوب',
          isCaption: true,
          style: { ...STYLE, direction: 'rtl' },
          runs: [{ text: 'سلام speed خوب', dir: 'rtl', x: 500, lineY: 400 }],
        }),
      ]),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(findings.map((item) => item.code)).toContain(CHECK_PERSIAN_ORDER_CODE);
    expect(expectedDirectionRuns('سلام speed خوب', 'rtl').map((run) => run.dir)).toEqual([
      'rtl',
      'ltr',
      'rtl',
    ]);
  });

  it('accepts the shared bidi split for ZWNJ suffixes and @ handles', () => {
    const zwnjLine = element({
      selector: '#zwnj',
      text: 'یه agent plan\u200Cت رو',
      isCaption: true,
      style: { ...STYLE, direction: 'rtl' },
      runs: [
        { text: 'یه ', dir: 'rtl', x: 800, lineY: 400 },
        { text: 'agent', dir: 'ltr', x: 500, lineY: 400 },
        { text: ' ', dir: 'rtl', x: 480, lineY: 400 },
        { text: 'plan', dir: 'ltr', x: 400, lineY: 400 },
        { text: '\u200Cت رو', dir: 'rtl', x: 300, lineY: 400 },
      ],
    });
    const handleLine = element({
      selector: '#handle',
      text: 'حساب plan@demo_codes را ببین',
      isCaption: true,
      style: { ...STYLE, direction: 'rtl' },
      runs: [
        { text: 'حساب ', dir: 'rtl', x: 800, lineY: 400 },
        { text: 'plan@demo_codes', dir: 'ltr', x: 500, lineY: 400 },
        { text: ' را ببین', dir: 'rtl', x: 300, lineY: 400 },
      ],
    });
    const findings = auditPageSnapshot(snapshot([zwnjLine, handleLine]), {
      safeZones: resolveExportSafeZones(undefined),
    });
    expect(findings.map((item) => item.code)).not.toContain(CHECK_PERSIAN_ORDER_CODE);
    expect(
      expectedDirectionRuns('یه agent plan\u200Cت رو', 'rtl').map((run) => [run.dir, run.text]),
    ).toEqual([
      ['rtl', 'یه'],
      ['ltr', 'agent'],
      ['ltr', 'plan'],
      ['rtl', '\u200Cت رو'],
    ]);
    expect(
      expectedDirectionRuns('حساب plan@demo_codes را ببین', 'rtl').map((run) => [
        run.dir,
        run.text,
      ]),
    ).toEqual([
      ['rtl', 'حساب'],
      ['ltr', 'plan@demo_codes'],
      ['rtl', 'را ببین'],
    ]);
  });

  it('keeps the LTR base direction for non-Latin runs on an LTR line', () => {
    expect(expectedDirectionRuns('hello دنیا', 'ltr')).toEqual([
      { text: 'hello دنیا', dir: 'ltr' },
    ]);
  });

  it('passes a correctly isolated Persian line and reports overlapping captions', () => {
    const isolated = element({
      text: 'سلام speed خوب',
      isCaption: true,
      style: { ...STYLE, direction: 'rtl' },
      runs: [
        { text: 'سلام ', dir: 'rtl', x: 800, lineY: 400 },
        { text: 'speed', dir: 'ltr', x: 500, lineY: 400 },
        { text: ' خوب', dir: 'rtl', x: 300, lineY: 400 },
      ],
    });
    const first = element({ selector: '#first', isCaption: true, text: 'یک' });
    const second = element({
      selector: '#second',
      isCaption: true,
      text: 'دو',
      rect: { x: 150, y: 430, width: 500, height: 100 },
    });
    const findings = auditPageSnapshot(snapshot([isolated, first, second]), {
      safeZones: resolveExportSafeZones(undefined),
    });
    expect(findings.map((item) => item.code)).not.toContain(CHECK_PERSIAN_ORDER_CODE);
    expect(findings.map((item) => item.code)).toContain(CHECK_CAPTION_OVERLAP_CODE);
  });

  it('accepts a wrapped two-line caption when x resets at the line break', () => {
    const rtl = element({
      selector: '#wrapped-rtl',
      text: 'سلام خوب دنیا زیبا',
      isCaption: true,
      style: { ...STYLE, direction: 'rtl' },
      runs: [
        { text: 'سلام ', dir: 'rtl', x: 800, lineY: 400 },
        { text: 'خوب ', dir: 'rtl', x: 650, lineY: 400 },
        { text: 'دنیا ', dir: 'rtl', x: 800, lineY: 480 },
        { text: 'زیبا', dir: 'rtl', x: 650, lineY: 480 },
      ],
    });
    const ltr = element({
      selector: '#wrapped-ltr',
      text: 'hello world test again',
      isCaption: true,
      style: { ...STYLE, direction: 'ltr' },
      runs: [
        { text: 'hello ', dir: 'ltr', x: 100, lineY: 400 },
        { text: 'world ', dir: 'ltr', x: 240, lineY: 400 },
        { text: 'test ', dir: 'ltr', x: 100, lineY: 480 },
        { text: 'again', dir: 'ltr', x: 240, lineY: 480 },
      ],
    });
    const findings = auditPageSnapshot(snapshot([rtl, ltr]), {
      safeZones: resolveExportSafeZones(undefined),
    });
    expect(findings.map((item) => item.code)).not.toContain(CHECK_PERSIAN_ORDER_CODE);
  });

  it('still reports runs in the wrong visual order on one line', () => {
    const wrong = element({
      selector: '#wrong-order',
      text: 'سلام خوب',
      isCaption: true,
      style: { ...STYLE, direction: 'rtl' },
      runs: [
        { text: 'سلام ', dir: 'rtl', x: 300, lineY: 400 },
        { text: 'خوب', dir: 'rtl', x: 600, lineY: 400 },
      ],
    });
    const findings = auditPageSnapshot(snapshot([wrong]), {
      safeZones: resolveExportSafeZones(undefined),
    });
    expect(findings.map((item) => item.code)).toContain(CHECK_PERSIAN_ORDER_CODE);
  });

  it('reports a missing font from the FontFaceSet status', () => {
    expect(
      auditPageSnapshot(snapshot([element()]), {
        safeZones: resolveExportSafeZones(undefined),
      }),
    ).toEqual([]);
    const missing = auditPageSnapshot(
      snapshot(
        [element()],
        [{ family: 'MissingFont', weight: '400', status: 'error', selector: '#element' }],
      ),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    expect(missing.map((item) => item.code)).toContain(CHECK_MISSING_FONT_CODE);
  });

  it('ignores a failed duplicate face when the same family and weight loaded', () => {
    const findings = auditPageSnapshot(
      snapshot(
        [element()],
        [
          { family: 'Vazirmatn', weight: '400', status: 'loaded' },
          { family: 'Vazirmatn', weight: 'normal', status: 'error', selector: '#element' },
          { family: 'Vazirmatn', weight: '700', status: 'error', selector: '#element' },
        ],
      ),
      { safeZones: resolveExportSafeZones(undefined) },
    );
    const missing = findings.filter((item) => item.code === CHECK_MISSING_FONT_CODE);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.data?.weight).toBe('700');
  });
});

describe('check colour and safe-zone helpers', () => {
  it('parses computed colours, composites alpha and computes WCAG contrast', () => {
    expect(parseCssColor('rgba(255, 0, 0, 0.5)')).toEqual({ r: 255, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor('not-a-colour')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    const composited = compositeOver(parseCssColor('rgba(255, 255, 255, 0.5)'), {
      r: 0,
      g: 0,
      b: 0,
      a: 1,
    });
    expect(composited).toEqual({ r: 127.5, g: 127.5, b: 127.5, a: 1 });
    expect(contrastRatio(parseCssColor('rgb(0, 0, 0)'), parseCssColor('rgb(255, 255, 255)'))).toBe(
      21,
    );
    expect(minimumContrastRatio(18, 400)).toBe(4.5);
    expect(minimumContrastRatio(32, 700)).toBe(3);
  });

  it('resolves built-in and unknown export presets and tests rectangle fit', () => {
    expect(safeZoneForPreset('feed45').width).toBe(1080);
    expect(safeZoneForPreset('unknown-custom').preset).toBe('reel');
    expect(EXPORT_SAFE_ZONES.reel?.preset).toBe('reel');
    const reel = safeZoneForPreset('reel');
    expect(rectInsideSafeZone({ x: 60, y: 240, width: 960, height: 1380 }, reel.safe)).toBe(true);
    expect(rectInsideSafeZone({ x: 0, y: 240, width: 960, height: 1380 }, reel.safe)).toBe(false);
  });
});

describe('check render media audits', () => {
  it('computes luma and frame differences', () => {
    expect(meanLuma(new Uint8Array([0, 0, 255, 255]))).toBe(127.5);
    expect(meanLuma(new Uint8Array())).toBe(0);
    expect(meanAbsoluteDifference(new Uint8Array([0, 0]), new Uint8Array([0, 10]))).toBe(5);
    expect(meanAbsoluteDifference(new Uint8Array([0]), new Uint8Array([1, 2]))).toBe(0);
  });

  it('reports black and frozen render edges with their registered codes', () => {
    const black = auditMediaEdges([
      { region: 'head', frame: toFrame(0), meanLuma: 4, differenceFromPrevious: null },
      { region: 'tail', frame: toFrame(90), meanLuma: 3, differenceFromPrevious: null },
    ]);
    expect(black.map((item) => item.code)).toEqual([CHECK_BLACK_EDGE_CODE, CHECK_BLACK_EDGE_CODE]);
    // A black frame inside the sampled head, not only frame 0, is reported once.
    const blackInsideEdge = auditMediaEdges([
      { region: 'head', frame: toFrame(0), meanLuma: 100, differenceFromPrevious: null },
      { region: 'head', frame: toFrame(1), meanLuma: 4, differenceFromPrevious: 90 },
    ]);
    expect(blackInsideEdge.map((item) => item.code)).toEqual([CHECK_BLACK_EDGE_CODE]);
    expect(blackInsideEdge[0]?.data?.frame).toBe(1);
    const frozen = auditMediaEdges([
      { region: 'head', frame: toFrame(0), meanLuma: 100, differenceFromPrevious: null },
      { region: 'head', frame: toFrame(1), meanLuma: 100, differenceFromPrevious: 0 },
    ]);
    expect(frozen.map((item) => item.code)).toEqual([CHECK_FROZEN_EDGE_CODE]);
    const clean = auditMediaEdges([
      { region: 'head', frame: toFrame(0), meanLuma: 100, differenceFromPrevious: null },
      { region: 'head', frame: toFrame(1), meanLuma: 120, differenceFromPrevious: 20 },
    ]);
    expect(clean).toEqual([]);
  });

  it('passes loudness at the target and reports a miss', () => {
    expect(
      auditLoudness(
        { integratedLufs: -14, truePeakDb: -1.6 },
        { integratedLufs: -14, truePeakDb: -1.5 },
      ),
    ).toEqual([]);
    const miss = auditLoudness(
      { integratedLufs: -10, truePeakDb: -0.5 },
      { integratedLufs: -14, truePeakDb: -1.5 },
    );
    expect(miss.map((item) => item.code)).toEqual([CHECK_LOUDNESS_CODE]);
  });
});

describe('check snapshot parser', () => {
  it('accepts the extractor shape and rejects malformed boundary values', () => {
    const parsed = parsePageSnapshot({
      page: 'fixture',
      frame: 0,
      width: 1080,
      height: 1920,
      elements: [
        {
          selector: '#x',
          text: 'Text',
          rect: { x: 0, y: 0, width: 10, height: 10 },
          overflowX: 0,
          overflowY: 0,
          style: STYLE,
          isCaption: false,
          runs: [{ text: 'Text', dir: 'ltr', x: 4, lineY: 12 }],
        },
      ],
      fonts: [],
    });
    expect(parsed.elements).toHaveLength(1);
    expect(parsed.elements[0]?.runs?.[0]?.lineY).toBe(12);
    expect(() => parsePageSnapshot({ page: 'x' })).toThrow('elements must be an array');
    expect(() =>
      parsePageSnapshot({
        page: 'x',
        frame: 0,
        width: 10,
        height: 10,
        elements: [{ selector: '#x' }],
        fonts: [],
      }),
    ).toThrow('style must be an object');
  });
});
