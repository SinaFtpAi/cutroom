import { readFile } from 'node:fs/promises';
import { CutwrightError, finding, flatten, rangeOf, validateTimeline } from '@cutwright/core';
import type { Rate, Stack, Timeline, Track } from '@cutwright/core';

import type { AudioChainDeclaredShotParams, AudioChainShotParams } from './audio-chain-types.js';
import { audioChainFailure } from './audio-chain-types.js';

/**
 * One span of the measured timeline's video track, in timeline
 * frames: a named media clip carries its source range, while a gap
 * carries only its timeline span (it still needs fades to tile).
 */
export interface TimelineSpan {
  /** Clip name (the segment id), absent for a gap. */
  name?: string;
  /** First timeline frame of the span. */
  timelineStartFrame: number;
  /** End timeline frame of the span (exclusive). */
  timelineEndFrame: number;
  /** Source start frame of a media clip. */
  sourceStartFrame?: number;
  /** Source end frame of a media clip (exclusive). */
  sourceEndFrame?: number;
  /** Source file path of a media clip, when the timeline carries it. */
  sourcePath?: string;
}

/**
 * Flattens the first enabled Video track of a timeline into spans in
 * play order (also consumed by the `captions` node, task P3.09, so
 * both nodes place measured clips with one placement semantics),
 * placing every child with the core timeline placement
 * (`flatten` + `rangeOf` in `@cutwright/core`) instead of re-deriving
 * positions here (task P3.08 review round 2, finding 6): one
 * placement semantics means a disabled clip still occupies its range,
 * a transition straddles the cut without advancing the cursor, an
 * adjustment clip occupies frames between media clips, and a stack
 * nested inside the track plays its tracks in sequence. Media clips
 * carry their segment name and source range; every other child
 * (gap, adjustment clip) still occupies its span so the shots tile
 * the measured timeline exactly. The cut-plan node writes one flat
 * Video track, so the general path costs nothing there and stays
 * correct for hand-built timelines.
 *
 * @param timeline - Measured timeline document.
 * @returns Spans in timeline order, empty when no Video track exists.
 */
export function timelineVideoSpans(timeline: Timeline): TimelineSpan[] {
  const findVideoTrack = (node: Stack): Track | undefined => {
    for (const child of node.children) {
      if (child.type === 'Track' && child.kind === 'Video' && child.enabled) {
        return child;
      }
      if (child.type === 'Stack') {
        const nested = findVideoTrack(child);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  };
  const videoTrack = findVideoTrack(timeline.tracks);
  if (videoTrack === undefined) {
    return [];
  }
  // Core placement is the single source of track positions: flatten
  // turns nested stacks sequential, and `rangeOf` places each child
  // (transitions excluded below because they straddle a cut instead
  // of occupying sequential time).
  const flattened = flatten(videoTrack);
  const spans: TimelineSpan[] = [];
  for (const child of flattened.children) {
    if (child.type === 'Transition') {
      continue;
    }
    const placed = rangeOf(flattened, child);
    if (child.type === 'Clip' && child.kind === 'media') {
      spans.push({
        name: child.name,
        timelineStartFrame: Number(placed.start),
        timelineEndFrame: Number(placed.end),
        sourceStartFrame: Number(child.sourceRange.start),
        sourceEndFrame: Number(child.sourceRange.end),
        ...(child.sourcePath === undefined ? {} : { sourcePath: child.sourcePath }),
      });
    } else {
      spans.push({
        timelineStartFrame: Number(placed.start),
        timelineEndFrame: Number(placed.end),
      });
    }
  }
  return spans;
}

/**
 * Recomputes audio shot spans from a measured timeline (task P3.08
 * fix round, finding 3): each measured clip starts a span, and every
 * declared camera shot strictly inside its clip's measured source
 * range starts another at the measured offset. Declared shots at or
 * outside the measured edges collapse into the clip span - measured
 * edges supersede declared ones, exactly as the compiler's declared
 * tiling collapsed shots outside trimmed segments. The result tiles
 * the measured timeline from frame 0; the builders' tiling check
 * then proves it against the probed input frame count.
 *
 * @param timeline - Measured cut-plan timeline document.
 * @param declaredShots - Declared camera shots in source frames.
 * @param expectedRate - Run rate the spans must be read at; a timeline
 *   written at another rate refuses instead of deriving spans that
 *   would put every fade at the wrong audio time (finding 6).
 * @returns Shot spans tiling the measured timeline.
 * @throws {CutwrightError} CR-E3003 when the timeline has no video
 *   clips, a declared shot names a segment the timeline lacks, or the
 *   timeline rate disagrees with `expectedRate`.
 */
export function deriveAudioShotsFromTimeline(
  timeline: Timeline,
  declaredShots: readonly AudioChainDeclaredShotParams[],
  expectedRate?: Rate,
): AudioChainShotParams[] {
  // Cross-multiplication compares speeds, so an unreduced spelling
  // such as 60/2 still matches a 30/1 run rate.
  if (
    expectedRate !== undefined &&
    timeline.rate.num * expectedRate.den !== expectedRate.num * timeline.rate.den
  ) {
    throw audioChainFailure(
      'CR-E3003',
      `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(expectedRate.num)}/${String(expectedRate.den)} fps.`,
      'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
      {
        reason: 'timeline-rate-mismatch',
        timelineRate: timeline.rate,
        expectedRate,
      },
    );
  }
  const spans = timelineVideoSpans(timeline);
  const clipNames = new Set(spans.flatMap((span) => (span.name === undefined ? [] : [span.name])));
  if (clipNames.size === 0) {
    throw audioChainFailure(
      'CR-E3003',
      'The measured timeline carries no video segments to derive audio shots from.',
      'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
      { reason: 'timeline-no-clips' },
    );
  }
  for (const declaredShot of declaredShots) {
    if (!clipNames.has(declaredShot.segmentId)) {
      throw audioChainFailure(
        'CR-E3003',
        `Declared audio shot names segment "${declaredShot.segmentId}", which the measured timeline has no segment for.`,
        'Declare shots only for segments in the edit, so the measured timeline carries their segments.',
        { segmentId: declaredShot.segmentId, reason: 'timeline-unknown-segment' },
      );
    }
  }
  const shots: AudioChainShotParams[] = [];
  for (const span of spans) {
    const boundaries = [span.timelineStartFrame];
    const { name: spanName, sourceStartFrame, sourceEndFrame } = span;
    if (spanName !== undefined && sourceStartFrame !== undefined && sourceEndFrame !== undefined) {
      const innerBoundaries = declaredShots
        .filter(
          (declaredShot) =>
            declaredShot.segmentId === spanName &&
            declaredShot.startFrame > sourceStartFrame &&
            declaredShot.startFrame < sourceEndFrame,
        )
        .map(
          (declaredShot) => span.timelineStartFrame + (declaredShot.startFrame - sourceStartFrame),
        )
        .sort((first, second) => first - second);
      for (const boundary of innerBoundaries) {
        if (boundary > (boundaries.at(-1) ?? span.timelineStartFrame)) {
          boundaries.push(boundary);
        }
      }
    }
    boundaries.push(span.timelineEndFrame);
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startFrame = boundaries[boundaryIndex] ?? span.timelineStartFrame;
      const endFrame = boundaries[boundaryIndex + 1] ?? span.timelineEndFrame;
      if (endFrame > startFrame) {
        shots.push({ startFrame, endFrame });
      }
    }
  }
  return shots;
}

/**
 * Reads and validates the measured timeline asset wired to the
 * `timeline` input: the file boundary is parsed as JSON and checked
 * with the core timeline validator, so a foreign or corrupt document
 * refuses here instead of deriving spans from a guessed shape.
 *
 * @param path - Timeline asset path.
 * @returns The validated timeline document.
 * @throws {CutwrightError} CR-E4303 when the file cannot be read;
 *   CR-E3003 when it is not valid JSON or fails timeline validation.
 */
export async function readMeasuredTimeline(path: string): Promise<Timeline> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the measured timeline file: ${path}.`,
        hint: 'Check that the timeline asset exists and is readable, then run again.',
        location: { file: path },
        data: { path, reason: 'timeline-unreadable' },
      }),
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    // Keep the parse failure as the cause, like the read-error path
    // above, so a `--debug` run shows why the document did not parse
    // (task P3.08 review round 2, finding 12).
    throw new CutwrightError(
      finding('CR-E3003', {
        message: `Measured timeline file is not valid JSON: ${path}.`,
        hint: 'Wire the timeline.json asset the cut-plan node wrote, then run again.',
        data: { path, reason: 'timeline-invalid-json' },
      }),
      { cause: error },
    );
  }
  // The core validator is the boundary check for this document: it
  // reports shape and rate problems as findings instead of guessing.
  const timeline = parsedJson as Timeline;
  const validationErrors = validateTimeline(timeline).filter((item) => item.severity === 'error');
  const firstError = validationErrors[0];
  if (firstError !== undefined) {
    throw audioChainFailure(
      'CR-E3003',
      `Measured timeline file is not a valid timeline (${firstError.code}: ${firstError.message}): ${path}.`,
      'Wire the timeline.json asset the cut-plan node wrote, then run again.',
      { path, reason: 'timeline-invalid', code: firstError.code },
    );
  }
  return timeline;
}
