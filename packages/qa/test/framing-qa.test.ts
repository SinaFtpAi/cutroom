import { describe, expect, it } from 'vitest';

import {
  BACKGROUND_TREATMENT_CODE,
  CAPTION_HIGHLIGHTS_CODE,
  CUE_BEFORE_CUT_CODE,
  FIRST_FRAME_SCALE_CODE,
  HEAD_PANEL_GAP_CODE,
  LABEL_LABEL_OVERLAP_CODE,
  LABEL_PANEL_OVERLAP_CODE,
  LAYER_FOLLOWS_PICTURE_CODE,
  LABEL_SIZE_CODE,
  LIP_CAPTION_GAP_CODE,
  MATTE_ALPHA_OVERLAP_CODE,
  MATTE_SCALE_CODE,
  MOTION_JERK_CODE,
  PANEL_SIZE_CODE,
  SAFE_ZONE_FILL_CODE,
  SAME_ZOOM_SPLICE_CODE,
  STATIC_HOLD_CODE,
  UNSPOKEN_NUMBER_CODE,
  auditCuesBeforeCuts,
  auditCaptionHighlights,
  auditFirstFrameFullScale,
  auditHeadTrackGaps,
  auditLabelOverlaps,
  auditLabelSizes,
  auditLayersFollowPicture,
  auditMatteAlphaOverlap,
  auditMotionJerk,
  auditSafeZoneFill,
  auditSameZoomSplice,
  auditSingleBackgroundTreatment,
  auditSingleMatteScalePerLayout,
  auditStaticHolds,
  auditUnspokenNumbers,
} from '../src/framing-qa.js';

/**
 * Framing QA (task P7.13, R-24 lessons): matte overlap, label
 * overlaps and sizes, safe-zone fill, lip and head gaps, single
 * matte scale and background treatment, same-zoom splice,
 * first-frame scale, static holds, motion jerk, unspoken numbers,
 * cue-before-cut, no-highlights and the J-cut/L-cut layer fixture.
 * Each seeded fault must fail with its registered code.
 */

describe('auditMatteAlphaOverlap (P7.13)', () => {
  it('passes a block clear of the person and fails alpha above 0.1', () => {
    const base = {
      frame: 42,
      selector: '#panel',
      rect: { x: 60, y: 300, width: 400, height: 200 },
    };
    expect(auditMatteAlphaOverlap({ ...base, matteAlphaFraction: 0.1 })).toEqual([]);
    const findings = auditMatteAlphaOverlap({ ...base, matteAlphaFraction: 0.11 });
    expect(findings.map((item) => item.code)).toEqual([MATTE_ALPHA_OVERLAP_CODE]);
    expect(findings[0]?.location?.frame).toBe(42);
    expect(findings[0]?.data?.matteAlphaFraction).toBe(0.11);
  });
});

describe('auditLabelOverlaps (P7.13)', () => {
  it('separates label-label from label-shape overlap', () => {
    const labels = [
      { selector: '#a', rect: { x: 0, y: 0, width: 200, height: 60 } },
      { selector: '#b', rect: { x: 100, y: 30, width: 200, height: 60 } },
    ];
    const shapes = [{ selector: '#shape', rect: { x: 250, y: 45, width: 100, height: 100 } }];
    const findings = auditLabelOverlaps({ frame: 7, labels, shapes });
    expect(findings.map((item) => item.code).sort()).toEqual([
      LABEL_LABEL_OVERLAP_CODE,
      LABEL_PANEL_OVERLAP_CODE,
    ]);
  });

  it('passes touching labels', () => {
    const labels = [
      { selector: '#a', rect: { x: 0, y: 0, width: 200, height: 60 } },
      { selector: '#b', rect: { x: 200, y: 0, width: 200, height: 60 } },
    ];
    expect(auditLabelOverlaps({ frame: 7, labels, shapes: [] })).toEqual([]);
  });

  it('allows a label chip inside its own panel but flags another panel overlap', () => {
    const labels = [
      {
        selector: '#chip',
        rect: { x: 20, y: 20, width: 100, height: 40 },
        parentPanelSelector: '#card',
      },
    ];
    expect(
      auditLabelOverlaps({
        frame: 4,
        labels,
        shapes: [{ selector: '#card', rect: { x: 0, y: 0, width: 300, height: 200 } }],
      }),
    ).toEqual([]);
    const findings = auditLabelOverlaps({
      frame: 4,
      labels,
      shapes: [
        { selector: '#card', rect: { x: 0, y: 0, width: 300, height: 200 } },
        { selector: '#other-panel', rect: { x: 60, y: 10, width: 200, height: 100 } },
      ],
    });
    expect(findings.map((item) => item.code)).toEqual([LABEL_PANEL_OVERLAP_CODE]);
  });
});

describe('auditLabelSizes (P7.13)', () => {
  it('requires label text at 36 px and panel text at 32 px', () => {
    const findings = auditLabelSizes({
      frame: 3,
      labels: [
        { selector: '#label-ok', kind: 'label', fontSizePx: 36 },
        { selector: '#label-small', kind: 'label', fontSizePx: 35 },
        { selector: '#panel-ok', kind: 'panel', fontSizePx: 32 },
        { selector: '#panel-small', kind: 'panel', fontSizePx: 31 },
      ],
    });
    expect(findings.map((item) => item.code)).toEqual([LABEL_SIZE_CODE, PANEL_SIZE_CODE]);
    expect(findings.map((item) => item.data?.selector)).toEqual(['#label-small', '#panel-small']);
  });
});

describe('auditSafeZoneFill (P7.13)', () => {
  it('requires the graphic band to fill at least half the safe zone', () => {
    const safeZone = { x: 0, y: 0, width: 1000, height: 1000 };
    expect(
      auditSafeZoneFill({
        frame: 1,
        safeZone,
        bandRects: [{ x: 0, y: 0, width: 1000, height: 500 }],
      }),
    ).toEqual([]);
    const findings = auditSafeZoneFill({
      frame: 1,
      safeZone,
      bandRects: [{ x: 0, y: 0, width: 1000, height: 499 }],
    });
    expect(findings.map((item) => item.code)).toEqual([SAFE_ZONE_FILL_CODE]);
  });
});

describe('auditHeadTrackGaps (P7.13)', () => {
  it('requires 30 px from lip to caption and 40 px from head top to panel', () => {
    const findings = auditHeadTrackGaps([
      { frame: 10, lowerLipY: 1000, captionTopY: 1030, headTopY: 500, panelBottomY: 460 },
      { frame: 11, lowerLipY: 1000, captionTopY: 1029, headTopY: 500, panelBottomY: 461 },
    ]);
    expect(findings.map((item) => item.code)).toEqual([LIP_CAPTION_GAP_CODE, HEAD_PANEL_GAP_CODE]);
    expect(findings[0]?.location?.frame).toBe(11);
  });

  it('skips the head gap on frames with no panel', () => {
    expect(
      auditHeadTrackGaps([{ frame: 1, lowerLipY: 0, captionTopY: 40, headTopY: 100 }]),
    ).toEqual([]);
  });
});

describe('single treatment guards (P7.13)', () => {
  it('fails one layout measured at two matte scales', () => {
    const findings = auditSingleMatteScalePerLayout([
      { layoutId: 'F', matteScale: 1 },
      { layoutId: 'S', matteScale: 1.4 },
      { layoutId: 'F', matteScale: 1.2 },
    ]);
    expect(findings.map((item) => item.code)).toEqual([MATTE_SCALE_CODE]);
    expect(findings[0]?.data?.layoutId).toBe('F');
  });

  it('passes one matte scale per layout', () => {
    expect(
      auditSingleMatteScalePerLayout([
        { layoutId: 'F', matteScale: 1 },
        { layoutId: 'S', matteScale: 1.4 },
        { layoutId: 'F', matteScale: 1 },
      ]),
    ).toEqual([]);
  });

  it('fails a reel with two background treatments', () => {
    const findings = auditSingleBackgroundTreatment(['paper', 'paper', 'dark-room']);
    expect(findings.map((item) => item.code)).toEqual([BACKGROUND_TREATMENT_CODE]);
  });
});

describe('auditSameZoomSplice (P7.13)', () => {
  it('flags consecutive takes punched by the same zoom', () => {
    const findings = auditSameZoomSplice([
      { lineId: 'L01', zoom: 1 },
      { lineId: 'L02', zoom: 1.5 },
      { lineId: 'L03', zoom: 1.5 },
      { lineId: 'L04', zoom: 1 },
    ]);
    expect(findings.map((item) => item.code)).toEqual([SAME_ZOOM_SPLICE_CODE]);
    expect(findings[0]?.data?.fromLineId).toBe('L02');
    expect(findings[0]?.data?.toLineId).toBe('L03');
  });

  it('passes wide and punch alternation', () => {
    expect(
      auditSameZoomSplice([
        { lineId: 'L01', zoom: 1 },
        { lineId: 'L02', zoom: 1.5 },
        { lineId: 'L03', zoom: 1 },
      ]),
    ).toEqual([]);
  });
});

describe('auditFirstFrameFullScale and static holds (P7.13)', () => {
  it('requires frame 0 at full scale', () => {
    expect(auditFirstFrameFullScale([{ frame: 0, scale: 1 }])).toEqual([]);
    const findings = auditFirstFrameFullScale([{ frame: 0, scale: 1.4 }]);
    expect(findings.map((item) => item.code)).toEqual([FIRST_FRAME_SCALE_CODE]);
  });

  it('fails a static hold longer than 3 seconds', () => {
    // 30 fps: frames 0 to 91 exclusive hold for 91/30 s, over 3 s.
    const findings = auditStaticHolds([{ label: 'band', startFrame: 0, endFrame: 91 }], 30);
    expect(findings.map((item) => item.code)).toEqual([STATIC_HOLD_CODE]);
    expect(auditStaticHolds([{ label: 'band', startFrame: 0, endFrame: 90 }], 30)).toEqual([]);
  });
});

describe('auditMotionJerk (P7.13)', () => {
  it('passes steady eased motion and fails a velocity spike', () => {
    const eased = Array.from({ length: 10 }, (_, frame) => ({
      frame,
      x: frame * frame,
      y: 0,
    }));
    expect(auditMotionJerk(eased)).toEqual([]);
    const spiked = [
      { frame: 0, x: 0, y: 0 },
      { frame: 1, x: 2, y: 0 },
      { frame: 2, x: 4, y: 0 },
      { frame: 3, x: 60, y: 0 },
      { frame: 4, x: 62, y: 0 },
    ];
    const findings = auditMotionJerk(spiked);
    expect(findings.map((item) => item.code)).toEqual([MOTION_JERK_CODE]);
    expect(findings[0]?.location?.frame).toBe(3);
  });

  it('restarts acceleration at a shot cut and across a frame gap', () => {
    const cut = [
      { frame: 0, x: 0, y: 0, run: 'L01\u00000' },
      { frame: 1, x: 0, y: 0, run: 'L01\u00000' },
      { frame: 2, x: 0, y: 0, run: 'L01\u00000' },
      { frame: 3, x: 300, y: 0, run: 'L02\u00000' },
      { frame: 4, x: 300, y: 0, run: 'L02\u00000' },
      { frame: 5, x: 300, y: 0, run: 'L02\u00000' },
    ];
    expect(auditMotionJerk(cut)).toEqual([]);
    const gap = [
      { frame: 0, x: 0, y: 0 },
      { frame: 1, x: 0, y: 0 },
      { frame: 2, x: 0, y: 0 },
      { frame: 10, x: 300, y: 0 },
      { frame: 11, x: 300, y: 0 },
      { frame: 12, x: 300, y: 0 },
    ];
    expect(auditMotionJerk(gap)).toEqual([]);
  });
});

describe('auditUnspokenNumbers (P7.13)', () => {
  it('fails a caption number the transcript never speaks, in either digit script', () => {
    const findings = auditUnspokenNumbers(
      [{ lineId: 'L01', text: 'سال ۱۴۰۰ و 42 بار', source: 'caption' }],
      [
        { lineId: 'L01', text: 'سال' },
        { lineId: 'L01', text: '۱۴۰۰' },
        { lineId: 'L01', text: 'بار' },
      ],
    );
    expect(findings.map((item) => item.code)).toEqual([UNSPOKEN_NUMBER_CODE]);
    expect(findings[0]?.data?.spokenMissingNumber).toBe('42');
    expect(findings[0]?.data?.lineId).toBe('L01');
  });

  it('passes numbers the transcript speaks in the other digit script', () => {
    expect(
      auditUnspokenNumbers(
        [{ lineId: 'L01', text: 'قیمت 1400 تومان', source: 'caption' }],
        [
          { lineId: 'L01', text: 'قیمت' },
          { lineId: 'L01', text: '۱۴۰۰' },
          { lineId: 'L01', text: 'تومان' },
        ],
      ),
    ).toEqual([]);
  });

  it('ignores thousands separators in Persian and Latin caption numbers', () => {
    expect(
      auditUnspokenNumbers(
        [{ lineId: 'L01', text: 'سال ۱٬۴۰۰ و 1,400 بار', source: 'caption' }],
        [
          { lineId: 'L01', text: 'سال' },
          { lineId: 'L01', text: '۱۴۰۰' },
          { lineId: 'L01', text: 'و' },
          { lineId: 'L01', text: '1400' },
          { lineId: 'L01', text: 'بار' },
        ],
      ),
    ).toEqual([]);
    const findings = auditUnspokenNumbers(
      [{ lineId: 'L01', text: 'عدد ۱٬۴۰۰', source: 'caption' }],
      [{ lineId: 'L01', text: 'عدد' }],
    );
    expect(findings.map((item) => item.code)).toEqual([UNSPOKEN_NUMBER_CODE]);
    expect(findings[0]?.data?.spokenMissingNumber).toBe('1400');
  });

  it('fails an invented number in a graphic variable on the same line', () => {
    const findings = auditUnspokenNumbers(
      [{ lineId: 'L01', text: 'عدد 42', source: 'graphic' }],
      [{ lineId: 'L01', text: 'عدد' }],
    );
    expect(findings.map((item) => item.code)).toEqual([UNSPOKEN_NUMBER_CODE]);
    expect(findings[0]?.data?.source).toBe('graphic');
    expect(findings[0]?.data?.spokenMissingNumber).toBe('42');
  });

  it('fails a number spoken on a different line from the caption that shows it', () => {
    const findings = auditUnspokenNumbers(
      [{ lineId: 'L01', text: 'عدد 42', source: 'caption' }],
      [{ lineId: 'L02', text: '42' }],
    );
    expect(findings.map((item) => item.code)).toEqual([UNSPOKEN_NUMBER_CODE]);
    expect(findings[0]?.data?.lineId).toBe('L01');
  });
});

describe('auditCuesBeforeCuts (P7.13)', () => {
  it('flags a cue starting inside the last 150 ms before a cut', () => {
    // At 30 fps, 4 frames before the cut is 133 ms; 5 frames is 167 ms.
    const findings = auditCuesBeforeCuts(
      [
        { block: 'series/counter', startFrame: 96 },
        { block: 'series/counter', startFrame: 95 },
        { block: 'series/counter', startFrame: 100 },
      ],
      [100],
      30,
    );
    expect(findings.map((item) => item.code)).toEqual([CUE_BEFORE_CUT_CODE]);
    expect(findings[0]?.location?.frame).toBe(96);
  });
});

describe('auditCaptionHighlights (P7.13)', () => {
  it('fails a reel whose captions carry no highlights at all', () => {
    const findings = auditCaptionHighlights([
      { text: 'خط اول', highlightCount: 0 },
      { text: 'خط دوم', highlightCount: 0 },
    ]);
    expect(findings.map((item) => item.code)).toEqual([CAPTION_HIGHLIGHTS_CODE]);
  });

  it('passes when at least one caption highlights a word', () => {
    expect(
      auditCaptionHighlights([
        { text: 'خط اول', highlightCount: 0 },
        { text: 'خط دوم مهم', highlightCount: 1 },
      ]),
    ).toEqual([]);
    expect(auditCaptionHighlights([])).toEqual([]);
  });
});

describe('auditLayersFollowPicture J-cut and L-cut fixture (P7.13)', () => {
  it('passes picture layers clipped to the picture on J and L cuts', () => {
    const findings = auditLayersFollowPicture([
      {
        lineId: 'L01',
        pictureStartFrame: 90,
        pictureEndFrame: 210,
        // J-cut: the audio of this line starts 30 frames before its picture.
        audioStartFrame: 60,
        audioEndFrame: 210,
        layers: [
          { layer: 'back', startFrame: 90, endFrame: 210 },
          { layer: 'front', startFrame: 60, endFrame: 210 },
        ],
      },
      {
        lineId: 'L02',
        pictureStartFrame: 210,
        pictureEndFrame: 330,
        // L-cut: the audio of this line ends 30 frames after its picture.
        audioStartFrame: 210,
        audioEndFrame: 360,
        layers: [{ layer: 'wall', startFrame: 210, endFrame: 330 }],
      },
    ]);
    expect(findings).toEqual([]);
  });

  it('fails a panel that follows the audio lead on a J-cut', () => {
    const findings = auditLayersFollowPicture([
      {
        lineId: 'L01',
        pictureStartFrame: 90,
        pictureEndFrame: 210,
        audioStartFrame: 60,
        audioEndFrame: 210,
        layers: [{ layer: 'back', startFrame: 60, endFrame: 210 }],
      },
    ]);
    expect(findings.map((item) => item.code)).toEqual([LAYER_FOLLOWS_PICTURE_CODE]);
  });

  it('fails a panel that follows the audio tail on an L-cut', () => {
    const findings = auditLayersFollowPicture([
      {
        lineId: 'L02',
        pictureStartFrame: 210,
        pictureEndFrame: 330,
        audioStartFrame: 210,
        audioEndFrame: 360,
        layers: [{ layer: 'full', startFrame: 210, endFrame: 360 }],
      },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.data?.layer).toBe('full');
  });
});
