import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { isFourKInput, probeMedia, run } from '@cutwright/media';
import { z } from 'zod';

import { hashFileSha256, secondsText, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `thumbnail` node kind (task P14.01, feature F-140): extracts
 * one frame of the finished YouTube video at the preset thumbnail
 * time and stamps it as a PNG at the exact thumbnail size
 * (1280x720 by default), scaled to fit and padded, never cropped,
 * so a talking head keeps its framing. The final station shows the
 * stamp; the executor publishes it from `ctx.tmpDir` like every
 * other node output.
 */

/**
 * Memory cap for one thumbnail run, in megabytes: decoding toward
 * one frame (the node holds the single 4K decoder slot, C9) must
 * fit inside it.
 */
export const THUMBNAIL_MEMORY_MB = 1024;

/**
 * Default thumbnail width in pixels: the platform thumbnail width
 * the base YouTube preset ships.
 */
export const THUMBNAIL_DEFAULT_WIDTH = 1280;

/**
 * Default thumbnail height in pixels: 720 pairs with the 1280 width
 * for the 16:9 thumbnail.
 */
export const THUMBNAIL_DEFAULT_HEIGHT = 720;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const THUMBNAIL_NODE_VERSION = '1' as const;

/**
 * Params of the `thumbnail` node kind: the exact output size and
 * the output-timeline frame to take. The compiler converts the
 * preset `thumbnail_at_s` second to this frame; the defaults spell
 * the base YouTube preset (1280x720 at the opening frame).
 */
export const ThumbnailParamsSchema = z.strictObject({
  width: z
    .number()
    .int()
    .positive()
    .default(THUMBNAIL_DEFAULT_WIDTH)
    .describe('Thumbnail width in pixels; the output is exactly this wide.'),
  height: z
    .number()
    .int()
    .positive()
    .default(THUMBNAIL_DEFAULT_HEIGHT)
    .describe('Thumbnail height in pixels; the output is exactly this tall.'),
  atFrame: z
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe('Output-timeline frame whose picture becomes the thumbnail.'),
});

/**
 * Parsed params of the `thumbnail` node kind.
 */
export type ThumbnailParams = z.infer<typeof ThumbnailParamsSchema>;

/**
 * Options for {@link buildThumbnailArgs}.
 */
export interface BuildThumbnailArgsOptions {
  /** Finished video file to take the frame from (probed before). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Exact thumbnail width in pixels. */
  width: number;
  /** Exact thumbnail height in pixels. */
  height: number;
  /** Output-timeline frame to extract. */
  atFrame: number;
  /** Timeline rate; converts `atFrame` to the seek time in seconds. */
  frameRate: Rate;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
}

/**
 * Builds a registered error for one thumbnail failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function thumbnailFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Builds ffmpeg arguments for one thumbnail extraction, without the
 * `ffmpeg` executable: input seeking lands on the requested frame
 * time, one frame is written, and the scale-plus-pad filter fits
 * the picture inside the exact thumbnail size without cropping
 * (letterbox bars fill the remainder). 4K inputs run with
 * `-threads 2` on decode (C9).
 *
 * @param options - Input, output, size, frame and probed picture.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 for a non-positive size or a
 *   negative frame.
 */
export function buildThumbnailArgs(options: BuildThumbnailArgsOptions): string[] {
  if (!Number.isInteger(options.width) || options.width < 1) {
    throw thumbnailFailure(
      'CR-E3003',
      `Thumbnail width must be a positive whole number of pixels; got ${String(options.width)}.`,
      'Pass a thumbnail width such as 1280.',
      { width: options.width },
    );
  }
  if (!Number.isInteger(options.height) || options.height < 1) {
    throw thumbnailFailure(
      'CR-E3003',
      `Thumbnail height must be a positive whole number of pixels; got ${String(options.height)}.`,
      'Pass a thumbnail height such as 720.',
      { height: options.height },
    );
  }
  if (!Number.isInteger(options.atFrame) || options.atFrame < 0) {
    throw thumbnailFailure(
      'CR-E3003',
      `Thumbnail frame must be a nonnegative whole frame; got ${String(options.atFrame)}.`,
      'Pass the output-timeline frame to take, such as 0 for the opening frame.',
      { atFrame: options.atFrame },
    );
  }
  const seekSeconds = secondsText(frameToSeconds(toFrame(options.atFrame), options.frameRate));
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-ss', seekSeconds, '-i', options.inputPath);
  args.push(
    '-frames:v',
    '1',
    '-vf',
    `scale=${String(options.width)}:${String(options.height)}:force_original_aspect_ratio=decrease,pad=${String(options.width)}:${String(options.height)}:(ow-iw)/2:(oh-ih)/2`,
    '-q:v',
    '2',
  );
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertThumbnailOutput}.
 */
export interface AssertThumbnailOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the frame was taken from, named in a failure. */
  sourcePath: string;
  /** Exact thumbnail width the preset asks for, in pixels. */
  expectedWidth: number;
  /** Exact thumbnail height the preset asks for, in pixels. */
  expectedHeight: number;
  /** Probed output width in pixels, or null when the probe found none. */
  actualWidth: number | null;
  /** Probed output height in pixels, or null when the probe found none. */
  actualHeight: number | null;
}

/**
 * Asserts a finished thumbnail is exactly the requested size,
 * throwing CR-E3101 on any mismatch. The scale-plus-pad filter
 * cannot disagree, so a mismatch means the extraction wrote a
 * different picture; exported as the test seam the execute path
 * runs before the thumbnail is renamed into place.
 *
 * @param options - Output, source, expectations and probed size.
 * @throws {CutwrightError} CR-E3101 when the probed size disagrees.
 */
export function assertThumbnailOutput(options: AssertThumbnailOutputOptions): void {
  if (
    options.actualWidth !== options.expectedWidth ||
    options.actualHeight !== options.expectedHeight
  ) {
    throw thumbnailFailure(
      'CR-E3101',
      `Thumbnail size mismatch for ${options.outputPath}: expected ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.actualWidth)}x${String(options.actualHeight)}.`,
      'Re-run the thumbnail node so the frame is extracted at the exact thumbnail size again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.actualWidth,
        actualHeight: options.actualHeight,
      },
    );
  }
}

/**
 * Creates the `thumbnail` node kind.
 *
 * @returns The `thumbnail` node kind.
 */
export function createThumbnailNode(): NodeKind<ThumbnailParams, { thumbnail: 'image' }> {
  return {
    kind: 'thumbnail',
    version: THUMBNAIL_NODE_VERSION,
    params: ThumbnailParamsSchema,
    inputs: { video: 'video' },
    outputs: { thumbnail: 'image' },
    resources: { heavy: true, memoryMb: THUMBNAIL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<ThumbnailParams>): Promise<Record<'thumbnail', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw thumbnailFailure(
          'CR-E2001',
          'The thumbnail node has no video input.',
          'Connect the finished video asset to the video input of the thumbnail node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw thumbnailFailure(
          'CR-E3002',
          `Media file has no usable video stream to take a thumbnail from: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      if (ctx.params.atFrame >= Number(probe.durationFrames)) {
        throw thumbnailFailure(
          'CR-E3003',
          `Thumbnail frame ${String(ctx.params.atFrame)} is not inside the video of ${String(Number(probe.durationFrames))} frames: ${video.path}.`,
          'Set the thumbnail frame to a frame inside the video, such as 0 for the opening frame.',
          {
            path: video.path,
            atFrame: ctx.params.atFrame,
            durationFrames: Number(probe.durationFrames),
          },
        );
      }
      // The node contract: outputs are written under `ctx.tmpDir` and
      // those paths returned; the executor publishes them into the
      // store atomically on success.
      const outputPath = join(ctx.tmpDir, 'thumbnail.png');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = buildThumbnailArgs({
          inputPath: video.path,
          outputPath: tempPath,
          width: ctx.params.width,
          height: ctx.params.height,
          atFrame: ctx.params.atFrame,
          frameRate: probe.frameRate,
          inputWidth: probe.width,
          inputHeight: probe.height,
        });
        await run('ffmpeg', argv, { memoryMb: THUMBNAIL_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertThumbnailOutput({
          outputPath,
          sourcePath: video.path,
          expectedWidth: ctx.params.width,
          expectedHeight: ctx.params.height,
          actualWidth: outputProbe.width,
          actualHeight: outputProbe.height,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir`.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the thumbnail output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished thumbnail output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Took the thumbnail frame ${String(ctx.params.atFrame)} from ${video.path} at ${String(ctx.params.width)}x${String(ctx.params.height)}.`,
      );
      return {
        thumbnail: {
          key: sha256,
          type: 'image',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'thumbnail',
            kind: 'thumbnail',
            kindVersion: THUMBNAIL_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `thumbnail` node kind: the shared instance planners and
 * executors register.
 */
export const thumbnailNode: NodeKind<ThumbnailParams, { thumbnail: 'image' }> =
  createThumbnailNode();
