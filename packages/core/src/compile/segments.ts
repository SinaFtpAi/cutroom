import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import type { CueAt, Edit, Segment } from '@cutwright/schema';

import { CutwrightError } from '../findings.js';
import { frameToSeconds, secondsToFrame, toFrame } from '../time.js';
import type { Frame, Rate } from '../time.js';

import {
  AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
  AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
} from './constants.js';
import { compileError } from './errors.js';

/**
 * Resolves one edit path against the edit folder: absolute paths pass
 * through unchanged, relative paths join the edit directory, so a plan
 * never depends on the caller's working directory.
 *
 * @param editDir - Absolute folder holding `edit.yaml`.
 * @param path - Path as written in the edit.
 * @returns The resolved absolute path.
 */
export function resolveEditPath(editDir: string, path: string): string {
  return isAbsolute(path) ? path : join(editDir, path);
}

/**
 * Declares the external asset key of one source: the SHA-256 of the
 * path as written in `edit.yaml`. The key only has to name the ingest
 * input inside one plan, and hashing the written path keeps compilation
 * free of filesystem reads while staying stable across machines that
 * check out the same edit.
 *
 * @param pathAsWritten - Source path exactly as the edit writes it.
 * @returns A 64 character lowercase hex SHA-256.
 */
export function sourceAssetKey(pathAsWritten: string): string {
  return createHash('sha256').update(pathAsWritten).digest('hex');
}

/**
 * Validates the edit sources and returns them keyed by id: an empty
 * list, a duplicate id, or a blank path would make every later node
 * ambiguous, so each is a compile error at its own key path.
 *
 * @param edit - Edit spec to read sources from.
 * @returns Sources by id, keyed in edit order.
 * @throws {CutwrightError} `CR-E4601` at `sources`, `sources[i].id` or
 *   `sources[i].path`.
 */
export function indexSources(edit: Edit): Map<string, { id: string; path: string }> {
  if (edit.sources.length === 0) {
    throw compileError(
      'Edit has no sources.',
      'Add at least one source with an id and a path to edit.yaml.',
      'sources',
      {},
    );
  }
  const byId = new Map<string, { id: string; path: string }>();
  edit.sources.forEach((source, index) => {
    if (source.id.trim() === '') {
      throw compileError(
        `Source ${String(index)} has an empty id.`,
        'Give every source a non-empty id.',
        `sources[${String(index)}].id`,
        { index },
      );
    }
    if (byId.has(source.id)) {
      throw compileError(
        `Source id "${source.id}" appears twice.`,
        'Give every source a unique id.',
        `sources[${String(index)}].id`,
        { source: source.id },
      );
    }
    if (source.path.trim() === '') {
      throw compileError(
        `Source "${source.id}" has an empty path.`,
        `Set the path of source "${source.id}" to its footage file.`,
        `sources[${String(index)}].path`,
        { source: source.id },
      );
    }
    byId.set(source.id, { id: source.id, path: source.path });
  });
  return byId;
}

/**
 * One compiled camera shot: a frame span boundary plus the layout and
 * zoom the edit asked for.
 */
export interface CompiledShot {
  /** Converted start frame in source time (ceil of `at`). */
  startFrame: Frame;
  /** Camera layout id from the preset, when the shot changes it. */
  layout?: 'F' | 'S';
  /** Zoom ratio, when the shot changes it. */
  zoom?: number;
}

/**
 * One compiled segment in frame space: the source-frame span, the
 * segment's source-time skips in frames, and its camera shots.
 */
export interface CompiledSegment {
  /** Segment id, as written in `edit.yaml`. */
  id: string;
  /** Footage source id this segment is cut from. */
  source: string;
  /** Converted start frame in source time (ceil of `in`). */
  startFrame: Frame;
  /** Converted end frame in source time (floor of `out`, exclusive). */
  endFrame: Frame;
  /** Skip at the segment start, in frames. */
  skipBeforeFrames: Frame;
  /** Skip at the segment end, in frames. */
  skipAfterFrames: Frame;
  /** Whether this is a setup segment, when the edit sets it. */
  setup?: boolean;
  /** Tempo multiplier of the segment, when the edit sets one. */
  atempo?: number;
  /** Expected span in frames, when the edit records one to proof against. */
  expectFrames?: { startFrame: Frame; endFrame: Frame };
  /** Camera shots in source-time order, converted once. */
  shots: CompiledShot[];
}

/**
 * Converts one segment's source-time span to frames once: `in` rounds
 * up (ceil) and `out` rounds down (floor), the caption rule of task
 * P1.02, so the compiled span never claims a frame the source seconds
 * did not cover. An empty compiled span is a compile error at `out`.
 * This function runs long because segment, shot and skip conversions
 * share the one rate and the one key-path wording, so splitting it
 * would repeat both.
 *
 * @param segment - One edit segment in source seconds.
 * @param rate - Timeline rate from the preset.
 * @param index - Segment position in `edit.yaml`, for key paths.
 * @returns The segment in frame space.
 * @throws {CutwrightError} `CR-E4601` at the segment's `out` when the span
 *   compiles empty, or at `in`/`out` when seconds are invalid.
 */
export function compileSegment(segment: Segment, rate: Rate, index: number): CompiledSegment {
  const keyPath = `segments[${String(index)}]`;
  let startFrame: Frame;
  let endFrame: Frame;
  try {
    startFrame = secondsToFrame(segment.in, rate, 'ceil');
    endFrame = secondsToFrame(segment.out, rate, 'floor');
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw compileError(
        `Segment "${segment.id}" has an invalid time: ${error.finding.message}`,
        'Set the segment in and out to source seconds, with out after in.',
        `${keyPath}.in`,
        { segment: segment.id },
      );
    }
    throw error;
  }
  if (endFrame <= startFrame) {
    throw compileError(
      `Segment "${segment.id}" has no frames: in ${String(segment.in)} s and out ${String(segment.out)} s compile to frames ${String(startFrame)} to ${String(endFrame)} at this rate.`,
      'Widen the segment so it spans at least one frame at the preset frame rate.',
      `${keyPath}.out`,
      { segment: segment.id, startFrame, endFrame },
    );
  }
  const shots = (segment.shots ?? []).map((shot, shotIndex) => {
    let shotFrame: Frame;
    try {
      shotFrame = secondsToFrame(shot.at, rate, 'ceil');
    } catch (error) {
      if (error instanceof CutwrightError) {
        throw compileError(
          `Shot ${String(shotIndex)} of segment "${segment.id}" has an invalid time: ${error.finding.message}`,
          'Set the shot at to source seconds inside its segment.',
          `${keyPath}.shots[${String(shotIndex)}].at`,
          { segment: segment.id, shotIndex },
        );
      }
      throw error;
    }
    if (shotFrame < startFrame || shotFrame >= endFrame) {
      throw compileError(
        `Shot ${String(shotIndex)} of segment "${segment.id}" starts at ${String(shot.at)} s, outside the segment span.`,
        'Move the shot start inside its segment.',
        `${keyPath}.shots[${String(shotIndex)}].at`,
        { segment: segment.id, shotIndex },
      );
    }
    return {
      startFrame: shotFrame,
      ...(shot.layout === undefined ? {} : { layout: shot.layout }),
      ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
    } satisfies CompiledShot;
  });
  // Declared shots must strictly increase in frame space (task P3.08
  // review, finding 4): an unsorted list, or two shot times that ceil
  // to the same frame, would make the story audio chain tile a
  // zero-length or negative span and only fail mid-run. Refuse here,
  // at the offending shot, so declaredAudioShots can trust the order.
  for (let shotIndex = 1; shotIndex < shots.length; shotIndex += 1) {
    const previousShot = shots[shotIndex - 1];
    const shot = shots[shotIndex];
    if (previousShot === undefined || shot === undefined) {
      continue;
    }
    if (shot.startFrame <= previousShot.startFrame) {
      throw compileError(
        `Shot ${String(shotIndex)} of segment "${segment.id}" does not start after the previous shot: shots must be listed in source-time order and compile to distinct frames.`,
        'List the segment shots in increasing time order, and space them at least one frame apart at the preset frame rate.',
        `${keyPath}.shots[${String(shotIndex)}].at`,
        {
          segment: segment.id,
          shotIndex,
          startFrame: shot.startFrame,
          previousStartFrame: previousShot.startFrame,
        },
      );
    }
  }
  return {
    id: segment.id,
    source: segment.source,
    startFrame,
    endFrame,
    skipBeforeFrames:
      segment.skip_before_s === undefined
        ? toFrame(0)
        : secondsToFrame(segment.skip_before_s, rate, 'nearest'),
    skipAfterFrames:
      segment.skip_after_s === undefined
        ? toFrame(0)
        : secondsToFrame(segment.skip_after_s, rate, 'nearest'),
    ...(segment.setup === undefined ? {} : { setup: segment.setup }),
    ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
    ...(segment.expect === undefined
      ? {}
      : {
          expectFrames: {
            startFrame: secondsToFrame(segment.expect.in, rate, 'ceil'),
            endFrame: secondsToFrame(segment.expect.out, rate, 'floor'),
          },
        }),
    shots,
  };
}

/**
 * One cue or sound-effect anchor in frame space: a seconds anchor has
 * become a `frame` anchor, every other anchor kind passes through.
 */
export interface CompiledAnchor {
  /** Spoken word the anchor lands on, for a word anchor. */
  word?: string;
  /** Segment id the anchor lands in or on, for word and segment anchors. */
  segment?: string;
  /** Zero-based occurrence of a repeated word, for a word anchor. */
  occurrence?: number;
  /** Whether a segment anchor means the segment end. */
  segmentEnd?: boolean;
  /** Absolute timeline frame, for a frame or converted seconds anchor. */
  frame?: number;
  /** Named marker the anchor lands on, for a marker anchor. */
  marker?: string;
}

/**
 * Converts one anchor's seconds (when it carries any) to a frame once,
 * so no node param keeps a seconds time (constitution C3).
 *
 * @param at - Anchor as written in the edit.
 * @param rate - Timeline rate from the preset.
 * @returns The anchor in frame space.
 */
export function compileAnchor(at: CueAt, rate: Rate): CompiledAnchor {
  const compiled: CompiledAnchor = {
    ...(at.word === undefined ? {} : { word: at.word }),
    ...(at.segment === undefined ? {} : { segment: at.segment }),
    ...(at.occurrence === undefined ? {} : { occurrence: at.occurrence }),
    ...(at.segmentEnd === undefined ? {} : { segmentEnd: at.segmentEnd }),
    ...(at.marker === undefined ? {} : { marker: at.marker }),
  };
  if (at.frame !== undefined) {
    compiled.frame = at.frame;
  } else if (at.seconds !== undefined) {
    compiled.frame = secondsToFrame(at.seconds, rate, 'nearest');
  }
  return compiled;
}

/**
 * Validates one anchor the compiler must honour: a segment anchor (or a
 * word anchor, which names its segment too) naming an unknown segment,
 * and a marker anchor naming an unknown marker, are compile errors at
 * their own key paths. Frame and seconds anchors need no lookup.
 *
 * @param at - Anchor to validate.
 * @param keyPathPrefix - Key path of the anchor, for example `cues[0].at`.
 * @param segmentIds - Segment ids the edit declares.
 * @param markerNames - Marker names the edit declares.
 * @throws {CutwrightError} `CR-E4601` at `${keyPathPrefix}.segment` or
 *   `${keyPathPrefix}.marker`.
 */
export function validateAnchor(
  at: CueAt,
  keyPathPrefix: string,
  segmentIds: ReadonlySet<string>,
  markerNames: ReadonlySet<string>,
): void {
  if (at.segment !== undefined && !segmentIds.has(at.segment)) {
    throw compileError(
      `Anchor names unknown segment "${at.segment}".`,
      'Anchor to a segment id from the edit segments list.',
      `${keyPathPrefix}.segment`,
      { segment: at.segment },
    );
  }
  if (at.marker !== undefined && !markerNames.has(at.marker)) {
    throw compileError(
      `Anchor names unknown marker "${at.marker}".`,
      'Anchor to a marker name from the edit markers list, or add the marker.',
      `${keyPathPrefix}.marker`,
      { marker: at.marker },
    );
  }
}

/**
 * Validates every cue and sound-effect anchor of an edit.
 *
 * @param edit - Edit spec to validate.
 * @param segmentIds - Segment ids the edit declares.
 * @throws {CutwrightError} `CR-E4601` at the offending anchor's key path.
 */
export function validateAnchors(edit: Edit, segmentIds: ReadonlySet<string>): void {
  const markerNames = new Set((edit.markers ?? []).map((marker) => marker.name));
  (edit.cues ?? []).forEach((cue, cueIndex) => {
    // A disabled cue renders nothing, so its anchor is not validated:
    // toggling a cue off must not keep a stale anchor failing the compile.
    if (cue.enabled === false) {
      return;
    }
    validateAnchor(cue.at, `cues[${String(cueIndex)}].at`, segmentIds, markerNames);
  });
  (edit.sound?.sfx ?? []).forEach((effect, effectIndex) => {
    validateAnchor(effect.at, `sound.sfx[${String(effectIndex)}].at`, segmentIds, markerNames);
  });
}

/**
 * Converts one preset duration pair `[min, max]` seconds to frames once
 * at the timeline rate (nearest, ties to even), so node params carry
 * frames and never seconds (constitution C3).
 *
 * @param pair - `[min, max]` seconds from the preset.
 * @param rate - Timeline rate.
 * @returns The pair in frames as plain numbers.
 */
export function durationPairToFrames(
  pair: readonly [number, number],
  rate: Rate,
): { minFrames: number; maxFrames: number } {
  return {
    minFrames: secondsToFrame(pair[0], rate, 'nearest'),
    maxFrames: secondsToFrame(pair[1], rate, 'nearest'),
  };
}

/**
 * Converts one preset duration in seconds to frames once at the
 * timeline rate (nearest, ties to even).
 *
 * @param seconds - Duration in seconds from the preset.
 * @param rate - Timeline rate.
 * @returns The duration in frames as a plain number.
 */
export function durationToFrames(seconds: number, rate: Rate): number {
  return secondsToFrame(seconds, rate, 'nearest');
}

/**
 * Validates the declared per-shot spans of a story (task P3.08
 * review, finding 3): the timeline is the concatenation of the
 * declared segment spans (skips trimmed), and each declared camera
 * shot inside a segment starts a new span, so every shot of the
 * edit must be able to hold the per-shot fade in and fade out. The
 * audio spans themselves are not emitted (task P3.08 fix round):
 * measured cut-plan edges supersede declared boundaries at run
 * time, and the audio-chain node recomputes spans from the measured
 * timeline (its `declaredShots` blueprint below). The declared
 * tiling survives as the compile-time fade-fit proof, mirroring
 * the node's refusal before any upstream work runs, and (task
 * P3.09) as the punch node's shot spans with their declared zooms.
 * Shots at or
 * outside a trimmed segment edge collapse into that segment's span
 * for the same reason.
 *
 * @param compiledSegments - Segments already converted to frames.
 *   Their shots are strictly increasing by construction:
 *   `compileSegment` refuses unsorted or same-frame shots (task P3.08
 *   review, finding 4), so the boundaries below always tile.
 * @param rate - Timeline rate, for the fade-fit check below.
 * @returns Shot spans tiling the declared timeline from frame 0.
 * @throws {CutwrightError} `CR-E4601` at `segments[i]` when a segment's
 *   skips trim it to nothing, and at the boundary that starts a span
 *   (`segments[i]` or `segments[i].shots[j].at`) when the span cannot
 *   hold both per-shot fades, mirroring the node's `resolveShots`
 *   refusal at compile time instead of after the upstream work
 *   (task P3.08 review, finding 5).
 */
export function declaredAudioShots(
  compiledSegments: readonly CompiledSegment[],
  rate: Rate,
): { startFrame: number; endFrame: number; zoom?: number }[] {
  const shots: { startFrame: number; endFrame: number; zoom?: number }[] = [];
  let timelineFrame = 0;
  compiledSegments.forEach((segment, segmentIndex) => {
    const effectiveStartFrame = segment.startFrame + segment.skipBeforeFrames;
    const effectiveEndFrame = segment.endFrame - segment.skipAfterFrames;
    if (effectiveEndFrame <= effectiveStartFrame) {
      throw compileError(
        `Segment "${segment.id}" trims to no frames once its skips are applied.`,
        'Reduce the segment skip_before_s or skip_after_s so the segment keeps at least one frame.',
        `segments[${String(segmentIndex)}]`,
        { segment: segment.id },
      );
    }
    // Each boundary carries the key path of the edit value that starts
    // the following span, so a fade-fit refusal names the shot to fix,
    // plus that shot's zoom (task P3.09): the same tiling feeds the
    // punch params, whose spans carry the declared per-shot zoom. A
    // shot starting exactly at the trimmed segment head zooms the
    // segment's first span.
    const headShot = segment.shots.find((shot) => shot.startFrame === effectiveStartFrame);
    const boundaries: { frame: number; keyPath: string; zoom?: number }[] = [
      {
        frame: effectiveStartFrame,
        keyPath: `segments[${String(segmentIndex)}]`,
        ...(headShot?.zoom === undefined ? {} : { zoom: headShot.zoom }),
      },
    ];
    segment.shots.forEach((shot, shotIndex) => {
      if (shot.startFrame > effectiveStartFrame && shot.startFrame < effectiveEndFrame) {
        boundaries.push({
          frame: shot.startFrame,
          keyPath: `segments[${String(segmentIndex)}].shots[${String(shotIndex)}].at`,
          ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
        });
      }
    });
    boundaries.push({
      frame: effectiveEndFrame,
      keyPath: `segments[${String(segmentIndex)}].out`,
    });
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startBoundary = boundaries[boundaryIndex] ?? {
        frame: effectiveStartFrame,
        keyPath: `segments[${String(segmentIndex)}]`,
      };
      const endBoundary = boundaries[boundaryIndex + 1] ?? {
        frame: effectiveEndFrame,
        keyPath: `segments[${String(segmentIndex)}].out`,
      };
      const spanStartFrame = startBoundary.frame - effectiveStartFrame;
      const spanEndFrame = endBoundary.frame - effectiveStartFrame;
      // The node refuses a shot shorter than its two fades combined
      // (the fades would overlap on the same audio); refuse here at
      // the span's starting key path for the same reason.
      const spanSeconds = frameToSeconds(toFrame(spanEndFrame - spanStartFrame), rate);
      if (
        AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS + AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS >
        spanSeconds
      ) {
        throw compileError(
          `Shot span of ${String(spanEndFrame - spanStartFrame)} frames (${String(spanSeconds)} s) in segment "${segment.id}" cannot hold the ${String(AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS)} s fade in and ${String(AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS)} s fade out.`,
          'Lengthen the shot, or remove the shot boundary that starts this span.',
          startBoundary.keyPath,
          {
            segment: segment.id,
            startFrame: startBoundary.frame,
            endFrame: endBoundary.frame,
            shotSeconds: spanSeconds,
            fadeInSeconds: AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
            fadeOutSeconds: AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
          },
        );
      }
      shots.push({
        startFrame: timelineFrame + spanStartFrame,
        endFrame: timelineFrame + spanEndFrame,
        ...(startBoundary.zoom === undefined ? {} : { zoom: startBoundary.zoom }),
      });
    }
    timelineFrame += effectiveEndFrame - effectiveStartFrame;
  });
  return shots;
}

/**
 * Builds the declared camera-shot blueprint the story audio chain
 * carries into the node (task P3.08 fix round, finding 3): every
 * declared shot as its segment id plus its SOURCE start frame, in
 * edit order. The node maps each blueprint entry onto the measured
 * cut-plan timeline, so measured edges - not this declared list -
 * decide the timeline spans it fades.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Blueprint entries in declared order.
 */
export function declaredShotBlueprint(
  compiledSegments: readonly CompiledSegment[],
): { segmentId: string; startFrame: number }[] {
  return compiledSegments.flatMap((segment) =>
    segment.shots.map((shot) => ({
      segmentId: segment.id,
      startFrame: shot.startFrame,
    })),
  );
}

/**
 * Builds the declared camera-shot blueprint the punch node carries
 * (fix round, finding 6): every declared shot as its segment id, its
 * SOURCE start frame and its zoom. The node maps each blueprint entry
 * onto the measured cut-plan timeline, so measured segment edges, not
 * this declared list, decide the spans it punches; the declared
 * tiling would refuse `CR-E3003` against the cut input's measured
 * last frame on real footage.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Blueprint entries in declared order, zoom defaulted to 1.
 */
export function declaredPunchBlueprint(
  compiledSegments: readonly CompiledSegment[],
): { segmentId: string; startFrame: number; zoom: number }[] {
  // A segment that declares no shots is one plain shot at zoom 1 from
  // its start, so a reel without punch-ins still compiles a blueprint
  // the punch kind accepts (it refuses an empty one).
  return compiledSegments.flatMap((segment) =>
    segment.shots.length === 0
      ? [{ segmentId: segment.id, startFrame: segment.startFrame, zoom: 1 }]
      : segment.shots.map((shot) => ({
          segmentId: segment.id,
          startFrame: shot.startFrame,
          zoom: shot.zoom ?? 1,
        })),
  );
}
