import { extname } from 'node:path';

import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';
import { format as pixelFormat, isFourKInput, setpts } from '@cutwright/media';

/**
 * The compositor's pure graph builder (task P6.01, features F-45 and
 * F-52) plus the range-limited alpha helpers shared with the composite
 * node (task P8.06).
 *
 * The whole picture is stacked in floating point (`gbrpf32le` RGB plus
 * `grayf32le` masks), so alpha arithmetic never rounds between layers.
 * Each layer mix runs through `maskedmerge` on `gbrpf32le`, and
 * `mergeplanes` copies float planes without swscale range conversion;
 * `yuv420p` appears only on the final output node:
 *
 *   base
 *   wall  alpha * (1 - person) * (1 - occluder)
 *   back  alpha * (1 - person)
 *   full  alpha                       (the full-frame sheet drops the person)
 *   front alpha                       (over the whole stack)
 *
 * Every input is re-timed with `setpts=PTS-STARTPTS` so streams that
 * start at arbitrary PTS line up frame for frame. A three-channel input
 * (for example an opaque RGB PNG saved by a browser) has no alpha plane;
 * ffmpeg's `gbrapf32le` conversion gives it alpha 1, so it composites as
 * opaque, matching the playbook's 2026-11-27 3-channel PNG lesson. The
 * finished stack is encoded as an x264 CRF 12 master (the same
 * near-lossless intermediate level the base and finish nodes use).
 */

/**
 * One planned matte or full-frame range in timeline frames, as the
 * compositor reads it: `startFrame` inclusive to `endFrame` exclusive.
 */
export interface CompositeMatteRange {
  /** First frame of the range. */
  startFrame: number;
  /** First frame after the range; the range is end-exclusive. */
  endFrame: number;
}

/**
 * How the compositor treats the person on one frame: read the matte
 * alpha (`matte`), or keep the person fully opaque over the base
 * (`opaque`).
 */
export type CompositeAlphaMode = 'matte' | 'opaque';

/**
 * One run of consecutive frames sharing one alpha mode, as
 * {@link compositeSegments} tiles a timeline.
 */
export interface CompositeSegment {
  /** First frame of the segment. */
  startFrame: number;
  /** First frame after the segment (exclusive). */
  endFrame: number;
  /** Alpha mode for every frame of the segment. */
  mode: CompositeAlphaMode;
}

/** x264 CRF of the compositor master: near-lossless intermediate. */
export const COMPOSITE_VIDEO_CRF = 12;

/** x264 speed preset of the compositor master. */
export const COMPOSITE_MASTER_PRESET = 'veryfast';

/** Pixel format all layer arithmetic runs in (planar RGB, 32-bit float). */
export const COMPOSITE_WORKING_FORMAT = 'gbrpf32le';

/** Pixel format of every alpha and occluder mask (32-bit float gray). */
export const COMPOSITE_MASK_FORMAT = 'grayf32le';

/** Extensions treated as a single still image layer (looped for the timeline). */
const STILL_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
]);

/**
 * Tells whether a layer path names a single still image: ffmpeg's image2
 * demuxer opens one frame for it, so the builder loops it at the
 * timeline rate instead of expecting a movie. The playbook's 3-channel
 * PNG is one of these.
 *
 * @param path - Layer media path.
 * @returns True when the extension names a still image.
 */
export function isStillImagePath(path: string): boolean {
  return STILL_IMAGE_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * Decides how the compositor treats the person on one frame: inside
 * any matte range the frame reads matte alpha, everywhere else the
 * person is opaque over the base. Ranges are end-exclusive, matching
 * the planner's spans.
 *
 * @param frame - Timeline frame to test.
 * @param matteRanges - Planned matte ranges, in any order.
 * @returns `matte` when the frame lies in a range, else `opaque`.
 */
export function alphaModeAtFrame(
  frame: number,
  matteRanges: readonly CompositeMatteRange[],
): CompositeAlphaMode {
  for (const range of matteRanges) {
    if (frame >= range.startFrame && frame < range.endFrame) {
      return 'matte';
    }
  }
  return 'opaque';
}

/**
 * Tiles `[0, totalFrames)` with alternating opaque and matte
 * segments: matte segments are the (merged, clamped) planned
 * ranges, opaque segments fill the gaps. Adjacent or overlapping
 * input ranges merge into one matte segment, ranges past the
 * timeline end clamp to it, and the result always has no gaps or
 * overlaps, which is what a run report needs to state how many
 * frames read a matte.
 *
 * @param totalFrames - Timeline length in frames.
 * @param matteRanges - Planned matte ranges, in any order.
 * @returns Segments tiling the timeline in frame order.
 */
export function compositeSegments(
  totalFrames: number,
  matteRanges: readonly CompositeMatteRange[],
): CompositeSegment[] {
  if (totalFrames <= 0) {
    return [];
  }
  const sorted = matteRanges
    .map((range) => ({
      startFrame: Math.max(0, range.startFrame),
      endFrame: Math.min(totalFrames, range.endFrame),
    }))
    .filter((range) => range.endFrame > range.startFrame)
    .sort((first, second) => first.startFrame - second.startFrame);
  // Overlapping or touching ranges extend one matte segment instead
  // of opening a second one over the same frames.
  const matteSpans: CompositeMatteRange[] = [];
  for (const range of sorted) {
    const last: CompositeMatteRange | undefined = matteSpans[matteSpans.length - 1];
    if (last !== undefined && range.startFrame <= last.endFrame) {
      last.endFrame = Math.max(last.endFrame, range.endFrame);
    } else {
      matteSpans.push({ ...range });
    }
  }
  const tiled: CompositeSegment[] = [];
  let position = 0;
  for (const span of matteSpans) {
    if (span.startFrame > position) {
      tiled.push({ startFrame: position, endFrame: span.startFrame, mode: 'opaque' });
    }
    tiled.push({ startFrame: span.startFrame, endFrame: span.endFrame, mode: 'matte' });
    position = span.endFrame;
  }
  if (position < totalFrames) {
    tiled.push({ startFrame: position, endFrame: totalFrames, mode: 'opaque' });
  }
  return tiled;
}

/**
 * Formats one list of end-exclusive frame ranges as a sum of ffmpeg
 * `geq` `between()` terms over the frame counter `N`. Commas are
 * escaped because a bare comma separates filters even inside the
 * quoted `geq` value.
 *
 * @param ranges - Frame ranges to test.
 * @returns A boolean-as-number expression, or empty when no range exists.
 */
function betweenTerms(ranges: readonly CompositeMatteRange[]): string {
  return ranges
    .map((range) => `between(N\\,${String(range.startFrame)}\\,${String(range.endFrame - 1)})`)
    .join('+');
}

/**
 * Builds the `geq` luma expression that turns the matte into the person
 * mask read by the behind layers: matte luma inside a planned range,
 * 255 (opaque) outside one, and 0 on a `full` frame (a full-frame sheet
 * drops the person by design). With no ranges the expression is the
 * constant 255, so no `between()` term is emitted.
 *
 * @param matteRanges - Frames that read matte alpha.
 * @param fullRanges - Frames that drop the person entirely.
 * @returns The `geq` luma expression text.
 */
export function personGateExpression(
  matteRanges: readonly CompositeMatteRange[],
  fullRanges: readonly CompositeMatteRange[] = [],
): string {
  const matteInside = betweenTerms(matteRanges);
  const matteExpression =
    matteRanges.length === 0 ? '255' : `if(gt(${matteInside}\\,0)\\,p(X\\,Y)\\,255)`;
  if (fullRanges.length === 0) {
    return matteExpression;
  }
  const fullInside = betweenTerms(fullRanges);
  return `if(gt(${fullInside}\\,0)\\,0\\,${matteExpression})`;
}

/**
 * Options for {@link buildCompositeArgs}.
 */
export interface BuildCompositeArgsOptions {
  /** Base video path (the P8.06 name of the main picture stream). */
  personPath?: string;
  /** Alias for `personPath`, naming the base stream the task uses. */
  basePath?: string;
  /** Full-length person matte alpha path; required for back or wall layers. */
  mattePath?: string;
  /** Optional occluder video path (white = room object in front of the wall). */
  occluderPath?: string;
  /** Optional wall (room) layer path. */
  wallPath?: string;
  /** Optional back layer path (behind the person). */
  backPath?: string;
  /** Optional full-frame layer path (above the person, below front). */
  fullPath?: string;
  /** Optional front layer path (over everything). */
  frontPath?: string;
  /** Output path inside the node tmpDir. */
  outputPath: string;
  /** Frames that read matte alpha; the person is opaque elsewhere. */
  matteRanges: readonly CompositeMatteRange[];
  /** Frames where the full layer drops the person; defaults to none. */
  fullRanges?: readonly CompositeMatteRange[];
  /** Exact output frame count (base frame count) for the master trim. */
  frameCount?: number;
  /** Timeline rate for the master duration and looped still layers. */
  frameRate?: Rate;
  /** Base coded width in pixels, or null when unknown (4K rule). */
  inputWidth?: number | null;
  /** Base coded height in pixels, or null when unknown (4K rule). */
  inputHeight?: number | null;
}

/**
 * Builds one registered builder error for invalid direct-caller options.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail attached to the finding.
 * @param hint - Optional recovery hint; defaults to the generic composite fix.
 * @returns The error to throw.
 */
function builderError(
  message: string,
  data: Record<string, unknown>,
  hint = 'Connect the composite inputs and layer files the builder needs, then run the node again.',
): CutwrightError {
  return new CutwrightError(
    finding('CR-E3003', {
      message,
      hint,
      data,
    }),
  );
}

/**
 * Builds the `mergeplanes` fragment that expands one `grayf32le` mask
 * plane into a `gbrpf32le` frame by copying it into G, B and R.
 * `format=gbrpf32le` would route through swscale's YUV range scaling
 * and skew mask values; mergeplanes copies the plane bit-exactly.
 *
 * @param input - Label of the grayf32le mask stream.
 * @param output - Label to assign to the gbrpf32le mask stream.
 * @returns Filter graph fragment including its output label.
 */
function expandMaskToRgb(input: string, output: string): string {
  return (
    `[${input}]mergeplanes=format=${COMPOSITE_WORKING_FORMAT}` +
    `:map0s=0:map0p=0:map1s=0:map1p=0:map2s=0:map2p=0[${output}]`
  );
}

/**
 * Builds the `mergeplanes` fragment that drops alpha from one
 * `gbrapf32le` layer and keeps its G, B and R planes as `gbrpf32le`.
 * `format=gbrpf32le` would route through swscale and shift float
 * values; mergeplanes copies the three planes bit-exactly.
 *
 * @param input - Label of the gbrapf32le layer stream.
 * @param output - Label to assign to the gbrpf32le RGB stream.
 * @returns Filter graph fragment including its output label.
 */
function layerRgbPlanes(input: string, output: string): string {
  return (
    `[${input}]mergeplanes=format=${COMPOSITE_WORKING_FORMAT}` +
    `:map0s=0:map0p=0:map1s=0:map1p=1:map2s=0:map2p=2[${output}]`
  );
}

/**
 * Builds ffmpeg arguments (without the `ffmpeg` executable) for the
 * full P6.01 compositor stack: base, wall with occluder, back masked by
 * the person matte, full, then front, all composed in float RGB with
 * `setpts=PTS-STARTPTS` on every input and encoded as an x264 CRF 12
 * master. Base audio rides through when present (`0:a?`).
 *
 * @param options - Input paths, output path, ranges and stream shape.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} `CR-E3003` when no base path is given, a
 *   behind layer is wired without the person matte, or a 4K base would
 *   decode more than one 4K stream in this pass (C9).
 */
export function buildCompositeArgs(options: BuildCompositeArgsOptions): string[] {
  const basePath = options.basePath ?? options.personPath;
  if (basePath === undefined) {
    throw builderError('The composite builder needs a base video path.', {
      reason: 'missing-base-path',
    });
  }
  const needsBehind = options.backPath !== undefined || options.wallPath !== undefined;
  if (needsBehind && options.mattePath === undefined) {
    throw builderError('A back or wall layer needs the person matte to cut it out.', {
      reason: 'missing-matte-path',
    });
  }
  const fullRanges = options.fullRanges ?? [];
  const inputs: string[] = [];
  const addInput = (path: string): number => {
    inputs.push(path);
    return inputs.length - 1;
  };
  const baseIndex = addInput(basePath);
  // The matte is decoded only when a behind layer actually reads it:
  // unused filter inputs would still cost a decoder slot (C9).
  const matteIndex =
    needsBehind && options.mattePath !== undefined ? addInput(options.mattePath) : undefined;
  const occluderIndex =
    options.wallPath !== undefined && options.occluderPath !== undefined
      ? addInput(options.occluderPath)
      : undefined;
  const wallIndex = options.wallPath === undefined ? undefined : addInput(options.wallPath);
  const backIndex = options.backPath === undefined ? undefined : addInput(options.backPath);
  const fullIndex = options.fullPath === undefined ? undefined : addInput(options.fullPath);
  const frontIndex = options.frontPath === undefined ? undefined : addInput(options.frontPath);

  // C9: the node forces every matte, occluder and layer to the base
  // size, so a 4K base with any other input would decode several 4K
  // streams at once. Refuse the pass instead of exceeding the one-4K
  // decoder budget (same stance as the overlay node).
  const threadsFor4k = isFourKInput(options.inputWidth ?? null, options.inputHeight ?? null);
  if (threadsFor4k && inputs.length > 1) {
    throw builderError(
      `The composite pass would decode ${String(inputs.length)} 4K streams (${String(options.inputWidth ?? 0)}x${String(options.inputHeight ?? 0)}) at once, over the one-4K-decoder budget.`,
      {
        reason: '4k-stack-decoder-budget',
        inputCount: inputs.length,
        width: options.inputWidth ?? null,
        height: options.inputHeight ?? null,
      },
      'Render the layers below 4K first, or composite a non-4K base so only one 4K decoder runs.',
    );
  }

  const durationText =
    options.frameCount !== undefined && options.frameRate !== undefined
      ? frameToSeconds(options.frameCount as Frame, options.frameRate).toFixed(6)
      : undefined;
  // `-threads 2` is an input option, so it must sit directly before
  // every `-i` to cap each decoder on a 4K pass (C9).
  const inputArgs = (path: string): string[] => {
    const args: string[] = [];
    if (isStillImagePath(path)) {
      args.push('-loop', '1');
      if (options.frameRate !== undefined) {
        args.push(
          '-framerate',
          `${String(options.frameRate.num)}/${String(options.frameRate.den)}`,
        );
      }
      if (durationText !== undefined) {
        args.push('-t', durationText);
      }
    }
    if (threadsFor4k) {
      args.push('-threads', '2');
    }
    args.push('-i', path);
    return args;
  };

  const parts: string[] = [
    `[${String(baseIndex)}:v]${setpts('PTS-STARTPTS')},${pixelFormat('gbrpf32le')}[base]`,
  ];
  // The person mask feeds every behind layer. A layer's alpha is
  // multiplied by (1 - person) in the blend below; on a full frame the
  // gate returns 0, dropping the person so behind graphics show through.
  let personLabels: string[] = [];
  if (matteIndex !== undefined) {
    const consumers = (wallIndex === undefined ? 0 : 1) + (backIndex === undefined ? 0 : 1);
    const gate = personGateExpression(options.matteRanges, fullRanges);
    if (consumers === 1) {
      parts.push(
        `[${String(matteIndex)}:v]${setpts('PTS-STARTPTS')},${pixelFormat('gray')},geq=lum='${gate}',${pixelFormat('grayf32le')}[person]`,
      );
      personLabels = ['person'];
    } else {
      const labels = Array.from({ length: consumers }, (_, index) => `person${String(index)}`);
      parts.push(
        `[${String(matteIndex)}:v]${setpts('PTS-STARTPTS')},${pixelFormat('gray')},geq=lum='${gate}',${pixelFormat('grayf32le')},split=${String(consumers)}${labels.map((label) => `[${label}]`).join('')}`,
      );
      personLabels = labels;
    }
  }
  let personCursor = 0;
  const nextPerson = (): string => {
    const label = personLabels[personCursor] ?? 'person';
    personCursor += 1;
    return label;
  };
  if (occluderIndex !== undefined) {
    parts.push(
      `[${String(occluderIndex)}:v]${setpts('PTS-STARTPTS')},${pixelFormat('gray')},${pixelFormat('grayf32le')}[occluder]`,
    );
  }

  let current = 'base';
  const addLayer = (name: string, inputIndex: number, mask: 'none' | 'back' | 'wall'): void => {
    parts.push(
      `[${String(inputIndex)}:v]${setpts('PTS-STARTPTS')},${pixelFormat('gbrapf32le')},split=2[${name}Rgba][${name}RawAlpha]`,
    );
    parts.push(layerRgbPlanes(`${name}Rgba`, `${name}Rgb`));
    parts.push(`[${name}RawAlpha]alphaextract,${pixelFormat(COMPOSITE_MASK_FORMAT)}[${name}Alpha]`);
    let effectiveAlpha = `${name}Alpha`;
    if (mask !== 'none') {
      const personLabel = nextPerson();
      const maskedLabel =
        mask === 'wall' && occluderIndex !== undefined ? `${name}Masked` : `${name}Eff`;
      parts.push(`[${name}Alpha][${personLabel}]blend=all_expr='A*(1-B)'[${maskedLabel}]`);
      effectiveAlpha = maskedLabel;
      if (mask === 'wall' && occluderIndex !== undefined) {
        parts.push(`[${maskedLabel}][occluder]blend=all_expr='A*(1-B)'[${name}Eff]`);
        effectiveAlpha = `${name}Eff`;
      }
    }
    // maskedmerge mixes base*(1-mask) + layer*mask in float RGB, so
    // alpha arithmetic never passes through an 8-bit overlay format
    // between layers.
    parts.push(expandMaskToRgb(effectiveAlpha, `${name}MaskRgb`));
    parts.push(`[${current}][${name}Rgb][${name}MaskRgb]maskedmerge[${name}Out]`);
    current = `${name}Out`;
  };

  // Bottom to top: wall (room wall, hidden by the person and room
  // objects), back (behind the person), full (drops the person), front
  // (over everything).
  if (wallIndex !== undefined) {
    addLayer('wall', wallIndex, 'wall');
  }
  if (backIndex !== undefined) {
    addLayer('back', backIndex, 'back');
  }
  if (fullIndex !== undefined) {
    addLayer('full', fullIndex, 'none');
  }
  if (frontIndex !== undefined) {
    addLayer('front', frontIndex, 'none');
  }
  parts.push(`[${current}]${pixelFormat('yuv420p')}[out]`);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const path of inputs) {
    args.push(...inputArgs(path));
  }
  args.push(
    '-filter_complex',
    parts.join(';'),
    '-map',
    '[out]',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-crf',
    String(COMPOSITE_VIDEO_CRF),
    '-preset',
    COMPOSITE_MASTER_PRESET,
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'copy',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
    '-map_chapters',
    '-1',
  );
  if (options.frameCount !== undefined && durationText !== undefined) {
    args.push('-frames:v', String(options.frameCount), '-t', durationText);
  }
  if (threadsFor4k) {
    // Output option: caps the x264 encoder on a 4K pass (C9).
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Tells whether two rational rates name the same speed. Re-exported by
 * the composite node so both files check alignment with one rule.
 *
 * @param first - First rate.
 * @param second - Second rate.
 * @returns True when the rates are equal as speeds.
 */
export function compositeRatesMatch(first: Rate, second: Rate): boolean {
  // Cross-multiplication compares speeds without reducing either
  // spelling, so 30000/1001 and 60000/2002 match.
  return first.num * second.den === second.num * first.den;
}
