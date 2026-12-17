import { describe, expect, it } from 'vitest';

import {
  REEL_BLOCK_MISSING_CODE,
  REEL_CAPTION_MISSING_CODE,
  REEL_INOUT_MISSING_CODE,
  REEL_LAYOUT_MISSING_CODE,
  REEL_LOCAL_RENDERER_CODE,
  REEL_MOTION_MISSING_CODE,
  REEL_SOUND_CUE_MISSING_CODE,
  REEL_VARS_MISSING_CODE,
  REVIEW_SIGNOFF_CODE,
  auditReelLineCompleteness,
  auditReelLocalRenderers,
  auditReviewSignoff,
} from '../src/reel-guards.js';
import type { ReelLineRecord } from '../src/reel-guards.js';

/**
 * Reel guards (task P7.13, R-24 lessons): per-line edit-list
 * completeness, the reel-local renderer ban and the review sign-off
 * gate. Each seeded fault must fail with its registered code.
 */

/**
 * Builds one complete edit-list line; tests delete one field at a time.
 *
 * @param overrides - Fields to replace for one fixture.
 * @returns The line record.
 */
function completeLine(overrides: Partial<ReelLineRecord> = {}): ReelLineRecord {
  return {
    lineId: 'L01',
    inFrame: 0,
    outFrame: 126,
    layout: 'F',
    block: 'series/counter',
    hasBlockVars: true,
    motion: 'pop',
    soundCue: 'click-soft',
    captionOrKinetic: 'caption',
    ...overrides,
  };
}

describe('auditReelLineCompleteness (P7.13)', () => {
  it('passes a complete line', () => {
    expect(auditReelLineCompleteness([completeLine()])).toEqual([]);
  });

  it('refuses a line with no in or out frame', () => {
    const missing = auditReelLineCompleteness([completeLine({ inFrame: undefined })]);
    expect(missing.map((item) => item.code)).toEqual([REEL_INOUT_MISSING_CODE]);
    expect(missing[0]?.data?.field).toBe('inOut');
    const reversed = auditReelLineCompleteness([completeLine({ inFrame: 126, outFrame: 126 })]);
    expect(reversed.map((item) => item.code)).toEqual([REEL_INOUT_MISSING_CODE]);
  });

  it('refuses a line with no layout', () => {
    const findings = auditReelLineCompleteness([completeLine({ layout: undefined })]);
    expect(findings.map((item) => item.code)).toEqual([REEL_LAYOUT_MISSING_CODE]);
    expect(findings[0]?.data?.lineId).toBe('L01');
  });

  it('refuses a line with no graphic block, and separately a block with no vars', () => {
    const noBlock = auditReelLineCompleteness([completeLine({ block: undefined })]);
    expect(noBlock.map((item) => item.code)).toEqual([REEL_BLOCK_MISSING_CODE]);
    const noVars = auditReelLineCompleteness([completeLine({ hasBlockVars: undefined })]);
    expect(noVars.map((item) => item.code)).toEqual([REEL_VARS_MISSING_CODE]);
    expect(noVars[0]?.data?.block).toBe('series/counter');
  });

  it('refuses a line with no motion, no sound cue and no caption or kinetic', () => {
    expect(
      auditReelLineCompleteness([completeLine({ motion: undefined })]).map((item) => item.code),
    ).toEqual([REEL_MOTION_MISSING_CODE]);
    expect(
      auditReelLineCompleteness([completeLine({ soundCue: undefined })]).map((item) => item.code),
    ).toEqual([REEL_SOUND_CUE_MISSING_CODE]);
    expect(
      auditReelLineCompleteness([completeLine({ captionOrKinetic: undefined })]).map(
        (item) => item.code,
      ),
    ).toEqual([REEL_CAPTION_MISSING_CODE]);
  });

  it('reports every missing field of a bare line in one pass', () => {
    const findings = auditReelLineCompleteness([{ lineId: 'L02' }]);
    expect(findings.map((item) => item.data?.field)).toEqual([
      'inOut',
      'layout',
      'block',
      'motion',
      'soundCue',
      'captionOrKinetic',
    ]);
  });
});

describe('auditReelLocalRenderers (P7.13)', () => {
  it('fails a reel that ships render.mjs anywhere in its folder', () => {
    const findings = auditReelLocalRenderers(['reel/render.mjs', 'reel/edit.yaml']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(REEL_LOCAL_RENDERER_CODE);
    expect(findings[0]?.location?.file).toBe('reel/render.mjs');
  });

  it('passes render output and unrelated scripts', () => {
    expect(auditReelLocalRenderers(['reel/notes.mjs', 'reel/renders/final.mp4'])).toEqual([]);
  });
});

describe('auditReviewSignoff (P7.13)', () => {
  it('refuses a final with no sign-off', () => {
    const findings = auditReviewSignoff({ claimsFinal: true, approvals: [] });
    expect(findings.map((item) => item.code)).toEqual([REVIEW_SIGNOFF_CODE]);
  });

  it('refuses a final whose variant was not approved', () => {
    const findings = auditReviewSignoff({
      claimsFinal: true,
      variantId: 'cut-b',
      approvals: ['cut-a'],
    });
    expect(findings.map((item) => item.code)).toEqual([REVIEW_SIGNOFF_CODE]);
  });

  it('passes an approved final and a non-final edit', () => {
    expect(
      auditReviewSignoff({ claimsFinal: true, variantId: 'cut-a', approvals: ['cut-a'] }),
    ).toEqual([]);
    expect(auditReviewSignoff({ claimsFinal: false, approvals: [] })).toEqual([]);
  });
});
