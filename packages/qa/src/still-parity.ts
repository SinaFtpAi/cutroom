import { finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { compareImages } from './compare.js';
import type { CompareRunOptions } from './compare.js';

/**
 * Still parity and build integrity (task P7.13, R-24 lessons): a
 * captured still must match the rendered video frame at the same
 * frame, and a browser crash while capturing stills is a hard stop.
 * The pixel verdict reuses {@link compareImages} (FFmpeg PSNR at the
 * 45 dB browser-path floor of `plan/testing.md` section 3); this
 * module only turns the verdict and the crash into registered
 * `CR-E77xx` findings, so every caller reports the same codes.
 */

/** Finding code for a still whose pixels differ from its video frame. */
export const STILL_PARITY_DIFF_CODE = 'CR-E7728' as const;
/** Finding code for a browser crash that stopped still capture. */
export const STILL_BROWSER_CRASH_CODE = 'CR-E7729' as const;

/** Default PSNR floor in decibels for browser-path stills (testing section 3). */
const DEFAULT_MIN_PSNR_DB = 45;

/**
 * Options for {@link checkStillParity}.
 */
export interface StillParityOptions extends CompareRunOptions {
  /** Timeline frame both pictures claim to show. */
  frame: number;
  /** Captured still path handed to the check. */
  stillPath: string;
  /** Video frame picture path extracted from the rendered final. */
  videoFramePath: string;
  /** Lowest passing average PSNR in decibels; defaults to 45. */
  minPsnrDb?: number;
}

/**
 * Compares one captured still against the video frame rendered from
 * the same timeline frame. Identical or near-identical pictures pass
 * at the PSNR floor; anything below it reports the measured PSNR so
 * the reviewer can see how far the still drifted from the video.
 *
 * @param options - Frame, both picture paths, floor and runner options.
 * @returns One parity finding when the pictures differ, else none.
 * @throws {CutwrightError} CR-E3001 or CR-E3002 from the image comparison
 *   when either picture cannot be read or compared.
 */
export async function checkStillParity(options: StillParityOptions): Promise<Finding[]> {
  const minPsnrDb = options.minPsnrDb ?? DEFAULT_MIN_PSNR_DB;
  const result = await compareImages({
    baselinePath: options.videoFramePath,
    candidatePath: options.stillPath,
    minPsnrDb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (result.ok) {
    return [];
  }
  return [
    finding(STILL_PARITY_DIFF_CODE, {
      message: `Still at frame ${String(options.frame)} differs from the video frame (PSNR ${String(result.psnrDb)} dB, floor ${String(minPsnrDb)} dB).`,
      hint: 'Re-capture the still from the rendered final at this frame, or fix the render so the video shows what the still promised.',
      location: { frame: toFrame(Math.max(0, options.frame)) },
      data: {
        frame: options.frame,
        stillPath: options.stillPath,
        videoFramePath: options.videoFramePath,
        psnrDb: result.psnrDb,
        minPsnrDb,
      },
    }),
  ];
}

/**
 * Turns a thrown browser error into the hard-stop finding. A crash
 * during capture must never read as "no stills needed": the finding
 * names the underlying error so the failure stays actionable.
 *
 * @param error - Error thrown by the browser session.
 * @param frame - Frame being captured when the crash happened, when known.
 * @returns The crash finding.
 */
export function browserCrashToFinding(error: unknown, frame?: number): Finding {
  const detail = error instanceof Error ? error.message : String(error);
  return finding(STILL_BROWSER_CRASH_CODE, {
    message: `The check browser crashed during still capture: ${detail}`,
    hint: 'Run bash setup.sh so HyperFrames has a working Chrome browser, then run cutwright check again; missing stills are never skipped silently.',
    ...(frame === undefined ? {} : { location: { frame: toFrame(Math.max(0, frame)) } }),
    data: {
      ...(frame === undefined ? {} : { frame }),
      reason: 'browser-crash',
      error: detail,
    },
  });
}

/**
 * Input to {@link assertStillsCaptured}.
 */
export interface StillsCapturedInput {
  /** Frames the capture plan required. */
  expectedFrames: readonly number[];
  /** Frames the session actually captured. */
  capturedFrames: readonly number[];
}

/**
 * Fails every planned still frame the session never captured. This
 * is the hard stop after a crash: instead of shipping the frames it
 * managed, the check reports each missing frame by number.
 *
 * @param input - Expected and captured frame lists.
 * @returns One crash finding per missing frame, in expected order.
 */
export function assertStillsCaptured(input: StillsCapturedInput): Finding[] {
  const captured = new Set(input.capturedFrames);
  const findings: Finding[] = [];
  for (const frame of input.expectedFrames) {
    if (!captured.has(frame)) {
      findings.push(browserCrashToFinding(new Error('still was never captured'), frame));
    }
  }
  return findings;
}
