import { frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { setparams } from '@cutwright/media';

import { malformedTimelineError } from './errors.js';
import type { ChunkRange } from './plan.js';

/**
 * Closed-GOP chunk encoding (task P8.13, F-97): every chunk starts with
 * an IDR frame, has no scene-cut keyframes and no open GOP, so the
 * concat demuxer can join chunks by stream copy and every seam decodes
 * cleanly without referencing frames from another file. Chunks carry
 * the delivery colour tags (BT.709 primaries, transfer and space, TV
 * range, stamped with the media `setparams` filter plus output flags,
 * exactly as the media delivery preset stamps them): the spliced
 * final is a delivery file, and export QA fails any file whose tags
 * are missing, so a tag-less chunk could never pass QA after splicing.
 */

/** Encoder settings one render profile fixes for every chunk it encodes. */
export interface ChunkEncodeSettings {
  /** Picture width in pixels; the chunk is scaled to it. */
  width: number;
  /** Picture height in pixels; the chunk is scaled to it. */
  height: number;
  /** x264 constant rate factor; lower is higher quality. */
  crf: number;
  /** x264 speed preset, for example `veryfast` or `slow`. */
  preset: string;
  /** Output pixel format, for example `yuv420p`. */
  pixelFormat: string;
}

/** Options for {@link buildChunkEncodeArgs}. */
export interface BuildChunkEncodeArgsOptions {
  /** Source intermediate to cut the chunk from. */
  inputPath: string;
  /** Chunk output path (a temp path when the caller caches it). */
  outputPath: string;
  /** Frame range the chunk renders; `startFrame` seeks the input. */
  range: ChunkRange;
  /** Timeline frame rate, so the output keeps the timeline timing. */
  frameRate: Rate;
  /** Profile encoder settings. */
  settings: ChunkEncodeSettings;
}

/** Decimal places of the seek seconds: ffmpeg times are microseconds. */
const SEEK_DECIMALS = 6;

/** Thread count for a 4K encode (constitution C9: at most two decoders). */
const FOUR_K_THREADS = 2;

/** Pixel count at or above which an encode counts as 4K. */
const FOUR_K_PIXELS = 3840 * 2160;

/**
 * Validates one encode settings object before any argument is built.
 *
 * @param settings - Settings to validate.
 * @throws {CutwrightError} CR-E4102 when a size, CRF or name cannot encode
 *   a chunk.
 */
function assertEncodeSettings(settings: ChunkEncodeSettings): void {
  if (!Number.isInteger(settings.width) || settings.width < 1) {
    throw malformedTimelineError(
      `Chunk width must be a positive whole number; got ${String(settings.width)}.`,
      { width: settings.width },
    );
  }
  if (!Number.isInteger(settings.height) || settings.height < 1) {
    throw malformedTimelineError(
      `Chunk height must be a positive whole number; got ${String(settings.height)}.`,
      { height: settings.height },
    );
  }
  if (!Number.isInteger(settings.crf) || settings.crf < 0 || settings.crf > 51) {
    throw malformedTimelineError(
      `Chunk CRF must be a whole number from 0 to 51; got ${String(settings.crf)}.`,
      { crf: settings.crf },
    );
  }
  if (settings.preset.trim() === '' || settings.pixelFormat.trim() === '') {
    throw malformedTimelineError('Chunk preset and pixel format must not be empty.', {
      preset: settings.preset,
      pixelFormat: settings.pixelFormat,
    });
  }
}

/**
 * Builds the ffmpeg arguments for one closed-GOP chunk, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The picture is scaled to the profile canvas, so a draft
 * profile over a final-size source cannot silently encode at the wrong
 * size. The first output frame is forced to an IDR keyframe, scene-cut
 * keyframes are disabled on both x264 and the muxer side, and the chunk
 * stops at the exact frame count, so a later stream-copy concat cannot
 * drift.
 *
 * @param options - Input, output, frame range, rate and profile settings.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E4102 when the range or encoder settings are
 *   invalid.
 */
export function buildChunkEncodeArgs(options: BuildChunkEncodeArgsOptions): string[] {
  const { range, frameRate, settings } = options;
  if (!Number.isInteger(range.startFrame) || !Number.isInteger(range.endFrame)) {
    throw malformedTimelineError('Chunk range bounds must be whole frame numbers.', {
      startFrame: range.startFrame,
      endFrame: range.endFrame,
    });
  }
  if (range.startFrame < 0 || range.endFrame <= range.startFrame) {
    throw malformedTimelineError(
      `Chunk range must be a positive frame span; got ${String(range.startFrame)}-${String(range.endFrame)}.`,
      { startFrame: range.startFrame, endFrame: range.endFrame },
    );
  }
  if (!Number.isInteger(frameRate.num) || !Number.isInteger(frameRate.den)) {
    throw malformedTimelineError('Chunk frame rate must be a whole-number ratio.', {
      num: frameRate.num,
      den: frameRate.den,
    });
  }
  if (frameRate.num <= 0 || frameRate.den <= 0) {
    throw malformedTimelineError('Chunk frame rate parts must be positive.', {
      num: frameRate.num,
      den: frameRate.den,
    });
  }
  assertEncodeSettings(settings);
  const frameCount = range.endFrame - range.startFrame;
  const seekSeconds = frameToSeconds(toFrame(range.startFrame), frameRate).toFixed(SEEK_DECIMALS);
  const rate = `${String(frameRate.num)}/${String(frameRate.den)}`;
  // The GOP equals the chunk: one keyframe at frame 0, no later
  // keyframe that could depend on a frame a neighbouring chunk owns.
  const gop = String(frameCount);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    seekSeconds,
    '-i',
    options.inputPath,
    '-map',
    '0:v:0',
    '-an',
    // The scale pins the chunk to the profile canvas even when the
    // intermediate was rendered at another size, so the cache key's
    // width and height always describe the encoded picture. The
    // setparams stamp forces the delivery colour tags onto the frames
    // (ffmpeg takes the tags from frames), after the scale.
    '-vf',
    `scale=${String(settings.width)}:${String(settings.height)}:flags=lanczos,setsar=1,${setparams({
      colorPrimaries: 'bt709',
      colorTrc: 'bt709',
      colorspace: 'bt709',
      range: 'tv',
    })}`,
  ];
  if (settings.width * settings.height >= FOUR_K_PIXELS) {
    // Constitution C9: never let one 4K encode fan out to every core.
    args.push('-threads', String(FOUR_K_THREADS));
  }
  args.push(
    '-c:v',
    'libx264',
    '-profile:v',
    'high',
    '-preset',
    settings.preset,
    '-crf',
    String(settings.crf),
    '-pix_fmt',
    settings.pixelFormat,
    // Output colour flags mirror the delivery preset; the stream-copy
    // splice keeps chunk tags, so they must be written at encode time.
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-g',
    gop,
    '-keyint_min',
    gop,
    '-sc_threshold',
    '0',
    '-x264-params',
    'open-gop=0:scenecut=0',
    '-force_key_frames',
    'expr:eq(n,0)',
    '-frames:v',
    String(frameCount),
    '-r',
    rate,
    '-fps_mode',
    'cfr',
    '-avoid_negative_ts',
    'make_zero',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
    '-map_chapters',
    '-1',
    options.outputPath,
  );
  return args;
}

/**
 * Lists the frame indexes that must sit within PSNR 50 dB of a whole
 * render: both sides of every seam, one frame before and after. The
 * first and last timeline frames are included only when they exist.
 *
 * @param chunks - Planned chunks, in timeline order.
 * @param totalFrames - Total frames of the timeline.
 * @returns Sorted unique seam frame indexes.
 */
export function seamFramesForChunks(chunks: readonly ChunkRange[], totalFrames: number): number[] {
  const seamFrames = new Set<number>();
  for (const chunk of chunks.slice(1)) {
    const seam = chunk.startFrame;
    for (const frame of [seam - 1, seam, seam + 1]) {
      if (frame >= 0 && frame < totalFrames) {
        seamFrames.add(frame);
      }
    }
  }
  return [...seamFrames].sort((firstFrame, secondFrame) => firstFrame - secondFrame);
}
