import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { isFourKInput, probeMedia, run, scale } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';
import { resolveProfileTargetSize } from './encode.js';

/**
 * The `render-layer` node kind at its profile scale (task P8.08):
 * one graphics layer rendered to an alpha picture the compositor
 * overlays on the base. Draft renders the layer at proxy scale
 * (the derived 720p size, never upscaled) with a coarse VP9 alpha
 * encode, so layer previews stay cheap; final renders at the
 * explicit preset size with the alpha encode at full quality. The
 * layer's frame count and timing are identical in both profiles:
 * only the picture size and encode quality change.
 *
 * The output is a VP9 alpha WebM (the media `alpha` preset's codec
 * and pixel format, `packages/media/src/encode.ts`), because
 * layers carry transparency the H.264 profile encodes cannot.
 * Rendering the HyperFrames composition itself is the P5 graphics
 * work; this kind renders the wired layer stream at the profile
 * scale until that lands, and its scale, frame-exactness and
 * alpha-preservation rules are the ones that work will keep.
 */

/**
 * Memory cap for one layer render, in megabytes. Mirrors the
 * compiler's planned `render-layer` entry in
 * `packages/core/src/compile.ts` (2048 MB, heavy).
 */
export const RENDER_LAYER_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and produced asset provenance.
 */
const RENDER_LAYER_NODE_VERSION = '1' as const;

/**
 * VP9 CRF of a draft layer render: coarse is fine at proxy scale.
 */
const RENDER_LAYER_DRAFT_CRF = 35;

/**
 * VP9 CRF of a final layer render: the media alpha preset's CRF.
 */
const RENDER_LAYER_FINAL_CRF = 20;

/**
 * Graphics layer names a render-layer execution may name, matching
 * the layer values an edit cue carries (architecture section 3.3).
 */
export const RENDER_LAYER_NAMES = ['back', 'front', 'wall', 'full'] as const;

/**
 * Params of the `render-layer` node kind: the render profile, the
 * target size as an explicit pair (the preset size for `final`;
 * for `draft` a pair wins over the derived proxy size), and the
 * layer being rendered. The pair is refused half-given, since one
 * side alone would stretch the layer picture.
 */
export const RenderLayerParamsSchema = z
  .strictObject({
    profile: z
      .enum(['draft', 'final'])
      .default('final')
      .describe('Render profile: draft at proxy scale, or final at the preset size.'),
    width: z.number().int().positive().optional().describe('Target width in pixels.'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    layer: z
      .enum(RENDER_LAYER_NAMES)
      .optional()
      .describe('Graphics layer being rendered: back, front, wall, or full.'),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error: 'Profile target size needs both width and height, or neither; pass both or omit both.',
    path: ['width'],
  });

/**
 * Parsed params of the `render-layer` node kind.
 */
export type RenderLayerParams = z.infer<typeof RenderLayerParamsSchema>;

/**
 * Builds a registered error for one render-layer failure.
 *
 * @param code - Registered finding code, such as `CR-E6602`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function renderLayerFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Options for {@link buildRenderLayerArgs}.
 */
export interface BuildRenderLayerArgsOptions {
  /** Source layer media file (probed before spawning). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Exact target width in pixels. */
  width: number;
  /** Exact target height in pixels. */
  height: number;
  /** VP9 constant rate factor, 0 to 63. */
  crf: number;
  /** Exact number of frames the output must contain. */
  frameCount: Frame;
  /** Timeline frame rate; sets the matching `-t` and output `-r`. */
  frameRate: Rate;
  /** Coded input width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded input height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
}

/**
 * Builds ffmpeg arguments for one alpha layer render, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The layer scales to the exact target size with
 * lanczos and encodes as VP9 alpha (`yuva420p`, `-b:v 0` so CRF
 * governs, `-auto-alt-ref 0` because alternate-reference frames
 * are incompatible with VP9 alpha — the media alpha preset's
 * rules), with no audio, metadata stripped, and both
 * `-frames:v N` and the matching `-t` plus output `-r` bounding
 * the frame count exactly. 4K inputs run with `-threads 2` (C9).
 *
 * @param options - Input, output, size, quality and streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E6601 for an invalid size or CRF, or a
 *   zero frame count; CR-E1001 for an invalid frame or rate.
 */
export function buildRenderLayerArgs(options: BuildRenderLayerArgsOptions): string[] {
  if (
    !Number.isInteger(options.width) ||
    options.width < 1 ||
    !Number.isInteger(options.height) ||
    options.height < 1
  ) {
    throw renderLayerFailure(
      'CR-E6601',
      `Render layer target size must be positive whole pixels; got ${String(options.width)}x${String(options.height)}.`,
      'Pass positive whole target width and height values.',
      { width: options.width, height: options.height },
    );
  }
  if (!Number.isInteger(options.crf) || options.crf < 0 || options.crf > 63) {
    throw renderLayerFailure(
      'CR-E6601',
      `Render layer CRF must be a whole number from 0 to 63; got ${String(options.crf)}.`,
      'Pass a VP9 CRF such as 35 for draft or 20 for final.',
      { crf: options.crf },
    );
  }
  if (options.frameCount < 1) {
    throw renderLayerFailure(
      'CR-E6601',
      `Render layer needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the layer input again so the frame count is the input frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(
    '-i',
    options.inputPath,
    '-map',
    '0:v:0',
    '-vf',
    scale({ width: options.width, height: options.height, flags: 'lanczos' }),
    '-c:v',
    'libvpx-vp9',
    '-pix_fmt',
    'yuva420p',
    '-crf',
    String(options.crf),
    '-b:v',
    '0',
    '-auto-alt-ref',
    '0',
    '-an',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
    '-r',
    `${String(options.frameRate.num)}/${String(options.frameRate.den)}`,
    options.outputPath,
  );
  return args;
}

/**
 * Options for {@link assertRenderLayerOutput}.
 */
export interface AssertRenderLayerOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was rendered, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have. */
  expectedWidth: number;
  /** Exact displayed height the output must have. */
  expectedHeight: number;
  /** Probe result of the finished render-layer file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished layer render holds the exact frame count at
 * the exact profile size as VP9. The alpha pixel format is not
 * checked here: VP9 alpha in WebM rides an auxiliary stream, so
 * ffprobe reports the main stream as plain `yuv420p` even when the
 * encode carried alpha; the builder's `-pix_fmt yuva420p` (pinned
 * by its tests) is what requests alpha at encode time.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutroomError} CR-E6602 when frames, codec or size disagree.
 */
export function assertRenderLayerOutput(options: AssertRenderLayerOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw renderLayerFailure(
      'CR-E6602',
      `Render layer frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-render the layer so it is encoded again with the exact input frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  const displayed = displayedSize(
    options.outputProbe.width,
    options.outputProbe.height,
    options.outputProbe.rotation,
  );
  // Optional reads keep a probe without a picture size a mismatch
  // instead of a crash: undefined never equals an expected size.
  const pictureMatches =
    displayed?.width === options.expectedWidth && displayed.height === options.expectedHeight;
  if (options.outputProbe.video?.codecName !== 'vp9' || !pictureMatches) {
    throw renderLayerFailure(
      'CR-E6602',
      `Render layer size, codec or alpha mismatch for ${options.outputPath}: expected vp9 alpha at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-render the layer so it is encoded again as VP9 alpha at the profile target size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
        actualPixelFormat: options.outputProbe.video?.pixelFormat ?? null,
      },
    );
  }
}

/**
 * Creates the `render-layer` node kind.
 *
 * @returns The `render-layer` node kind.
 */
export function createRenderLayerNode(): NodeKind<RenderLayerParams, { video: 'video' }> {
  return {
    kind: 'render-layer',
    version: RENDER_LAYER_NODE_VERSION,
    params: RenderLayerParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    // One layer decode plus the VP9 encode (C9): heavy, and one 4K
    // decoder while the layer decodes. Mirrors the compiler's
    // planned `render-layer` entry (2048 MB, heavy).
    resources: { heavy: true, memoryMb: RENDER_LAYER_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<RenderLayerParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw renderLayerFailure(
          'CR-E2001',
          'The render-layer node has no video input.',
          'Connect the layer video asset to the video input of the render-layer node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw renderLayerFailure(
          'CR-E3002',
          `Media file has no usable video stream to render as a layer: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      if (probe.durationFrames < 1) {
        throw renderLayerFailure(
          'CR-E3002',
          `Media file has no frames to render as a layer: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null) {
        throw renderLayerFailure(
          'CR-E3002',
          `Media file reports no picture size to render as a layer: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const target = resolveProfileTargetSize({
        inputWidth: displayed.width,
        inputHeight: displayed.height,
        profile: ctx.params.profile,
        width: ctx.params.width,
        height: ctx.params.height,
      });
      const isDraft = ctx.params.profile === 'draft';

      const outputPath = join(ctx.tmpDir, 'render-layer.webm');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await run(
          'ffmpeg',
          buildRenderLayerArgs({
            inputPath: video.path,
            outputPath: tempPath,
            width: target.width,
            height: target.height,
            crf: isDraft ? RENDER_LAYER_DRAFT_CRF : RENDER_LAYER_FINAL_CRF,
            frameCount: probe.durationFrames,
            frameRate: probe.frameRate,
            inputWidth: probe.width,
            inputHeight: probe.height,
          }),
          { memoryMb: RENDER_LAYER_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertRenderLayerOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          expectedWidth: target.width,
          expectedHeight: target.height,
          outputProbe,
        });
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the render-layer output file: ${outputPath}.`,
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
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished render-layer output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Rendered layer ${video.path} (${ctx.params.profile}) at ${String(target.width)}x${String(target.height)}, ${String(Number(probe.durationFrames))} frames.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'render-layer',
            kind: 'render-layer',
            kindVersion: RENDER_LAYER_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `render-layer` node kind: the shared instance planners register.
 */
export const renderLayerNode: NodeKind<RenderLayerParams, { video: 'video' }> =
  createRenderLayerNode();
