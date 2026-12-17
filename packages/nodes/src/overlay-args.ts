import { frameToSeconds } from '@cutwright/core';
import {
  crop as cropFilter,
  fade,
  format as pixelFormat,
  fps,
  isFourKInput,
  overlay as overlayFilter,
  pad,
  scale,
  setptsForRate,
} from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

import type { BuildOverlayArgsOptions, OverlayParams } from './overlay-types.js';
import {
  OVERLAY_VIDEO_CRF,
  overlayFailure,
  requireColorToken,
  requireNonNegativeInteger,
  requirePositiveInteger,
  scaledCardSize,
  scrimRectangle,
} from './overlay-types.js';

/**
 * Options for {@link buildCardPrepareArgs}.
 */
export interface BuildCardPrepareArgsOptions {
  /** Card image file to decode and resize on its own. */
  cardPath: string;
  /** Prepared PNG path (the temp sibling when called from the node). */
  outputPath: string;
  /** Parsed overlay params carrying the crop and target size. */
  params: OverlayParams;
  /** Displayed card width in pixels, before any crop. */
  cardWidth: number;
  /** Displayed card height in pixels, before any crop. */
  cardHeight: number;
}

/**
 * Builds ffmpeg arguments for the separate card preparation step
 * (finding 2): decode the card alone, crop (in source pixels) and
 * lanczos-scale it to its on-screen size, and write one PNG frame.
 * The composite then loops this prepared image, so a 4K card over a
 * 4K base costs one 4K decoder at a time (constitution C9) instead
 * of two in one pass. Pure: the same options give the same arguments.
 *
 * @param options - Card path, output, params and probed card size.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 when a card size is not positive or
 *   the crop leaves the card (the same geometry rules the composite
 *   builder enforces).
 */
export function buildCardPrepareArgs(options: BuildCardPrepareArgsOptions): string[] {
  requirePositiveInteger(
    options.cardWidth,
    'Card width',
    'Probe the card image again for its size.',
  );
  requirePositiveInteger(
    options.cardHeight,
    'Card height',
    'Probe the card image again for its size.',
  );
  const { params } = options;
  let croppedWidth = options.cardWidth;
  let croppedHeight = options.cardHeight;
  const filters: string[] = [];
  if (params.crop !== undefined) {
    requirePositiveInteger(params.crop.width, 'Overlay crop width', 'Pass a crop width in pixels.');
    requirePositiveInteger(
      params.crop.height,
      'Overlay crop height',
      'Pass a crop height in pixels.',
    );
    requireNonNegativeInteger(params.crop.x, 'Overlay crop x', 'Pass a crop left edge in pixels.');
    requireNonNegativeInteger(params.crop.y, 'Overlay crop y', 'Pass a crop top edge in pixels.');
    if (
      params.crop.x + params.crop.width > options.cardWidth ||
      params.crop.y + params.crop.height > options.cardHeight
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay crop ${String(params.crop.width)}x${String(params.crop.height)} at ${String(params.crop.x)},${String(params.crop.y)} does not fit inside the ${String(options.cardWidth)}x${String(options.cardHeight)} card.`,
        'Shrink the crop or move it inside the card image.',
        {
          cropWidth: params.crop.width,
          cropHeight: params.crop.height,
          cropX: params.crop.x,
          cropY: params.crop.y,
          cardWidth: options.cardWidth,
          cardHeight: options.cardHeight,
        },
      );
    }
    croppedWidth = params.crop.width;
    croppedHeight = params.crop.height;
    filters.push(
      cropFilter({
        width: params.crop.width,
        height: params.crop.height,
        x: params.crop.x,
        y: params.crop.y,
      }),
    );
  }
  if (params.width !== undefined || params.height !== undefined) {
    const scaled = scaledCardSize(params, croppedWidth, croppedHeight);
    filters.push(scale({ width: scaled.width, height: scaled.height, flags: 'lanczos' }));
  }
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (isFourKInput(options.cardWidth, options.cardHeight)) {
    args.push('-threads', '2');
  }
  args.push('-i', options.cardPath);
  if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }
  args.push('-frames:v', '1', options.outputPath);
  return args;
}

/**
 * Builds ffmpeg arguments for one overlay composite, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The graph re-times both streams to the timeline rate,
 * draws the scrim (when set) on the base, prepares the looped card
 * (crop, lanczos scale, border pad, rgba, alpha fades) and overlays it
 * with a frame-number enable window. The encode passes both
 * `-frames:v N` and the matching `-t`, copies the source audio, and
 * strips all source metadata. 4K inputs run with `-threads 2` on decode
 * and encode (C9).
 *
 * Runs past 50 lines on purpose: this one pure builder must validate
 * the timing window, geometry and colours and emit the whole
 * spawn-order argument list together, because the checks have to agree
 * on the resolved crop, scale, border and scrim sizes; splitting the
 * validation from the graph build would scatter that agreement across
 * helpers the caller would have to re-thread.
 *
 * @param options - Inputs, output, params and probed sizes.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 for an invalid window, fade, colour,
 *   crop, scale or placement; CR-E3101 for a zero frame count; CR-E3003
 *   also for an invalid frame rate (from the filter builders).
 */
export function buildOverlayArgs(options: BuildOverlayArgsOptions): string[] {
  const { params } = options;

  // Timing first: an empty, reversed or over-running window can never
  // show the card, and overlapping fades would fade one frame twice.
  requireNonNegativeInteger(
    params.startFrame,
    'Overlay start frame',
    'Pass the first frame the card shows, such as 300.',
  );
  requirePositiveInteger(
    params.endFrame,
    'Overlay end frame',
    'Pass the first frame after the card, such as 480.',
  );
  if (params.endFrame <= params.startFrame) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay end frame must be after its start frame; got ${String(params.startFrame)} to ${String(params.endFrame)}.`,
      'Pass an end frame greater than the start frame.',
      { startFrame: params.startFrame, endFrame: params.endFrame },
    );
  }
  requireNonNegativeInteger(
    params.fadeInFrames,
    'Overlay fade-in frames',
    'Pass a fade-in length in frames such as 12, or 0 for none.',
  );
  requireNonNegativeInteger(
    params.fadeOutFrames,
    'Overlay fade-out frames',
    'Pass a fade-out length in frames such as 12, or 0 for none.',
  );
  const windowFrames = params.endFrame - params.startFrame;
  if (params.fadeInFrames + params.fadeOutFrames > windowFrames) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay fades of ${String(params.fadeInFrames)} and ${String(params.fadeOutFrames)} frames do not fit inside its ${String(windowFrames)} frame window.`,
      'Shorten the fades or lengthen the card window.',
      {
        startFrame: params.startFrame,
        endFrame: params.endFrame,
        fadeInFrames: params.fadeInFrames,
        fadeOutFrames: params.fadeOutFrames,
      },
    );
  }
  if (options.frameCount < 1) {
    throw overlayFailure(
      'CR-E3101',
      `Overlay composite needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the video again so the overlay frame count is the video frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  if (params.endFrame > Number(options.frameCount)) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay end frame ${String(params.endFrame)} runs past the video's ${String(options.frameCount)} frames.`,
      'End the card at or before the last video frame.',
      {
        startFrame: params.startFrame,
        endFrame: params.endFrame,
        frameCount: Number(options.frameCount),
      },
    );
  }

  // Geometry: every size the graph needs is resolved and checked here,
  // so a bad card fails while the arguments are built, not in ffmpeg.
  requirePositiveInteger(options.videoWidth, 'Video width', 'Probe the video again for its size.');
  requirePositiveInteger(
    options.videoHeight,
    'Video height',
    'Probe the video again for its size.',
  );
  requirePositiveInteger(
    options.cardWidth,
    'Card width',
    'Probe the card image again for its size.',
  );
  requirePositiveInteger(
    options.cardHeight,
    'Card height',
    'Probe the card image again for its size.',
  );
  requireNonNegativeInteger(
    params.x,
    'Overlay x',
    'Pass the card left edge in pixels, such as 140.',
  );
  requireNonNegativeInteger(
    params.y,
    'Overlay y',
    'Pass the card top edge in pixels, such as 900.',
  );
  requireNonNegativeInteger(
    params.borderWidth,
    'Overlay border width',
    'Pass a border width in pixels such as 6, or 0 for no border.',
  );
  requireColorToken(params.borderColor, 'Overlay border colour');
  if (params.scrim !== undefined) {
    requireColorToken(params.scrim.color, 'Overlay scrim colour');
    requireNonNegativeInteger(
      params.scrim.padding,
      'Overlay scrim padding',
      'Pass a scrim padding in pixels such as 24, or 0 for none.',
    );
    if (
      typeof params.scrim.opacity !== 'number' ||
      !Number.isFinite(params.scrim.opacity) ||
      params.scrim.opacity < 0 ||
      params.scrim.opacity > 1
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay scrim opacity must be between 0 and 1; got ${String(params.scrim.opacity)}.`,
        'Pass a scrim opacity such as 0.45.',
        { opacity: params.scrim.opacity },
      );
    }
  }

  // The crop rectangle must lie inside the card image.
  let croppedWidth = options.cardWidth;
  let croppedHeight = options.cardHeight;
  if (params.crop !== undefined) {
    requirePositiveInteger(params.crop.width, 'Overlay crop width', 'Pass a crop width in pixels.');
    requirePositiveInteger(
      params.crop.height,
      'Overlay crop height',
      'Pass a crop height in pixels.',
    );
    requireNonNegativeInteger(params.crop.x, 'Overlay crop x', 'Pass a crop left edge in pixels.');
    requireNonNegativeInteger(params.crop.y, 'Overlay crop y', 'Pass a crop top edge in pixels.');
    if (
      params.crop.x + params.crop.width > options.cardWidth ||
      params.crop.y + params.crop.height > options.cardHeight
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay crop ${String(params.crop.width)}x${String(params.crop.height)} at ${String(params.crop.x)},${String(params.crop.y)} does not fit inside the ${String(options.cardWidth)}x${String(options.cardHeight)} card.`,
        'Shrink the crop or move it inside the card image.',
        {
          cropWidth: params.crop.width,
          cropHeight: params.crop.height,
          cropX: params.crop.x,
          cropY: params.crop.y,
          cardWidth: options.cardWidth,
          cardHeight: options.cardHeight,
        },
      );
    }
    croppedWidth = params.crop.width;
    croppedHeight = params.crop.height;
  }

  // The bordered card must lie fully inside the video frame.
  const scaled = scaledCardSize(params, croppedWidth, croppedHeight);
  const finalWidth = scaled.width + params.borderWidth * 2;
  const finalHeight = scaled.height + params.borderWidth * 2;
  if (params.x + finalWidth > options.videoWidth || params.y + finalHeight > options.videoHeight) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay card of ${String(finalWidth)}x${String(finalHeight)} at ${String(params.x)},${String(params.y)} does not fit inside the ${String(options.videoWidth)}x${String(options.videoHeight)} video.`,
      'Move the card or scale it down so it fits inside the video frame.',
      {
        x: params.x,
        y: params.y,
        finalWidth,
        finalHeight,
        videoWidth: options.videoWidth,
        videoHeight: options.videoHeight,
      },
    );
  }

  // Decoder budget (finding 2, constitution C9): this single pass
  // would decode the base and the looped card in one process, so a
  // 4K card over a 4K base needs two 4K decoders at once. Refuse
  // here; `execute` prepares the card separately first and calls
  // this builder with the prepared (non-4K) image instead.
  if (
    isFourKInput(options.inputWidth, options.inputHeight) &&
    isFourKInput(options.cardWidth, options.cardHeight)
  ) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay would decode a 4K card (${String(options.cardWidth)}x${String(options.cardHeight)}) and a 4K video (${String(options.inputWidth)}x${String(options.inputHeight)}) in one pass, over the one-4K-decoder budget.`,
      'Resize the card in a separate step first (the overlay node does this automatically), or use a smaller card or video.',
      {
        cardWidth: options.cardWidth,
        cardHeight: options.cardHeight,
        inputWidth: options.inputWidth,
        inputHeight: options.inputHeight,
      },
    );
  }

  // The filtergraph: re-timed base (with scrim), prepared looped card,
  // then the overlay with its frame-number window. The window end is
  // inclusive in the enable expression because `endFrame` is exclusive.
  const lastVisibleFrame = params.endFrame - 1;
  const enableWindow = `between(n,${String(params.startFrame)},${String(lastVisibleFrame)})`;
  const retimed = setptsForRate(options.frameRate);
  const baseFilters = [retimed];
  const scrim = scrimRectangle(
    params,
    params.x,
    params.y,
    finalWidth,
    finalHeight,
    options.videoWidth,
    options.videoHeight,
  );
  if (scrim !== null && params.scrim !== undefined) {
    const opacityText = String(params.scrim.opacity);
    baseFilters.push(
      `drawbox=x=${String(scrim.x)}:y=${String(scrim.y)}:w=${String(scrim.width)}:h=${String(scrim.height)}` +
        `:color=${params.scrim.color}@${opacityText}:t=fill:enable='${enableWindow}'`,
    );
  }
  const cardFilters: string[] = [];
  if (params.crop !== undefined) {
    cardFilters.push(
      cropFilter({
        width: params.crop.width,
        height: params.crop.height,
        x: params.crop.x,
        y: params.crop.y,
      }),
    );
  }
  if (params.width !== undefined || params.height !== undefined) {
    cardFilters.push(scale({ width: scaled.width, height: scaled.height, flags: 'lanczos' }));
  }
  if (params.borderWidth > 0) {
    cardFilters.push(
      pad({
        width: finalWidth,
        height: finalHeight,
        x: params.borderWidth,
        y: params.borderWidth,
        color: params.borderColor,
      }),
    );
  }
  // rgba gives the fades an alpha channel to ramp; the looped card is
  // then re-timed onto the timeline rate so its frame numbers match.
  cardFilters.push(pixelFormat('rgba'), retimed);
  if (params.fadeInFrames > 0) {
    cardFilters.push(
      fade({
        type: 'in',
        startFrame: params.startFrame,
        nbFrames: params.fadeInFrames,
        alpha: true,
      }),
    );
  }
  if (params.fadeOutFrames > 0) {
    cardFilters.push(
      fade({
        type: 'out',
        startFrame: params.endFrame - params.fadeOutFrames,
        nbFrames: params.fadeOutFrames,
        alpha: true,
      }),
    );
  }
  const graph = [
    `[0:v]${baseFilters.join(',')}[base]`,
    `[1:v]${cardFilters.join(',')}[card]`,
    `[base][card]${overlayFilter({ x: params.x, y: params.y, shortest: true, enable: enableWindow })}[vout]`,
  ].join(';');

  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  // fps() formats the rate; the -framerate input option takes the bare
  // value, so the `fps=` prefix is dropped.
  args.push(
    '-i',
    options.videoPath,
    '-loop',
    '1',
    '-framerate',
    fps(options.frameRate).slice('fps='.length),
    '-i',
    options.cardPath,
    '-filter_complex',
    graph,
    '-map',
    '[vout]',
  );
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(OVERLAY_VIDEO_CRF),
    '-preset',
    'veryfast',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
  );
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
  );
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertOverlayOutput}.
 */
export interface AssertOverlayOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Video file the card was composited over, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the video count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have (the video width). */
  expectedWidth: number;
  /** Exact displayed height the output must have (the video height). */
  expectedHeight: number;
  /** Probe result of the finished overlay file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished overlay holds the source frame count and size and
 * is H.264, throwing CR-E3101 on any mismatch. Exported as the test
 * seam for the post-encode guard `execute` runs before the output is
 * renamed into place: a normal encode cannot disagree, so tests drive
 * this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames, codec or size disagree.
 */
export function assertOverlayOutput(options: AssertOverlayOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw overlayFailure(
      'CR-E3101',
      `Overlay frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the overlay so it is encoded again with the exact video frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  if (
    options.outputProbe.video?.codecName !== 'h264' ||
    options.outputProbe.width !== options.expectedWidth ||
    options.outputProbe.height !== options.expectedHeight
  ) {
    throw overlayFailure(
      'CR-E3101',
      `Overlay size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the overlay so it is encoded again at the video size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
}
