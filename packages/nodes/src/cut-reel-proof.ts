import { readFile } from 'node:fs/promises';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import {
  DEFAULT_SILENCE_MIN_SECONDS,
  DEFAULT_SILENCE_NOISE_DB,
  EDGE_SILENCE_CODE,
  checkEdgeSilence,
  measureEdgeTrace,
  measureLevelWindowsDb,
  measureSilences,
} from '@cutwright/media';
import type { EdgeCheckSegment, EdgeSourceMeasurement, EdgeViolation } from '@cutwright/media';
import { z } from 'zod';

import type { CutReelClip } from './cut-reel-params.js';
import { cutReelFailure } from './cut-reel-params.js';

/**
 * One aligned word of a `words.json` document, at the boundary the
 * align tool writes: text plus source-time start and end in
 * seconds, the same shape the captions node parses.
 */
export const CutReelWordSchema = z
  .object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
  })
  .refine((word) => word.end >= word.start, {
    error: 'Aligned word end must not be before its start.',
    path: ['end'],
  });

/** The aligned-words document shape the edge proof reads. */
export const CutReelWordsDocumentSchema = z.object({ words: z.array(CutReelWordSchema) });

/**
 * Options for {@link proveTimelineEdges}.
 */
export interface ProveTimelineEdgesOptions {
  /** Clips the timeline assembles, in timeline order. */
  clips: readonly CutReelClip[];
  /** Clip names (segment ids), parallel to `clips`. */
  clipNames: readonly string[];
  /** Aligned words file the proof reads. */
  wordsPath: string;
  /** Silence threshold in dB; defaults to the preset floor. */
  silenceDb?: number | undefined;
  /** Minimum silence duration in seconds; defaults to the preset value. */
  silenceMinSeconds?: number | undefined;
  /** Timeline rate the clip frames are counted at. */
  rate: Rate;
  /** True when the clips carry audio to measure levels on. */
  hasAudio: boolean;
  /** Cancellation signal for the measurements. */
  signal: AbortSignal;
  /** Probed duration in seconds per distinct source path. */
  durationsByPath: ReadonlyMap<string, number>;
}

/**
 * Spells one edge-proof failure in plain words for its finding.
 *
 * @param violation - The first violation the proof found.
 * @returns One sentence naming what crossed the join.
 */
export function edgeViolationMessage(violation: EdgeViolation): string {
  const sideText = violation.side === 'in' ? 'in' : 'out';
  const edgeText = `${String(Number(violation.edgeSeconds.toFixed(6)))} s`;
  switch (violation.reason) {
    case 'word-across-join':
      return `Segment "${violation.segmentId}" ${sideText} edge at ${edgeText} cuts through the spoken word "${violation.wordText ?? ''}", so a word outside the take crosses the join.`;
    case 'clipped-onset':
      return `Segment "${violation.segmentId}" in edge at ${edgeText} lands inside sounding speech, so the first word onset is clipped.`;
    case 'clipped-tail':
      return `Segment "${violation.segmentId}" out edge at ${edgeText} lands inside sounding speech, so the last word tail is clipped.`;
    case 'burst-across-join':
      return `Segment "${violation.segmentId}" ${sideText} edge at ${edgeText} lets a breath, click or other burst sound across the join.`;
    case 'edges-cross':
      return `Segment "${violation.segmentId}" edges cross at ${edgeText}.`;
  }
}

/**
 * Proves every timeline clip edge against measured silence before
 * assembly (task P4.03): each distinct source is measured once for
 * silence and 20 ms level windows on its raw audio, the aligned
 * words bound the takes, and
 * the first violating edge refuses `CR-E3301` carrying the RMS
 * level trace around that edge from {@link measureEdgeTrace}, the
 * kit's hand-check row, so the operator sees the sound at the join.
 * The one `wordsPath` times one source only, so a timeline cutting
 * from more than one source file refuses `CR-E3003` instead of
 * proving the other sources against words that never sounded there.
 *
 * @param options - Clips, words path, measurement settings and signal.
 * @throws {CutwrightError} `CR-E3301` naming the first bad edge;
 *   `CR-E3003` when the clips span more than one source or the
 *   words file cannot be read as a words document; the measurement
 *   codes when ffmpeg fails.
 */
export async function proveTimelineEdges(options: ProveTimelineEdgesOptions): Promise<void> {
  const sourcePaths = [...new Set(options.clips.map((clip) => clip.sourcePath))];
  if (sourcePaths.length > 1) {
    throw cutReelFailure(
      'CR-E3003',
      `The edge proof cannot prove a timeline cutting from ${String(sourcePaths.length)} source files (${sourcePaths.join(', ')}) against one aligned words file.`,
      'Cut the reel one source at a time with that source\u2019s own words file so every edge is proved against words from its own file.',
      { sources: sourcePaths, reason: 'edge-proof-multiple-sources' },
    );
  }
  let wordsDocument: z.infer<typeof CutReelWordsDocumentSchema>;
  try {
    wordsDocument = CutReelWordsDocumentSchema.parse(
      JSON.parse(await readFile(options.wordsPath, 'utf8')) as unknown,
    );
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E3003', {
        message: `Could not read the aligned words file as a words document: ${options.wordsPath}.`,
        hint: 'Wire the words.json asset the align node wrote (a flat word list with text, start and end seconds), then run again.',
        data: { path: options.wordsPath, reason: 'words-unreadable' },
      }),
      { cause: error },
    );
  }
  const words = wordsDocument.words.map((word) => ({
    text: word.text,
    startSeconds: word.start,
    endSeconds: word.end,
  }));
  const measurements = new Map<string, EdgeSourceMeasurement>();
  for (const clip of options.clips) {
    if (measurements.has(clip.sourcePath)) {
      continue;
    }
    const durationSeconds = options.durationsByPath.get(clip.sourcePath);
    if (durationSeconds === undefined) {
      throw cutReelFailure(
        'CR-E3003',
        `Timeline segment source ${clip.sourcePath} carries no probed duration for the edge proof.`,
        'Probe the cut sources again so every segment source has a duration, then run again.',
        { path: clip.sourcePath, reason: 'edge-proof-no-duration' },
      );
    }
    const silenceReport = await measureSilences(clip.sourcePath, {
      noiseDb: options.silenceDb ?? DEFAULT_SILENCE_NOISE_DB,
      minDurationSeconds: options.silenceMinSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
      signal: options.signal,
    });
    // The 20 ms level windows ride along when the source carries
    // audio, so the proof measures word intervals and decays at
    // kit resolution instead of the 0.12 s silencedetect spans
    // (fix round: those spans merge back-to-back takes).
    const levelWindowsDb = options.hasAudio
      ? await measureLevelWindowsDb(clip.sourcePath, { signal: options.signal })
      : undefined;
    measurements.set(clip.sourcePath, {
      silences: silenceReport.spans,
      words,
      durationSeconds,
      ...(levelWindowsDb === undefined ? {} : { levelWindowsDb }),
    });
  }
  const edges: EdgeCheckSegment[] = options.clips.map((clip, clipIndex) => ({
    id: options.clipNames[clipIndex] ?? '',
    sourcePath: clip.sourcePath,
    inSeconds: frameToSeconds(toFrame(clip.startFrame), options.rate),
    outSeconds: frameToSeconds(toFrame(clip.endFrame), options.rate),
  }));
  const [firstViolation] = checkEdgeSilence(edges, measurements);
  if (firstViolation === undefined) {
    return;
  }
  const trace = await measureEdgeTrace(
    firstViolation.sourcePath,
    firstViolation.edgeSeconds,
    firstViolation.side,
    { signal: options.signal },
  );
  throw new CutwrightError(
    finding(EDGE_SILENCE_CODE, {
      message: edgeViolationMessage(firstViolation),
      location: {
        file: firstViolation.sourcePath,
        seconds: firstViolation.edgeSeconds,
        node: firstViolation.segmentId,
      },
      data: {
        segment: firstViolation.segmentId,
        side: firstViolation.side,
        reason: firstViolation.reason,
        edgeSeconds: firstViolation.edgeSeconds,
        sourcePath: firstViolation.sourcePath,
        trace,
        ...(firstViolation.wordText === undefined ? {} : { wordText: firstViolation.wordText }),
      },
    }),
  );
}
