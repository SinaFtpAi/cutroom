import type { MatteHeadRow } from './head-track.js';

import type {
  CameraDocument,
  CameraEyeTable,
  CameraPlanInput,
  CameraRow,
  CameraSegmentInput,
} from './camera-types.js';
import { cameraFailure, roundTo } from './camera-types.js';

/**
 * The take id a segment id belongs to, by the kit rule: strip the
 * lowercase take suffix letters (`a` to `h`) the edit spec adds for
 * split lines, keeping uppercase (`L14Ba` is take `L14B`, `L01B` is
 * its own take).
 *
 * @param segmentId - Segment id as written in the edit.
 * @returns The take id the segment's head rows are indexed under.
 */
export function takeIdForSegment(segmentId: string): string {
  const stripped = segmentId.replace(/[a-h]+$/, '');
  return stripped === '' ? segmentId : stripped;
}

/**
 * Resolves the output eye y for one zoom from an eye table: a scalar
 * table answers itself; a map answers its nearest zoom key. An exact
 * tie goes to the lower key (the kit `min` over ascending keys), with
 * an epsilon so binary floating point cannot flip a decimal tie.
 *
 * @param table - Scalar or zoom-to-eye-y map.
 * @param zoom - Shot zoom to resolve.
 * @returns The output eye y in output pixels.
 * @throws {CutwrightError} CR-E3502 for an empty map or non-numeric key.
 */
export function eyeYForZoom(table: CameraEyeTable, zoom: number): number {
  if (typeof table === 'number') {
    return table;
  }
  const entries = Object.entries(table)
    .map(([key, value]) => ({ keyZoom: Number(key), value }))
    .filter((entry) => Number.isFinite(entry.keyZoom))
    .sort((first, second) => first.keyZoom - second.keyZoom);
  const first = entries[0];
  if (first === undefined) {
    throw cameraFailure(
      'Camera eye table has no numeric zoom keys.',
      'Give the eye table at least one numeric zoom key, such as "1": 690.',
      { zoom, reason: 'eye-table-empty' },
    );
  }
  let best = first;
  let bestDistance = Math.abs(first.keyZoom - zoom);
  for (const entry of entries) {
    const distance = Math.abs(entry.keyZoom - zoom);
    // Strictly nearer wins; within epsilon keeps the lower key, the
    // kit's first-minimum choice over its ascending YAML keys.
    if (distance < bestDistance - 1e-9) {
      best = entry;
      bestDistance = distance;
    }
  }
  return best.value;
}

/**
 * Reads the head row for one source second of one segment, clamped
 * into the take's head range exactly like the kit `alpha_index`: a
 * source second past the take end reuses its last row instead of
 * running into the next take.
 *
 * @param input - Planner input carrying the head rows.
 * @param segment - Segment whose take offset maps the second.
 * @param srcSeconds - Source second to read.
 * @returns The head row in alpha pixels.
 * @throws {CutwrightError} CR-E3502 when the mapped row falls outside
 *   the head document.
 */
export function headRowAt(
  input: CameraPlanInput,
  segment: CameraSegmentInput,
  srcSeconds: number,
): MatteHeadRow {
  const fpsFloat = input.rate.num / input.rate.den;
  const offset = Math.round((srcSeconds - segment.headOffset.src0Seconds) * fpsFloat);
  const clamped = Math.max(0, Math.min(segment.headOffset.frames - 1, offset));
  const rowIndex = segment.headOffset.frame0 + clamped;
  const row = input.headFrames[rowIndex];
  if (row === undefined) {
    throw cameraFailure(
      `Head track has no row ${String(rowIndex)} for segment "${segment.id}" at source second ${String(srcSeconds)}.`,
      'Re-run the matte so its head rows cover every take frame the timeline uses.',
      {
        segment: segment.id,
        rowIndex,
        srcSeconds,
        reason: 'head-row-missing',
      },
    );
  }
  return row;
}

/**
 * Plans one camera row per reel frame (task P4.06). Pure: no file or
 * process access, so the shot-change, drift and clamp rules are
 * pinned by unit tests. All shot start frames of a segment are
 * computed before any end frame (the 2026-11-11 lesson): starts come
 * from the declared source seconds, then each end is the next start
 * or the segment end. Each shot anchors its eye on the head row at
 * its own first source second; the zoom drifts linearly inside the
 * shot up to the cap, or ramps to `zoomEnd` when one is declared.
 *
 * @param input - Geometry, segments and head rows to plan from.
 * @returns The camera document with one row per reel frame.
 * @throws {CutwrightError} CR-E3502 for invalid geometry, segments that
 *   do not tile the reel from frame 0, a first shot not starting at
 *   its segment, an unknown layout, a window wider than the source,
 *   or a missing head row at a shot start.
 */
export function planCameraRows(input: CameraPlanInput): CameraDocument {
  const fpsFloat = input.rate.num / input.rate.den;
  // Scalar geometry is checked once here: a zero or negative size
  // would make every window computation divide or clamp nonsense.
  if (
    !Number.isInteger(input.rate.num) ||
    input.rate.num < 1 ||
    !Number.isInteger(input.rate.den) ||
    input.rate.den < 1 ||
    !Number.isInteger(input.sourceWidth) ||
    input.sourceWidth < 1 ||
    !Number.isInteger(input.sourceHeight) ||
    input.sourceHeight < 1 ||
    !Number.isInteger(input.outputWidth) ||
    input.outputWidth < 1 ||
    !Number.isInteger(input.outputHeight) ||
    input.outputHeight < 1 ||
    !Number.isFinite(input.alphaScale) ||
    input.alphaScale <= 0 ||
    !Number.isFinite(input.driftRate) ||
    input.driftRate < 0 ||
    !Number.isFinite(input.driftCap) ||
    input.driftCap < 0 ||
    !Number.isFinite(input.eyeOffset1080) ||
    !Number.isFinite(input.eyeX)
  ) {
    throw cameraFailure(
      'Camera geometry is invalid (rate, sizes, alpha scale, drift or eye anchor).',
      'Pass a positive frame rate and picture sizes, a positive alpha scale, and nonnegative drift values.',
      { reason: 'geometry-invalid' },
    );
  }
  if (input.segments.length === 0) {
    throw cameraFailure(
      'Camera planning has no segments to plan.',
      'Wire a timeline with at least one segment, then run again.',
      { reason: 'segments-empty' },
    );
  }
  // Segments must tile the reel contiguously from frame 0: the rows
  // are one per reel frame, so a gap or overlap here is a wiring bug
  // the planner refuses instead of guessing around.
  const segmentIds = new Set<string>();
  let expectedStartFrame = 0;
  for (const segment of input.segments) {
    if (
      segment.id === '' ||
      segmentIds.has(segment.id) ||
      !Number.isInteger(segment.f0) ||
      !Number.isInteger(segment.f1) ||
      segment.f1 <= segment.f0 ||
      segment.f0 !== expectedStartFrame ||
      !Number.isFinite(segment.srcInSeconds) ||
      segment.srcInSeconds < 0 ||
      !Number.isInteger(segment.headOffset.frame0) ||
      segment.headOffset.frame0 < 0 ||
      !Number.isInteger(segment.headOffset.frames) ||
      segment.headOffset.frames < 1 ||
      !Number.isFinite(segment.headOffset.src0Seconds)
    ) {
      throw cameraFailure(
        `Segment "${segment.id}" has an invalid span or does not continue the reel at frame ${String(expectedStartFrame)}.`,
        'Pass segments in reel order, tiling contiguously from frame 0 with whole frame spans.',
        {
          segment: segment.id,
          f0: segment.f0,
          f1: segment.f1,
          expectedStartFrame,
          reason: 'segment-span-invalid',
        },
      );
    }
    segmentIds.add(segment.id);
    expectedStartFrame = segment.f1;
  }

  const rows: CameraRow[] = [];
  for (const segment of input.segments) {
    if (segment.shots.length === 0) {
      throw cameraFailure(
        `Segment "${segment.id}" declares no camera shots.`,
        'Declare at least one shot per segment, starting at the segment start.',
        { segment: segment.id, reason: 'shots-empty' },
      );
    }
    // Every shot start frame first (2026-11-11 lesson), only then
    // ends: an end derived inside the start loop read the next
    // shot's still-zero start and collapsed the first shot.
    const shotStarts: number[] = [];
    let previousSrcSeconds = Number.NEGATIVE_INFINITY;
    for (const [shotIndex, shot] of segment.shots.entries()) {
      // Widened to string first: direct callers can hand in a layout
      // the typed union never allows, and that must refuse here.
      const layoutValue: string = shot.layout;
      if (
        (layoutValue !== 'F' && layoutValue !== 'S' && layoutValue !== 'P') ||
        !Number.isFinite(shot.zoom) ||
        shot.zoom <= 0 ||
        (shot.zoomEnd !== undefined && (!Number.isFinite(shot.zoomEnd) || shot.zoomEnd <= 0)) ||
        !Number.isFinite(shot.srcSeconds) ||
        shot.srcSeconds < segment.srcInSeconds - 1e-9 ||
        shot.srcSeconds <= previousSrcSeconds
      ) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" has an invalid layout, zoom or start second.`,
          'Declare shots in source-second order with layout F, S or P and a positive zoom.',
          {
            segment: segment.id,
            shot: shotIndex,
            layout: shot.layout,
            zoom: shot.zoom,
            reason: 'shot-invalid',
          },
        );
      }
      previousSrcSeconds = shot.srcSeconds;
      shotStarts.push(segment.f0 + Math.round((shot.srcSeconds - segment.srcInSeconds) * fpsFloat));
    }
    const firstShot = segment.shots[0];
    const firstShotStart = shotStarts[0];
    if (firstShot === undefined || firstShotStart !== segment.f0) {
      throw cameraFailure(
        `First shot of segment "${segment.id}" starts at reel frame ${String(firstShotStart)}, not at the segment start ${String(segment.f0)}.`,
        'Start the first declared shot at the segment source start.',
        {
          segment: segment.id,
          shotStartFrame: firstShotStart,
          segmentStartFrame: segment.f0,
          reason: 'first-shot-not-at-segment-start',
        },
      );
    }
    for (const [shotIndex, shotStart] of shotStarts.entries()) {
      if (shotIndex === 0) {
        continue;
      }
      const previousStart = shotStarts[shotIndex - 1] ?? segment.f0;
      if (shotStart <= previousStart || shotStart >= segment.f1) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" starts at reel frame ${String(shotStart)}, which is not strictly inside the segment.`,
          'Move the shot start inside the segment, after the previous shot start.',
          {
            segment: segment.id,
            shot: shotIndex,
            shotStartFrame: shotStart,
            reason: 'shot-start-outside-segment',
          },
        );
      }
    }

    // Anchors: each shot fixes its eye source point from the head row
    // at its own start (the kit `_anchor`), once per shot, not per
    // frame, so the window only moves as the zoom drifts.
    const line = segment.line ?? takeIdForSegment(segment.id);
    for (const [shotIndex, shot] of segment.shots.entries()) {
      const shotF0 = shotStarts[shotIndex] ?? segment.f0;
      const shotF1 = shotStarts[shotIndex + 1] ?? segment.f1;
      const anchorRow = headRowAt(input, segment, shot.srcSeconds);
      const anchorTop = anchorRow[0];
      const anchorCx = anchorRow[1];
      if (anchorTop === null || anchorCx === null) {
        throw cameraFailure(
          `Shot ${String(shotIndex)} of segment "${segment.id}" starts on a frame with no measured head to anchor on.`,
          'Re-run the matte head track so the shot start frame measures the person, or move the shot start.',
          {
            segment: segment.id,
            shot: shotIndex,
            shotStartFrame: shotF0,
            reason: 'anchor-head-missing',
          },
        );
      }
      const eyeSrc: [number, number] = [
        anchorCx / input.alphaScale,
        anchorTop / input.alphaScale + input.eyeOffset1080 / input.alphaScale,
      ];
      const eyeTable = shot.layout === 'S' ? input.eyeS : input.eyeF;
      const eyeOut: [number, number] = [input.eyeX, eyeYForZoom(eyeTable, shot.zoom)];
      for (let frame = shotF0; frame < shotF1; frame += 1) {
        const zoomAt =
          shot.zoomEnd === undefined
            ? shot.zoom + Math.min(input.driftCap, (input.driftRate * (frame - shotF0)) / fpsFloat)
            : shot.zoom +
              ((shot.zoomEnd - shot.zoom) * (frame - shotF0)) / Math.max(1, shotF1 - 1 - shotF0);
        const scale = input.alphaScale * zoomAt;
        const windowWidth = input.outputWidth / scale;
        const windowHeight = input.outputHeight / scale;
        if (windowWidth > input.sourceWidth || windowHeight > input.sourceHeight) {
          throw cameraFailure(
            `Shot ${String(shotIndex)} of segment "${segment.id}" at zoom ${String(zoomAt)} windows ${String(windowWidth)}x${String(windowHeight)} source pixels, larger than the ${String(input.sourceWidth)}x${String(input.sourceHeight)} source.`,
            'Raise the shot zoom so the window fits inside the source picture.',
            {
              segment: segment.id,
              shot: shotIndex,
              frame,
              zoom: zoomAt,
              reason: 'window-larger-than-source',
            },
          );
        }
        // Raw window from the anchor, then the kit clamps: x inside
        // the source always; y inside for F and P, but S may start
        // above the source because that band sits under the bench.
        const rawX0 = eyeSrc[0] - eyeOut[0] / scale;
        const rawY0 = eyeSrc[1] - eyeOut[1] / scale;
        const x0 = Math.min(Math.max(rawX0, 0), input.sourceWidth - windowWidth);
        const y0 =
          shot.layout === 'S'
            ? Math.min(rawY0, input.sourceHeight - windowHeight)
            : Math.min(Math.max(rawY0, 0), input.sourceHeight - windowHeight);
        const srcSecondsAtFrame = segment.srcInSeconds + (frame - segment.f0) / fpsFloat;
        const headRow = headRowAt(input, segment, srcSecondsAtFrame);
        const [topAlpha, cxAlpha, shoulderAlpha] = headRow;
        const personFree = shot.layout === 'P' || topAlpha === null || cxAlpha === null;
        rows.push({
          f: frame,
          seg: segment.id,
          line,
          layout: shot.layout,
          shot: shotIndex,
          shot_f0: shotF0,
          zoom: roundTo(zoomAt, 5),
          x0: roundTo(x0, 2),
          y0: roundTo(y0, 2),
          scale: roundTo(scale, 6),
          eye: [roundTo((eyeSrc[0] - x0) * scale, 1), roundTo((eyeSrc[1] - y0) * scale, 1)],
          head_top:
            topAlpha === null ? null : roundTo((topAlpha / input.alphaScale - y0) * scale, 1),
          head_cx: cxAlpha === null ? null : roundTo((cxAlpha / input.alphaScale - x0) * scale, 1),
          shoulder:
            shoulderAlpha === null ? null : roundTo((shoulderAlpha / input.alphaScale) * scale, 1),
          personFree,
        });
      }
    }
  }
  return { fps: fpsFloat, frames: expectedStartFrame, rows };
}
