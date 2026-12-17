import { frameToSeconds } from '@cutwright/core';
import type { Frame, NodeContext, Rate } from '@cutwright/core';
import { measureRmsDb, measureSilences, probeMedia } from '@cutwright/media';

import type { CutReport, CutReportSegment } from './cut-plan-core.js';
import type {
  CutPlanParams,
  CutPlanSegmentParams,
  CutSourceMeasurement,
  PlannedSegment,
} from './cut-plan-types.js';
import { EDGE_PROOF_WINDOW_SECONDS, cutPlanFailure } from './cut-plan-types.js';

/**
 * Rounds a seconds value to microseconds for report documents, so
 * float spellings stay byte-stable across runs.
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
export function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Lists the distinct declared `sourcePath`s of cut-plan params, in
 * first-use order: the param-referenced files the executor hashes
 * into the cache key (finding 1), so replacing a measured source at
 * the same path invalidates a stale plan. Pure and defensive (the
 * executor passes unparsed plan params): non-string, empty and
 * duplicate entries drop out. A segment resolved through the wired
 * video input declares no `sourcePath` and is already covered by
 * that input asset's hash.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns The distinct source paths to hash, in first-use order.
 */
export function cutPlanParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const segments = (params as { segments?: unknown }).segments;
  if (!Array.isArray(segments)) {
    return [];
  }
  const paths: string[] = [];
  for (const segment of segments) {
    if (typeof segment !== 'object' || segment === null) {
      continue;
    }
    const sourcePath = (segment as { sourcePath?: unknown }).sourcePath;
    if (typeof sourcePath === 'string' && sourcePath !== '' && !paths.includes(sourcePath)) {
      paths.push(sourcePath);
    }
  }
  return paths;
}

/**
 * Resolves the measurable file of every segment: its declared
 * `sourcePath` wins, then the node's single video input (the ingest
 * params-over-input precedent), else a CR-E2001 wiring error.
 *
 * @param segments - Parsed segment params.
 * @param videoInputPath - Video input asset path, when wired.
 * @returns Segments with a resolved source path each.
 * @throws {CutwrightError} CR-E2001 naming the first unresolved segment.
 */
export function resolveSegmentPaths(
  segments: readonly CutPlanSegmentParams[],
  videoInputPath: string | undefined,
): (CutPlanSegmentParams & { sourcePath: string })[] {
  return segments.map((segment) => {
    const sourcePath = segment.sourcePath ?? videoInputPath;
    if (sourcePath === undefined) {
      throw cutPlanFailure(
        'CR-E2001',
        `Segment "${segment.id}" has no source file to measure silence on.`,
        'Declare sourcePath for the segment, or connect a video asset to the video input of the cut-plan node.',
        { segment: segment.id, source: segment.source, reason: 'missing-source' },
      );
    }
    return { ...segment, sourcePath };
  });
}

/**
 * Resolves a probed file duration in seconds for planning. The probed
 * seconds win when present; otherwise `durationFrames` is counted at
 * the source video rate (`probe.frameRate`), never at the timeline
 * rate: converting source-rate frames at the timeline rate would
 * scale the duration by the rate ratio and could invent tail speech
 * past the real file end.
 *
 * @param probe - Probed duration fields of one source file.
 * @param sourcePath - File the probe came from, for the error data.
 * @returns The file duration in seconds (the caller checks it is
 *   finite and positive).
 * @throws {CutwrightError} CR-E3002 when seconds are unknown and no
 *   source frame rate exists to convert the frame count with.
 */
export function resolveSourceDurationSeconds(
  probe: {
    durationSeconds: number | null | undefined;
    durationFrames: Frame;
    frameRate: Rate | null | undefined;
  },
  sourcePath: string,
): number {
  if (probe.durationSeconds !== null && probe.durationSeconds !== undefined) {
    return probe.durationSeconds;
  }
  if (probe.frameRate !== null && probe.frameRate !== undefined) {
    return frameToSeconds(probe.durationFrames, probe.frameRate);
  }
  throw cutPlanFailure(
    'CR-E3002',
    `Media file has no usable duration to plan cuts against: ${sourcePath}.`,
    'Check that the file is a complete media file, or re-export it and try again.',
    { path: sourcePath, reason: 'no-duration' },
  );
}

/**
 * Measures one distinct source file: probes its duration and audio
 * presence, then runs the silence measurement with the preset noise
 * floor and minimum duration (converted back to seconds at the
 * timeline rate) behind the fixed 100 Hz highpass.
 *
 * @param sourcePath - File to measure.
 * @param params - Node params carrying rate and cut settings.
 * @param ctx - Node context for signal and findings.
 * @returns The planner measurement plus its report source row.
 * @throws {CutwrightError} CR-E3002 when the file has no audio stream or
 *   no usable duration; whatever probing or measuring throws.
 */
export async function measureSource(
  sourcePath: string,
  params: CutPlanParams,
  ctx: NodeContext<CutPlanParams>,
): Promise<{ measurement: CutSourceMeasurement; report: CutReport['sources'][number] }> {
  const probe = await probeMedia(sourcePath, { signal: ctx.signal });
  for (const item of probe.findings) {
    ctx.findings.add(item);
  }
  if (probe.audio === null) {
    throw cutPlanFailure(
      'CR-E3002',
      `Media file has no audio stream to measure silence on: ${sourcePath}.`,
      'Check that the file is a complete camera media file with sound, or re-export it and try again.',
      { path: sourcePath, reason: 'no-audio-stream' },
    );
  }
  const durationSeconds = resolveSourceDurationSeconds(probe, sourcePath);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw cutPlanFailure(
      'CR-E3002',
      `Media file has no usable duration to plan cuts against: ${sourcePath}.`,
      'Check that the file is a complete media file, or re-export it and try again.',
      { path: sourcePath, reason: 'no-duration' },
    );
  }
  // The preset minimum reaches `silencedetect` unchanged (finding 3):
  // quantizing 0.12 s to whole frames and back would thin or thicken
  // the detected silences at rates where it is not a whole frame count.
  const silenceMinSeconds = params.cut.silenceMinSeconds;
  const silenceReport = await measureSilences(sourcePath, {
    noiseDb: params.cut.silenceDb,
    minDurationSeconds: silenceMinSeconds,
    highpassHz: params.cut.highpassHz,
    signal: ctx.signal,
  });
  return {
    measurement: {
      sourcePath,
      durationSeconds,
      silences: silenceReport.spans,
      silenceLines: silenceReport.lines,
    },
    report: {
      sourcePath,
      durationSeconds: roundSeconds(durationSeconds),
      noiseDb: silenceReport.noiseDb,
      silenceMinSeconds: roundSeconds(silenceReport.minDurationSeconds),
      highpassHz: silenceReport.highpassHz,
      silences: silenceReport.spans,
      silenceLines: silenceReport.lines,
    },
  };
}

/**
 * Measures the RMS edge proof of one planned segment: the first and
 * last {@link EDGE_PROOF_WINDOW_SECONDS} on the raw audio, clamped to
 * the segment when it is shorter than one window. A silent window
 * reports null (the proof that the handle carries no clipped word),
 * never an invented number.
 *
 * @param segment - Planned segment to proof.
 * @param signal - Cancellation signal for the measurements.
 * @returns The report row for this segment.
 */
export async function proofSegmentEdges(
  segment: PlannedSegment,
  signal: AbortSignal,
): Promise<CutReportSegment> {
  const windowSeconds = EDGE_PROOF_WINDOW_SECONDS;
  const firstWindowEnd = Math.min(segment.inSeconds + windowSeconds, segment.outSeconds);
  const lastWindowStart = Math.max(segment.outSeconds - windowSeconds, segment.inSeconds);
  const firstRmsDb = await measureRmsDb(segment.sourcePath, {
    startSeconds: segment.inSeconds,
    endSeconds: firstWindowEnd,
    signal,
  });
  const lastRmsDb = await measureRmsDb(segment.sourcePath, {
    startSeconds: lastWindowStart,
    endSeconds: segment.outSeconds,
    signal,
  });
  return {
    id: segment.id,
    source: segment.source,
    sourcePath: segment.sourcePath,
    inFrame: segment.inFrame,
    outFrame: segment.outFrame,
    inSeconds: roundSeconds(segment.inSeconds),
    outSeconds: roundSeconds(segment.outSeconds),
    inPinned: segment.inPinned,
    outPinned: segment.outPinned,
    firstOnsetSeconds:
      segment.firstOnsetSeconds === null ? null : roundSeconds(segment.firstOnsetSeconds),
    lastOffsetSeconds:
      segment.lastOffsetSeconds === null ? null : roundSeconds(segment.lastOffsetSeconds),
    edgeProof: { windowSeconds, firstRmsDb, lastRmsDb },
  };
}
