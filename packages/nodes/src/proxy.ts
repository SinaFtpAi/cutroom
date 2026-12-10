import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { isFourKInput, probeMedia, run, scale } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `proxy` node kind (task P2.12): a 720 px wide H.264 copy of an
 * ingested source for the picks page and for review playback. Proxies
 * are scaled down with lanczos (never up: a source narrower than the
 * proxy width keeps its width), encoded with dense keyframes (a
 * keyframe at least every half second, so a reviewer scrubbing to any
 * frame decodes at most a handful of frames from the nearest key), and
 * stripped of all source metadata. The exact frame count of the source
 * is verified on the output before it is renamed into place, so a
 * proxy always lines up frame-for-frame with the picture it stands in
 * for. Like every node, it writes its output under `ctx.tmpDir` and
 * returns that path; the executor publishes it into the store.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe the source, encode, verify the
 * proxy and stamp its asset in one dispatch (the same shape as the
 * other node kinds in this package).
 */

/**
 * Memory cap for one proxy run, in megabytes: decoding one 4K stream
 * (constitution C9, held via `decoders4k: 1`) and scaling plus encoding
 * 720 px H.264 must fit inside it.
 */
export const PROXY_MEMORY_MB = 2048;

/**
 * Default proxy width in pixels: the picks page and review players
 * show the source at most this wide, so wider copies only cost decode
 * time and disk.
 */
export const PROXY_WIDTH = 720;

/**
 * Default x264 constant rate factor for proxies: review-legible at
 * 720 px without spending delivery bitrate on a stand-in picture.
 */
export const PROXY_CRF = 23;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const PROXY_NODE_VERSION = '1' as const;

/**
 * Params of the `proxy` node kind: the target width in pixels (never
 * upscaled past) and the x264 CRF. Both default to the picks/review
 * stand-in the task defines (720 px, CRF 23).
 */
export const ProxyParamsSchema = z.strictObject({
  width: z.number().int().positive().default(PROXY_WIDTH),
  crf: z.number().int().min(0).max(51).default(PROXY_CRF),
});

/**
 * Parsed params of the `proxy` node kind.
 */
export type ProxyParams = z.infer<typeof ProxyParamsSchema>;

/**
 * Options for {@link buildProxyArgs}.
 */
export interface BuildProxyArgsOptions {
  /** Source media file to proxy (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Target width in pixels; narrower sources keep their width. */
  width: number;
  /** x264 constant rate factor, 0 to 51. */
  crf: number;
  /** Exact number of frames the proxy must contain (the source count). */
  frameCount: Frame;
  /** Source frame rate; sets the matching `-t` and the keyframe interval. */
  frameRate: Rate;
  /** True when the source carries an audio stream to keep. */
  hasAudio: boolean;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
}

/**
 * Builds a registered error for one proxy failure.
 *
 * @param code - Registered finding code, such as `CR-E2001`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function proxyFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Keyframe interval for a proxy at one rate: half a second of frames,
 * rounded to a whole frame and at least 1, so scrubbing stays dense at
 * 24, 30 and 59.94 fps alike.
 *
 * @param rate - Source frame rate.
 * @returns GOP length in frames.
 */
export function proxyGopForRate(rate: Rate): number {
  return Math.max(1, Math.round(rate.num / rate.den / 2));
}

/**
 * Builds ffmpeg arguments for one proxy encode, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * The scale filter caps the width at the proxy width without
 * upscaling (`min(width, iw)`) and keeps the height even (`-2`) for
 * `yuv420p`; every encode passes both `-frames:v N` and the matching
 * `-t`, strips all source metadata, and writes `moov` first
 * (`+faststart`) so the picks page can start playing immediately.
 * 4K inputs run with `-threads 2` on decode and encode (C9).
 *
 * @param options - Input, output, size, quality and probed streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for an invalid width or CRF;
 *   CR-E3101 for a zero frame count; CR-E1001 for an invalid frame or
 *   rate (from the time conversion).
 */
export function buildProxyArgs(options: BuildProxyArgsOptions): string[] {
  if (!Number.isInteger(options.width) || options.width < 1) {
    throw proxyFailure(
      'CR-E3003',
      `Proxy width must be a positive whole number of pixels; got ${String(options.width)}.`,
      'Pass a proxy width such as 720.',
      { width: options.width },
    );
  }
  if (!Number.isInteger(options.crf) || options.crf < 0 || options.crf > 51) {
    throw proxyFailure(
      'CR-E3003',
      `Proxy CRF must be a whole number from 0 to 51; got ${String(options.crf)}.`,
      'Pass an x264 CRF such as 23.',
      { crf: options.crf },
    );
  }
  if (options.frameCount < 1) {
    throw proxyFailure(
      'CR-E3101',
      `Proxy encode needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the source again so the proxy frame count is the source frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const gop = String(proxyGopForRate(options.frameRate));
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath);
  args.push('-map', '0:v:0');
  if (options.hasAudio) {
    args.push('-map', '0:a:0');
  }
  args.push(
    '-vf',
    scale({ width: `min(${String(options.width)},iw)`, height: -2, flags: 'lanczos' }),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(options.crf),
    '-preset',
    'veryfast',
    '-g',
    gop,
    '-keyint_min',
    gop,
  );
  if (options.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1');
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push('-map_chapters', '-1', '-movflags', '+faststart');
  args.push(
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
 * Options for {@link assertProxyOutput}.
 */
export interface AssertProxyOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the proxy was encoded from, named in a failure. */
  sourcePath: string;
  /** Exact frame count the proxy must contain (the source count). */
  expectedFrameCount: number;
  /** Exact displayed width the proxy must have. */
  expectedWidth: number;
  /** Probe result of the finished proxy file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished proxy holds the source frame count, is H.264 and
 * is exactly the expected width, throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the proxy is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed proxy.
 * @throws {CutroomError} CR-E3101 when frames, codec or width disagree.
 */
export function assertProxyOutput(options: AssertProxyOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw proxyFailure(
      'CR-E3101',
      `Proxy frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the proxy so it is encoded again with the exact source frame count.',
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
    options.outputProbe.width !== options.expectedWidth
  ) {
    throw proxyFailure(
      'CR-E3101',
      `Proxy size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)} px wide, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)} px.`,
      'Re-run the proxy so it is encoded again at the proxy width.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        actualWidth: options.outputProbe.width,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
}

/**
 * Computes the displayed width of a probed source: coded width, or
 * coded height when the display rotation is a quarter turn, because
 * ffmpeg autorotates quarter-turn sources before the scale filter.
 *
 * @param codedWidth - Coded picture width, or null when unknown.
 * @param codedHeight - Coded picture height, or null when unknown.
 * @param rotation - Display rotation in degrees.
 * @returns The displayed width, or null when either side is unknown.
 */
function displayedWidth(
  codedWidth: number | null,
  codedHeight: number | null,
  rotation: number,
): number | null {
  if (codedWidth === null || codedHeight === null) {
    return null;
  }
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized === 90 || normalized === 270 ? codedHeight : codedWidth;
}

/**
 * Creates the `proxy` node kind.
 *
 * @returns The `proxy` node kind.
 */
export function createProxyNode(): NodeKind<ProxyParams, { video: 'video' }> {
  return {
    kind: 'proxy',
    version: PROXY_NODE_VERSION,
    params: ProxyParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: PROXY_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<ProxyParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw proxyFailure(
          'CR-E2001',
          'The proxy node has no video input.',
          'Connect a video asset to the video input of the proxy node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw proxyFailure(
          'CR-E3002',
          `Media file has no usable video stream to proxy: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate' },
        );
      }
      if (probe.durationFrames < 1) {
        throw proxyFailure(
          'CR-E3002',
          `Media file has no frames to proxy: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const frameCount = probe.durationFrames;
      const sourceWidth = displayedWidth(probe.width, probe.height, probe.rotation);
      if (sourceWidth === null) {
        throw proxyFailure(
          'CR-E3002',
          `Media file reports no picture size to proxy: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const expectedWidth = Math.min(ctx.params.width, sourceWidth);
      // The node contract: outputs are written under `ctx.tmpDir` and
      // those paths returned; the executor publishes them into the
      // store (`ctx.outDir`/`workDir`) atomically on success.
      const outputPath = join(ctx.tmpDir, 'proxy.mp4');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = buildProxyArgs({
          inputPath: video.path,
          outputPath: tempPath,
          width: ctx.params.width,
          crf: ctx.params.crf,
          frameCount,
          frameRate: probe.frameRate,
          hasAudio: probe.audio !== null,
          inputWidth: probe.width,
          inputHeight: probe.height,
        });
        await run('ffmpeg', argv, { memoryMb: PROXY_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertProxyOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(frameCount),
          expectedWidth,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for the
        // executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the proxy output file: ${outputPath}.`,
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
        const hash = createHash('sha256');
        await pipeline(createReadStream(outputPath), hash);
        sha256 = hash.digest('hex');
        bytes = (await stat(outputPath)).size;
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished proxy output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Proxied ${video.path}: ${String(Number(frameCount))} frames at ${String(expectedWidth)} px wide.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'proxy',
            kind: 'proxy',
            kindVersion: PROXY_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `proxy` node kind: the shared instance planners and executors
 * register.
 */
export const proxyNode: NodeKind<ProxyParams, { video: 'video' }> = createProxyNode();
