import { finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { CHECK_BLACK_EDGE_CODE, CHECK_FROZEN_EDGE_CODE, CHECK_LOUDNESS_CODE } from './types.js';
import type { LoudnessReading, MediaAuditOptions, MediaEdgeSample } from './types.js';

/** Mean luma at or below which a frame counts as black (about 6% of 255). */
export const DEFAULT_BLACK_LUMA_THRESHOLD = 16;

/** Mean absolute pixel difference at or below which two frames are frozen. */
export const DEFAULT_FROZEN_DIFFERENCE_THRESHOLD = 1;

/** Loudness pre-check tolerance around the preset target, in LU. */
export const LOUDNESS_PRECHECK_TOLERANCE_LU = 1;

/** True-peak pre-check tolerance above the preset ceiling, in dB. */
export const LOUDNESS_PRECHECK_TRUE_PEAK_TOLERANCE_DB = 0.5;

/** One loudness pre-check finding as measured values and target. */
export interface LoudnessTarget {
  /** Preset integrated loudness target in LUFS. */
  integratedLufs: number;
  /** Preset true-peak ceiling in dBTP. */
  truePeakDb: number;
  /** Allowed LU difference from the integrated target; defaults to 1 LU. */
  toleranceLu?: number;
  /** Allowed dB above the true-peak ceiling; defaults to 0.5 dB. */
  toleranceTruePeakDb?: number;
}

/**
 * Computes the mean luminance of one 8-bit grayscale frame.
 *
 * @param pixels - Grayscale pixels, one byte per pixel.
 * @returns Mean luma from 0 to 255; 0 for an empty frame.
 */
export function meanLuma(pixels: Uint8Array): number {
  if (pixels.length === 0) {
    return 0;
  }
  let total = 0;
  for (const value of pixels) {
    total += value;
  }
  return total / pixels.length;
}

/**
 * Computes the mean absolute pixel difference between two equally
 * sized grayscale frames, used to detect a frozen render edge.
 *
 * @param first - Earlier grayscale frame.
 * @param second - Later grayscale frame.
 * @returns Mean absolute difference, or 0 when either frame is empty.
 */
export function meanAbsoluteDifference(first: Uint8Array, second: Uint8Array): number {
  if (first.length === 0 || first.length !== second.length) {
    return 0;
  }
  let total = 0;
  for (let index = 0; index < first.length; index += 1) {
    const left = first[index] ?? 0;
    const right = second[index] ?? 0;
    total += Math.abs(left - right);
  }
  return total / first.length;
}

/**
 * Audits head and tail media samples for black and frozen frames.
 * Each region yields one black finding when the edge sample is under
 * the luma threshold, and one frozen finding when a non-black pair of
 * neighbouring edge samples differs by at most the difference
 * threshold; a black edge never doubles as a frozen finding.
 *
 * @param samples - Head and tail grayscale samples in frame order.
 * @param options - Threshold overrides.
 * @returns Media edge findings, head before tail.
 */
export function auditMediaEdges(
  samples: readonly MediaEdgeSample[],
  options: MediaAuditOptions = {},
): Finding[] {
  const blackThreshold = options.blackLumaThreshold ?? DEFAULT_BLACK_LUMA_THRESHOLD;
  const frozenThreshold = options.frozenDifferenceThreshold ?? DEFAULT_FROZEN_DIFFERENCE_THRESHOLD;
  const findings: Finding[] = [];
  for (const region of ['head', 'tail'] as const) {
    const regionSamples = samples.filter((sample) => sample.region === region);
    if (regionSamples.length === 0) {
      continue;
    }
    // A black frame anywhere in the sampled edge names the frame to
    // cut, not only the very first or last frame of the render.
    const edgeSample = regionSamples.find((sample) => sample.meanLuma <= blackThreshold);
    if (edgeSample !== undefined) {
      findings.push(
        finding(CHECK_BLACK_EDGE_CODE, {
          message: `The ${region} of the render is black at frame ${String(edgeSample.frame)} (mean luma ${String(Math.round(edgeSample.meanLuma))}).`,
          hint: 'Trim or replace the black frames at the head or tail of the final, then render it again.',
          location: { frame: toFrame(Math.max(0, edgeSample.frame)) },
          data: {
            region,
            frame: edgeSample.frame,
            meanLuma: edgeSample.meanLuma,
            blackLumaThreshold: blackThreshold,
          },
        }),
      );
      // Black is already reported; frozen on black frames would be the
      // same defect under a second code.
      continue;
    }
    for (let index = 1; index < regionSamples.length; index += 1) {
      const previous = regionSamples[index - 1];
      const current = regionSamples[index];
      if (
        previous === undefined ||
        current === undefined ||
        current.differenceFromPrevious === null ||
        current.differenceFromPrevious > frozenThreshold
      ) {
        continue;
      }
      // A black frame later in the region is owned by the black audit;
      // report only frozen pairs with real picture on both sides.
      if (previous.meanLuma <= blackThreshold || current.meanLuma <= blackThreshold) {
        continue;
      }
      findings.push(
        finding(CHECK_FROZEN_EDGE_CODE, {
          message: `The ${region} of the render freezes at frame ${String(current.frame)} (difference ${String(Math.round(current.differenceFromPrevious * 100) / 100)}).`,
          hint: 'Trim or replace the frozen frames at the head or tail of the final, then render it again.',
          location: { frame: toFrame(Math.max(0, current.frame)) },
          data: {
            region,
            frame: current.frame,
            difference: current.differenceFromPrevious,
            frozenDifferenceThreshold: frozenThreshold,
          },
        }),
      );
      break;
    }
  }
  return findings;
}

/**
 * Audits a loudness pre-check reading against the preset master target.
 *
 * @param reading - Measured integrated loudness and true peak.
 * @param target - Preset master target and tolerances.
 * @returns One finding when loudness or true peak misses the target.
 */
export function auditLoudness(reading: LoudnessReading, target: LoudnessTarget): Finding[] {
  const toleranceLu = target.toleranceLu ?? LOUDNESS_PRECHECK_TOLERANCE_LU;
  const toleranceTruePeakDb =
    target.toleranceTruePeakDb ?? LOUDNESS_PRECHECK_TRUE_PEAK_TOLERANCE_DB;
  const lufsOff = Math.abs(reading.integratedLufs - target.integratedLufs);
  const truePeakOver = reading.truePeakDb - target.truePeakDb;
  if (lufsOff <= toleranceLu && truePeakOver <= toleranceTruePeakDb) {
    return [];
  }
  return [
    finding(CHECK_LOUDNESS_CODE, {
      message:
        `The render measures ${String(reading.integratedLufs)} LUFS and ${String(reading.truePeakDb)} dBTP, ` +
        `outside the pre-check target of ${String(target.integratedLufs)} +/- ${String(toleranceLu)} LUFS and at most ${String(target.truePeakDb)} dBTP.`,
      hint: 'Re-master the final audio to the preset loudness and true-peak ceiling, then render it again.',
      data: {
        integratedLufs: reading.integratedLufs,
        truePeakDb: reading.truePeakDb,
        targetIntegratedLufs: target.integratedLufs,
        targetTruePeakDb: target.truePeakDb,
        toleranceLu,
        toleranceTruePeakDb,
      },
    }),
  ];
}
