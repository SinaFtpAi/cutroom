import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  STILL_BROWSER_CRASH_CODE,
  STILL_PARITY_DIFF_CODE,
  assertStillsCaptured,
  browserCrashToFinding,
  checkStillParity,
} from '../src/still-parity.js';
import { makeScratchDir, makeSolidPng, removeScratchDirs } from './media-helpers.js';

/**
 * Still parity (task P7.13, R-24 build integrity): a captured still
 * must match the rendered video frame at the same frame, and a
 * browser crash is a hard stop that never silently skips stills.
 */

const scratchDirs: string[] = [];

/** Scratch folder holding the synthetic stills of this suite. */
let scratch = '';
/** Red still used as the video-frame baseline. */
let redPng = '';
/** Second red still, pixel-identical to the baseline. */
let redCopyPng = '';
/** Blue still, far from the baseline. */
let bluePng = '';

beforeAll(() => {
  scratch = makeScratchDir('still-parity');
  scratchDirs.push(scratch);
  redPng = makeSolidPng(join(scratch, 'red.png'), 'red');
  redCopyPng = makeSolidPng(join(scratch, 'red-copy.png'), 'red');
  bluePng = makeSolidPng(join(scratch, 'blue.png'), 'blue');
});

afterAll(() => {
  removeScratchDirs(scratchDirs);
});

describe('checkStillParity (P7.13)', () => {
  it('passes a still that matches the video frame', async () => {
    const findings = await checkStillParity({
      frame: 12,
      stillPath: redCopyPng,
      videoFramePath: redPng,
    });
    expect(findings).toEqual([]);
  });

  it('fails a still whose pixels differ from the video frame', async () => {
    const findings = await checkStillParity({
      frame: 12,
      stillPath: bluePng,
      videoFramePath: redPng,
    });
    expect(findings.map((item) => item.code)).toEqual([STILL_PARITY_DIFF_CODE]);
    expect(findings[0]?.location?.frame).toBe(12);
    expect(typeof findings[0]?.data?.psnrDb).toBe('number');
  });
});

describe('browser crash hard stop (P7.13)', () => {
  it('turns a browser crash into a hard-stop finding naming the error', () => {
    const finding = browserCrashToFinding(new Error('browser closed unexpectedly'));
    expect(finding.code).toBe(STILL_BROWSER_CRASH_CODE);
    expect(finding.message).toContain('browser closed unexpectedly');
  });

  it('fails every still the crashed session never captured', () => {
    const findings = assertStillsCaptured({
      expectedFrames: [0, 30, 59],
      capturedFrames: [0],
    });
    expect(findings.map((item) => item.code)).toEqual([
      STILL_BROWSER_CRASH_CODE,
      STILL_BROWSER_CRASH_CODE,
    ]);
    expect(findings.map((item) => item.location?.frame)).toEqual([30, 59]);
  });

  it('passes when every expected still was captured', () => {
    expect(assertStillsCaptured({ expectedFrames: [0, 30], capturedFrames: [30, 0] })).toEqual([]);
  });
});
