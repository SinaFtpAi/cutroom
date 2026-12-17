import type { Rate, Timeline } from '@cutwright/core';
import {
  crop as cropFilter,
  fps,
  scale,
  setsar,
  setpts,
  trim as trimFilter,
} from '@cutwright/media';
import { timelineVideoSpans } from './audio-chain.js';

import type {
  PunchAnchor,
  PunchCropRectangle,
  PunchCropRectangleOptions,
  PunchDeclaredShotParams,
  PunchHeadTrack,
  PunchShotParams,
} from './punch-types.js';
import { punchFailure } from './punch-types.js';

/**
 * Recomputes punch shots from a measured timeline (fix round,
 * finding 6): each measured clip starts a span at the clip's measured
 * timeline start, and every declared camera shot strictly inside the
 * clip's measured source range starts another span at the measured
 * offset with its zoom. Measured edges supersede declared ones, so
 * the result tiles the measured timeline the cut input actually has,
 * where the declared tiling would refuse `CR-E3003` against the
 * input's last frame. The opening span of a clip takes the zoom of
 * the clip's first declared shot (its framing, handles included);
 * spans for unnamed gap clips keep zoom 1 so the tiling stays exact.
 *
 * @param timeline - Measured cut-plan timeline document.
 * @param declaredShots - Declared camera shots in source frames.
 * @param expectedRate - Run rate the spans must be read at.
 * @returns Punch shots tiling the measured timeline, centre anchors.
 * @throws {CutwrightError} CR-E3003 when the timeline has no clips, a
 *   declared shot names a segment the timeline lacks, or the timeline
 *   rate disagrees with `expectedRate`.
 */
export function derivePunchShotsFromTimeline(
  timeline: Timeline,
  declaredShots: readonly PunchDeclaredShotParams[],
  expectedRate?: Rate,
): PunchShotParams[] {
  if (
    expectedRate !== undefined &&
    timeline.rate.num * expectedRate.den !== expectedRate.num * timeline.rate.den
  ) {
    throw punchFailure(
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
    throw punchFailure(
      'CR-E3003',
      'The measured timeline carries no video segments to derive punch shots from.',
      'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
      { reason: 'timeline-no-clips' },
    );
  }
  for (const declaredShot of declaredShots) {
    if (!clipNames.has(declaredShot.segmentId)) {
      throw punchFailure(
        'CR-E3003',
        `Declared punch shot names segment "${declaredShot.segmentId}", which the measured timeline has no segment for.`,
        'Declare shots only for segments in the edit, so the measured timeline carries their segments.',
        { segmentId: declaredShot.segmentId, reason: 'timeline-unknown-segment' },
      );
    }
  }
  const shots: PunchShotParams[] = [];
  for (const span of spans) {
    const segmentShots = [...declaredShots]
      .filter((declaredShot) => declaredShot.segmentId === span.name)
      .sort((first, second) => first.startFrame - second.startFrame);
    const headZoom = segmentShots[0]?.zoom ?? 1;
    const boundaries: { frame: number; zoom: number }[] = [
      { frame: span.timelineStartFrame, zoom: headZoom },
    ];
    if (
      span.name !== undefined &&
      span.sourceStartFrame !== undefined &&
      span.sourceEndFrame !== undefined
    ) {
      for (const declaredShot of segmentShots) {
        if (
          declaredShot.startFrame > span.sourceStartFrame &&
          declaredShot.startFrame < span.sourceEndFrame
        ) {
          boundaries.push({
            frame: span.timelineStartFrame + (declaredShot.startFrame - span.sourceStartFrame),
            zoom: declaredShot.zoom,
          });
        }
      }
    }
    boundaries.push({ frame: span.timelineEndFrame, zoom: 1 });
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startBoundary = boundaries[boundaryIndex] ?? {
        frame: span.timelineStartFrame,
        zoom: 1,
      };
      const endBoundary = boundaries[boundaryIndex + 1] ?? {
        frame: span.timelineEndFrame,
        zoom: 1,
      };
      if (endBoundary.frame > startBoundary.frame) {
        shots.push({
          startFrame: startBoundary.frame,
          endFrame: endBoundary.frame,
          zoom: startBoundary.zoom,
          anchor: 'centre',
        });
      }
    }
  }
  return shots;
}

/**
 * Throws CR-E3003 unless a share is a finite number from 0 to 1.
 *
 * @param value - Share to check.
 * @param label - Argument name for error messages.
 * @param data - Machine-readable details for the finding.
 */
export function requireShare(value: number, label: string, data: Record<string, unknown>): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw punchFailure(
      'CR-E3003',
      `${label} must be a share between 0 and 1; got ${String(value)}.`,
      'Pass a share such as 0.5 for the centre of the source frame.',
      { ...data, field: label, value },
    );
  }
}

/**
 * Computes the crop rectangle of one shot: the source divided by the
 * zoom (rounded to whole pixels), fitted to the output aspect when
 * the caller names it (finding 6, accounting for source SAR),
 * centred on the anchor point and clamped so the window stays inside
 * the source. Pure: ffmpeg
 * evaluates crop sizes once at stream init, so the integer rectangle
 * is fixed in TypeScript per shot, never as a filter expression.
 *
 * @param options - Source size, zoom and anchor shares.
 * @returns The crop rectangle in source pixels.
 * @throws {CutwrightError} CR-E3003 when a size is not a positive whole
 *   number, the zoom is below 1, a share is outside 0 to 1, or the zoom
 *   would crop either side below the 2 px minimum.
 */
export function punchCropRectangle(options: PunchCropRectangleOptions): PunchCropRectangle {
  if (!Number.isInteger(options.sourceWidth) || options.sourceWidth < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch source width must be a positive whole number of pixels; got ${String(options.sourceWidth)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceWidth', value: options.sourceWidth },
    );
  }
  if (!Number.isInteger(options.sourceHeight) || options.sourceHeight < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch source height must be a positive whole number of pixels; got ${String(options.sourceHeight)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceHeight', value: options.sourceHeight },
    );
  }
  // A zoom below 1 would name a crop larger than the source; a punch
  // only ever crops in, and zoom 1 already means the whole frame.
  if (typeof options.zoom !== 'number' || !Number.isFinite(options.zoom) || options.zoom < 1) {
    throw punchFailure(
      'CR-E3003',
      `Punch zoom must be 1 or more; got ${String(options.zoom)}.`,
      'Pass a zoom such as 1.45 for a gentle punch-in, or 1 for no punch.',
      { field: 'zoom', value: options.zoom },
    );
  }
  requireShare(options.anchorXShare, 'Punch anchor x share', { zoom: options.zoom });
  requireShare(options.anchorYShare, 'Punch anchor y share', { zoom: options.zoom });

  const roundedWidth = Math.round(options.sourceWidth / options.zoom);
  const roundedHeight = Math.round(options.sourceHeight / options.zoom);
  // Minimum 2 px crop: after the even snap below, a 1 px side would
  // snap to 0, and ffmpeg's own alignment for subsampled formats would
  // move a 1 px geometry this function promised. Such a zoom (or a
  // source too small to give 2 px at zoom 1) is refused here instead
  // of being emitted as a rectangle the encode cannot honour.
  if (roundedWidth < 2 || roundedHeight < 2) {
    throw punchFailure(
      'CR-E3003',
      `Punch zoom ${String(options.zoom)} on a ${String(options.sourceWidth)}x${String(options.sourceHeight)} source would crop to ${String(roundedWidth)}x${String(roundedHeight)} px, below the 2 px minimum crop.`,
      'Lower the shot zoom so both crop sides stay at least 2 px, or use a larger source.',
      {
        field: 'zoom',
        value: options.zoom,
        sourceWidth: options.sourceWidth,
        sourceHeight: options.sourceHeight,
        cropWidth: roundedWidth,
        cropHeight: roundedHeight,
      },
    );
  }
  let width = Math.min(options.sourceWidth, roundedWidth);
  let height = Math.min(options.sourceHeight, roundedHeight);
  // Output-aspect fit (finding 6): when the caller names the output
  // size, shrink the zoom window to the largest rectangle of the
  // output's displayed aspect inside it, centred on the anchor
  // below, so the lanczos scale to the output never stretches the
  // picture. Source SAR converts coded pixels to displayed pixels:
  // displayed width is `width * sarNum / sarDen`.
  if (options.outputWidth !== undefined || options.outputHeight !== undefined) {
    if (
      options.outputWidth === undefined ||
      options.outputHeight === undefined ||
      !Number.isInteger(options.outputWidth) ||
      options.outputWidth < 1 ||
      !Number.isInteger(options.outputHeight) ||
      options.outputHeight < 1
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch output size must give both width and height as positive whole pixels; got ${String(options.outputWidth)}x${String(options.outputHeight)}.`,
        'Pass an output width and height together, such as 1080x1920, or omit both.',
        { field: 'outputWidth/outputHeight', value: [options.outputWidth, options.outputHeight] },
      );
    }
    const sourceSar = options.sourceSar ?? { num: 1, den: 1 };
    if (
      !Number.isInteger(sourceSar.num) ||
      sourceSar.num < 1 ||
      !Number.isInteger(sourceSar.den) ||
      sourceSar.den < 1
    ) {
      throw punchFailure(
        'CR-E3003',
        `Punch source sample aspect ratio must be positive whole numbers; got ${String(sourceSar.num)}:${String(sourceSar.den)}.`,
        'Pass the probed source SAR such as 4/3, or omit it for square pixels.',
        { field: 'sourceSar', value: [sourceSar.num, sourceSar.den] },
      );
    }
    const outputAspect = options.outputWidth / options.outputHeight;
    const windowAspect = (width * sourceSar.num) / (sourceSar.den * height);
    if (windowAspect > outputAspect) {
      width = Math.min(width, Math.round((height * outputAspect * sourceSar.den) / sourceSar.num));
    } else if (windowAspect < outputAspect) {
      height = Math.min(
        height,
        Math.round((width * sourceSar.num) / (sourceSar.den * outputAspect)),
      );
    }
    if (width < 2 || height < 2) {
      throw punchFailure(
        'CR-E3003',
        `Punch output aspect ${String(options.outputWidth)}x${String(options.outputHeight)} on a ${String(options.sourceWidth)}x${String(options.sourceHeight)} source at zoom ${String(options.zoom)} would crop to ${String(width)}x${String(height)} px, below the 2 px minimum crop.`,
        'Use an output size closer to the source aspect, or lower the shot zoom.',
        {
          field: 'outputWidth/outputHeight',
          value: [options.outputWidth, options.outputHeight],
          sourceWidth: options.sourceWidth,
          sourceHeight: options.sourceHeight,
          cropWidth: width,
          cropHeight: height,
        },
      );
    }
  }
  // Centre the window on the anchor point, then clamp inside the
  // source: an anchor near an edge keeps the whole window on the
  // picture and lands off-centre in the output, never off-frame.
  const x = Math.min(
    options.sourceWidth - width,
    Math.max(0, Math.round(options.anchorXShare * options.sourceWidth - width / 2)),
  );
  const y = Math.min(
    options.sourceHeight - height,
    Math.max(0, Math.round(options.anchorYShare * options.sourceHeight - height / 2)),
  );
  // Snap down to even pixels, 1 included (a 1 px offset snaps to 0):
  // ffmpeg's crop snaps odd sizes and offsets to even for subsampled
  // formats, which would otherwise shift the window by a source pixel
  // after this function already promised its geometry. The 2 px
  // minimum above guarantees no size can snap to 0, and snapping down
  // keeps the window inside the source, because x+width and y+height
  // only shrink.
  const evenDown = (value: number): number => Math.floor(value / 2) * 2;
  return {
    width: evenDown(width),
    height: evenDown(height),
    x: evenDown(x),
    y: evenDown(y),
  };
}

/**
 * Resolves the anchor shares of one shot. `centre` is the source
 * centre, `manual` is the declared point, and `head` is the head
 * centre of the shot's first frame from the head track.
 *
 * @param anchor - Shot anchor to resolve.
 * @param shotStartFrame - First frame of the shot, in input frames.
 * @param headTrack - Parsed head track document, when one is wired.
 * @returns The anchor point as shares of the source width and height.
 * @throws {CutwrightError} CR-E3003 when the start frame or a share is
 *   invalid, a `head` anchor has no track, or the track holds no entry
 *   at the shot start frame.
 */
export function anchorShareForShot(
  anchor: PunchAnchor,
  shotStartFrame: number,
  headTrack: PunchHeadTrack | undefined,
): { xShare: number; yShare: number } {
  if (!Number.isInteger(shotStartFrame) || shotStartFrame < 0) {
    throw punchFailure(
      'CR-E3003',
      `Punch shot start frame must be a whole frame number of 0 or more; got ${String(shotStartFrame)}.`,
      'Pass the shot start frame in input frames, such as 0.',
      { field: 'startFrame', value: shotStartFrame },
    );
  }
  if (anchor === 'centre') {
    return { xShare: 0.5, yShare: 0.5 };
  }
  if (anchor === 'head') {
    if (headTrack === undefined) {
      throw punchFailure(
        'CR-E3003',
        `Punch shot at frame ${String(shotStartFrame)} anchors on the head but no head track was given.`,
        'Pass a parsed head track with the punch params, or use the centre or a manual anchor.',
        { field: 'anchor', value: 'head', startFrame: shotStartFrame },
      );
    }
    const entry = headTrack.frames.find((frame) => frame.frame === shotStartFrame);
    if (entry === undefined) {
      throw punchFailure(
        'CR-E3003',
        `Head track has no entry at frame ${String(shotStartFrame)} for the punch head anchor.`,
        'Add a head track entry at the shot start frame, or use the centre or a manual anchor.',
        { field: 'anchor', value: 'head', startFrame: shotStartFrame },
      );
    }
    requireShare(entry.x_share, 'Head track x share', { startFrame: shotStartFrame });
    requireShare(entry.y_share, 'Head track y share', { startFrame: shotStartFrame });
    return { xShare: entry.x_share, yShare: entry.y_share };
  }
  // The manual form: shares are re-checked here because direct
  // callers (tests, future compiler code) bypass the zod boundary.
  requireShare(anchor.manual.x_share, 'Punch manual anchor x share', {
    startFrame: shotStartFrame,
  });
  requireShare(anchor.manual.y_share, 'Punch manual anchor y share', {
    startFrame: shotStartFrame,
  });
  return { xShare: anchor.manual.x_share, yShare: anchor.manual.y_share };
}

/**
 * The filter chain of one shot branch: trim to the shot span, stamp
 * monotonic PTS from the joined frame index, crop from the
 * full-resolution source around the anchor, scale to the output with
 * lanczos, stamp square pixels, sharpen with the preset unsharp,
 * stamp `format`, enforce CFR with `fps`, then re-base to zero for
 * `concat` (see the inline note). {@link buildPunchArgs} stamps the
 * joined stream monotonically once more before its final `fps`.
 *
 * @param options - Shot, rectangle and shared filter texts.
 * @param options.shot - Shot params with span, zoom and anchor.
 * @param options.rectangle - Crop rectangle of this shot in source pixels.
 * @param options.rate - Effective timeline rate for `setpts`.
 * @param options.outputWidth - Output width in pixels.
 * @param options.outputHeight - Output height in pixels.
 * @param options.unsharpText - Built `unsharp` filter text.
 * @param options.formatText - Built `format` filter text.
 * @returns The comma-joined filter chain of this shot.
 */
export function shotChain(options: {
  shot: PunchShotParams;
  rectangle: PunchCropRectangle;
  rate: Rate;
  outputWidth: number;
  outputHeight: number;
  unsharpText: string;
  formatText: string;
}): string {
  // Monotonic PTS from the joined frame index (finding 5): shots
  // tile the input from frame 0, so this branch's first frame is
  // joined frame `startFrame`. Stamping `(startFrame+N)/(FPS*TB)`
  // before the per-branch `fps` CFR stamp keeps a 1-frame shot's
  // identity through rounding; the closing reset re-bases the
  // branch to zero because `concat` offsets segments itself and
  // double-offsets absolute starts (verified against ffmpeg: an
  // absolute 1-frame branch truncates the join). The joined stream
  // stamps monotonic PTS once more before its final `fps`.
  const fpsValue = fps(options.rate).slice('fps='.length);
  const fpsExpression = options.rate.den === 1 ? fpsValue : `(${fpsValue})`;
  return [
    trimFilter({ startFrame: options.shot.startFrame, endFrame: options.shot.endFrame }),
    setpts(`(${String(options.shot.startFrame)}+N)/(${fpsExpression}*TB)`),
    cropFilter({
      width: options.rectangle.width,
      height: options.rectangle.height,
      x: options.rectangle.x,
      y: options.rectangle.y,
    }),
    scale({
      width: options.outputWidth,
      height: options.outputHeight,
      flags: 'lanczos',
    }),
    // Square pixels on every branch (task P3.08 fix round, finding
    // 4): scaling a crop whose aspect differs from the output stamps
    // a non-square SAR on that branch (8000:8001 for the story-min
    // zoom-1.08 crop), and concat refuses mixed-SAR branches.
    setsar(1),
    options.unsharpText,
    options.formatText,
    fps(options.rate),
    setpts('PTS-STARTPTS'),
  ].join(',');
}
