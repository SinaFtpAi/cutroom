import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { CutroomError, finding } from '@cutroom/core';
import { probeMedia, run, setptsForRate } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

/**
 * The `matte` node kind (task P4.08): builds the person alpha the grade
 * and punch chains read. The takes video is first re-encoded to the
 * timeline rate with the frame-exact `setpts` form, the 13-frame matte
 * lesson from P2.12: a matte made from a video whose timestamps drift
 * comes out with a different frame count than the picture, and every
 * later frame index is then off. The retimed clip is matted by the
 * `mattehq` bridge tool (BiRefNet), the alpha is eroded and feathered
 * with the preset pixel widths, and its frame count is compared with
 * the source before it is stamped (`CR-E3501` on a mismatch).
 *
 * `enabled: false` is the preset switch: it produces an empty (black)
 * alpha of the same frame count and rate, and never starts the bridge,
 * so a preset that turns the matte off spends no GPU time. The
 * compiler already drops the matte/head-track entries for such a
 * preset; the node keeps the same promise for direct plans.
 */

/**
 * Memory cap for one matte run, in megabytes: decoding one 4K stream
 * (constitution C9, held via `decoders4k: 1`) and matting it on the GPU
 * or CPU must fit inside it.
 */
export const MATTE_MEMORY_MB = 4096;

/**
 * Version of this node kind; bumped when its output can change.
 */
const MATTE_NODE_VERSION = '2' as const;

/**
 * Bridge timeout for one matte, in milliseconds: BiRefNet on the CPU
 * runs roughly 2.5 s per frame, so a long take can take hours; the cap
 * still bounds a hang.
 */
const MATTE_TIMEOUT_MS = 6 * 60 * 60_000;

/**
 * Params of the `matte` node kind. The compiler fills these from the
 * preset `matte` block (`engine`, `device`, `erode_px`,
 * `feather_px`); `enabled` mirrors `matte.enabled` for direct plans.
 * A fractional preset erosion is rounded to whole pixels because the
 * ffmpeg erosion filter steps by one pixel at a time.
 */
export const MatteParamsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  engine: z.string().trim().min(1).default('mattehq'),
  device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
  // The preset accepts any nonnegative pixel width, including a
  // fractional one; ffmpeg erosion works in whole pixels, so round here
  // once instead of rejecting a valid preset or passing 1.5 to a filter
  // that expects a count.
  erodePx: z
    .number()
    .nonnegative()
    .transform((value) => Math.round(value))
    .default(0),
  featherPx: z.number().nonnegative().default(0),
});

/**
 * Parsed params of the `matte` node kind.
 */
export type MatteParams = z.infer<typeof MatteParamsSchema>;

/**
 * Options for {@link buildMatteRetimeArgs}.
 */
export interface BuildMatteRetimeArgsOptions {
  /** Source video to retime. */
  inputPath: string;
  /** Destination of the retimed clip. */
  outputPath: string;
  /** Timeline frame rate the matte must run at. */
  frameRate: { num: number; den: number };
  /** Exact number of frames the retimed clip must hold. */
  frameCount: number;
}

/**
 * Builds the ffmpeg arguments that re-encode a take at the timeline
 * rate with the frame-exact `setpts` expression for that rate.
 *
 * The timestamp rewrite is the point: it makes frame N the time
 * `N / FPS`, so a variable-rate or drifted source lands on exact frame
 * boundaries instead of the 13-frame slip the matte chain hit before
 * P2.12. The shared {@link setptsForRate} helper writes the rate into
 * the expression (`setpts=N/(30*TB)`); ffmpeg has no `FPS` variable, so
 * a literal `FPS` fails to parse. The frame count is pinned with
 * `-frames:v`, and audio is dropped because the alpha is picture only.
 *
 * @param options - Input, output, rate and exact frame count.
 * @returns ffmpeg arguments in spawn order, without the executable.
 */
export function buildMatteRetimeArgs(options: BuildMatteRetimeArgsOptions): string[] {
  const fps = `${String(options.frameRate.num)}/${String(options.frameRate.den)}`;
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vf',
    setptsForRate(options.frameRate),
    '-r',
    fps,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '12',
    '-preset',
    'veryfast',
    '-an',
    '-frames:v',
    String(options.frameCount),
    '-map_metadata',
    '-1',
    options.outputPath,
  ];
}

/**
 * Options for {@link buildMatteFinishArgs}.
 */
export interface BuildMatteFinishArgsOptions {
  /** Alpha video the tool produced. */
  inputPath: string;
  /** Destination of the finished alpha. */
  outputPath: string;
  /** Erosion width in pixels; 0 leaves the edge alone. */
  erodePx: number;
  /** Feather soft-edge width in pixels; 0 leaves the edge hard. */
  featherPx: number;
}

/**
 * Builds the ffmpeg arguments that apply the preset erosion and feather
 * to a raw alpha.
 *
 * Erosion shrinks the person mask by `erodePx` pixels before the
 * feather softens the new edge by `featherPx`, the order the preset
 * sizes assume: feathering first would blur the original edge and then
 * erode into the blur. Each eroded pixel is one full-neighbour
 * `erosion` pass, because the filter's `coordinates` option is a
 * neighbour bitmask and not a width. Both filters run in one pass on
 * the gray plane, so the output stays a single alpha video.
 *
 * @param options - Input, output and the two pixel widths.
 * @returns ffmpeg arguments in spawn order, without the executable.
 */
export function buildMatteFinishArgs(options: BuildMatteFinishArgsOptions): string[] {
  const filters = ['format=gray'];
  // `erosion` takes a 0..255 neighbour bitmask, not a radius: 255 means
  // every neighbour must be set, which removes one pixel from the edge.
  // Repeat it once per preset pixel so `erode_px: 2` erodes two pixels,
  // and never pass a width above 255 as a bitmask.
  const erodePixels = Math.round(options.erodePx);
  for (let pixel = 0; pixel < erodePixels; pixel += 1) {
    filters.push('erosion=coordinates=255');
  }
  if (options.featherPx > 0) {
    filters.push(`gblur=sigma=${String(options.featherPx)}`);
  }
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vf',
    filters.join(','),
    '-c:v',
    'libx264',
    '-crf',
    '12',
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-map_metadata',
    '-1',
    options.outputPath,
  ];
}

/**
 * Options for {@link assertMatteFrameCount}.
 */
export interface AssertMatteFrameCountOptions {
  /** Source the matte was made from, named in the finding. */
  sourcePath: string;
  /** Finished alpha, named in the finding. */
  alphaPath: string;
  /** Exact frame count the source holds. */
  sourceFrames: number;
  /** Probed alpha. */
  alphaProbe: MediaProbe;
}

/**
 * Asserts the finished alpha holds exactly the source frame count and
 * rate, throwing CR-E3501 on any mismatch.
 *
 * @param options - Paths, expected count and the probed alpha.
 * @throws {CutroomError} CR-E3501 when frames or rate disagree.
 */
export function assertMatteFrameCount(options: AssertMatteFrameCountOptions): void {
  const alphaFrames = Number(options.alphaProbe.durationFrames);
  if (alphaFrames !== options.sourceFrames) {
    throw new CutroomError(
      finding('CR-E3501', {
        message: `Matte frame count mismatch: ${options.sourcePath} has ${String(options.sourceFrames)} frames, the alpha has ${String(alphaFrames)}.`,
        hint: 'Re-run the matte so its alpha is built from the retimed clip with the exact take frame count.',
        data: {
          sourcePath: options.sourcePath,
          alphaPath: options.alphaPath,
          expectedFrames: options.sourceFrames,
          actualFrames: alphaFrames,
        },
      }),
    );
  }
}

/**
 * Creates the `matte` node kind around one bridge runner.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @param mediaRun - Process runner for ffmpeg; defaults to the real one.
 * @returns The `matte` node kind.
 */
export function createMatteNode(
  runner: BridgeRunner = runBridgeNode,
  mediaRun: typeof run = run,
): NodeKind<MatteParams, { alpha: 'matte' }> {
  return {
    kind: 'matte',
    version: MATTE_NODE_VERSION,
    params: MatteParamsSchema,
    inputs: { video: 'video' },
    outputs: { alpha: 'matte' },
    // BiRefNet decodes one stream and may use the GPU; the Python tool
    // takes the shared GPU lock itself while it runs CUDA, so the
    // executor must not take the same non-reentrant lock too: two
    // holders would wait on each other until the timeout.
    resources: { heavy: true, memoryMb: MATTE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<MatteParams>): Promise<{ alpha: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The matte node has no video input.',
          'Connect a video asset to the video input of the matte node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      // The bridge tool this kind calls is mattehq; another preset
      // engine would otherwise be silently measured by the wrong tool.
      if (ctx.params.enabled && ctx.params.engine !== 'mattehq') {
        throw processFailure(
          `The matte node has no implementation for engine "${ctx.params.engine}".`,
          'Set matte.engine to mattehq in the preset.',
          { reason: 'unsupported-engine', engine: ctx.params.engine },
        );
      }
      if (probe.video === null || probe.frameRate === null || probe.width === null) {
        throw processFailure(
          `Media file has no usable video stream to matte: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-video-stream' },
        );
      }
      const frameCount = Number(probe.durationFrames);
      await mkdir(ctx.tmpDir, { recursive: true });
      let alphaPath = join(ctx.tmpDir, 'alpha.mp4');
      if (!ctx.params.enabled) {
        // Empty matte: a black clip of the same size and frame count,
        // made by ffmpeg alone so the preset switch skips all GPU work.
        await mediaRun(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            `color=black:s=${String(probe.width)}x${String(probe.height)}:r=${String(probe.frameRate.num)}/${String(probe.frameRate.den)}`,
            '-frames:v',
            String(frameCount),
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-an',
            alphaPath,
          ],
          { memoryMb: MATTE_MEMORY_MB, signal: ctx.signal },
        );
      } else {
        const retimedPath = join(ctx.tmpDir, 'retimed.mp4');
        await mediaRun(
          'ffmpeg',
          buildMatteRetimeArgs({
            inputPath: video.path,
            outputPath: retimedPath,
            frameRate: ctx.rate,
            frameCount,
          }),
          { memoryMb: MATTE_MEMORY_MB, signal: ctx.signal },
        );
        const rawAlpha = await runSingleOutputBridgeOperation({
          tool: 'mattehq',
          operation: 'matte',
          outputName: 'alpha',
          inputName: 'video',
          outputType: 'matte',
          params: { device: ctx.params.device },
          input: { ...video, path: retimedPath },
          outDir: join(ctx.tmpDir, 'bridge-out'),
          tmpDir: ctx.tmpDir,
          signal: ctx.signal,
          log: ctx.log,
          findings: ctx.findings,
          runner,
          memoryMb: MATTE_MEMORY_MB,
          timeoutMs: MATTE_TIMEOUT_MS,
          kind: 'matte',
          kindVersion: MATTE_NODE_VERSION,
        });
        if (ctx.params.erodePx > 0 || ctx.params.featherPx > 0) {
          await mediaRun(
            'ffmpeg',
            buildMatteFinishArgs({
              inputPath: rawAlpha.path,
              outputPath: alphaPath,
              erodePx: ctx.params.erodePx,
              featherPx: ctx.params.featherPx,
            }),
            { memoryMb: MATTE_MEMORY_MB, signal: ctx.signal },
          );
        } else {
          // No edge work: the tool's alpha is already the finished
          // matte, so stamp it in place and skip a whole re-encode.
          alphaPath = rawAlpha.path;
        }
      }
      const alphaProbe = await probeMedia(alphaPath, { signal: ctx.signal });
      assertMatteFrameCount({
        sourcePath: video.path,
        alphaPath,
        sourceFrames: frameCount,
        alphaProbe,
      });
      const { sha256, bytes } = await hashFileSha256(alphaPath);
      ctx.log.info(`Matted ${video.path}: ${String(frameCount)} frames at the timeline rate.`);
      return {
        alpha: {
          key: sha256,
          type: 'matte',
          path: alphaPath,
          sha256,
          bytes,
          producedBy: {
            node: 'matte',
            kind: 'matte',
            kindVersion: MATTE_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `matte` node kind with the real bridge runner.
 */
export const matteNode: NodeKind<MatteParams, { alpha: 'matte' }> = createMatteNode();
