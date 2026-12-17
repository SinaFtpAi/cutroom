import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { materializeLayerProject } from '@cutwright/graphics';
import { isFourKInput, probeMedia, run, scale } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { createSystemHyperframesRunner, planFrontKeyframes, renderLayer } from '@cutwright/render';
import type { HyperframesRunner, LayerRenderResult } from '@cutwright/render';
import { LayerSchema } from '@cutwright/schema';
import { z } from 'zod';

import { resolveProfileTargetSize } from './encode.js';
import { processFailure } from './internal/bridge-helpers.js';
import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `render-layer` node kind, reconciling tasks P5.09 and P8.08.
 * It has two input modes, selected by the wired input port:
 *
 * 1. Composition mode (P5.09, the declared `composition` input): a
 *    pure TypeScript node, no bridge process, that consumes one
 *    bundled layer composition from `compose-layers`,
 *    materialises its HyperFrames project, checks and renders the
 *    layer through `@cutwright/render` (pinned HyperFrames, CPU,
 *    `--strict`, telemetry off, worker count from
 *    `hyperframes/api`), and stamps the transparent movie as a
 *    `video` asset. The front layer renders only its unique
 *    caption keyframes by default (words and cue edges from the
 *    generated `data.js`); every layer's HyperFrames caches are
 *    cleaned by the render package after the layer.
 * 2. Profile video mode (P8.08, the optional `video` input): one
 *    wired layer stream encoded to a VP9 alpha WebM at its profile
 *    scale. Draft renders at proxy scale (the derived 720p size,
 *    never upscaled) with a coarse encode; final renders at the
 *    explicit preset size at full quality. The frame count and
 *    timing are identical in both profiles: only the picture size
 *    and encode quality change.
 *
 * When both inputs are wired, composition mode wins. The
 * composition-mode params (`format`, `workers`, `frameRange`,
 * `hdr`, `motionBlur`, `totalFrames`, `spoolMaxBytes`,
 * `useKeyframes`, `timeoutMs`) govern mode 1; the profile params
 * (`profile`, `width`, `height`) govern mode 2. One execution
 * renders one named layer. The compiler's provisional ports and
 * params for this kind (video pass-through, `{rate}`) predate both
 * implementations; the params schema accepts the compiled `{rate}`
 * shape so the later runner wiring only adds the remaining fields.
 */

/**
 * Memory cap for one render-layer run, in megabytes: the
 * compiler's provisional 2048 MB declaration for this kind
 * stands, and the heavy lock is declared with it (C9).
 */
export const RENDER_LAYER_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change,
 * and part of every cache key and of each produced asset's
 * provenance. HyperFrames renders are not byte-deterministic
 * (the pinned encoder varies run to run, P5.00 measurements), so
 * the kind declares itself non-deterministic below.
 */
const RENDER_LAYER_NODE_VERSION = '1' as const;

/** One exact frame count at the params boundary. */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * Graphics layer names a render-layer execution may name, matching
 * the layer values an edit cue carries (architecture section 3.3).
 */
export const RENDER_LAYER_NAMES = ['back', 'front', 'wall', 'full'] as const;

/**
 * VP9 CRF of a draft layer render: coarse is fine at proxy scale.
 */
const RENDER_LAYER_DRAFT_CRF = 35;

/**
 * VP9 CRF of a final layer render: the media alpha preset's CRF.
 */
const RENDER_LAYER_FINAL_CRF = 20;

/**
 * Params of the `render-layer` node kind. `layer` names the one
 * layer this execution renders (required at execution time in
 * composition mode); `profile`, `width` and `height` govern the
 * profile video mode, where the target size as an explicit pair
 * wins (the preset size for `final`; for `draft` a pair wins over
 * the derived proxy size) and the pair is refused half-given, since
 * one side alone would stretch the layer picture. `format` picks
 * the transparent movie kind in composition mode (ProRes 4444 MOV
 * by default, WebM alpha on request); `workers` overrides the
 * `hyperframes/api` sizing; `frameRange` restricts the render to
 * an exact frame span; `hdr` forces HDR passthrough; `motionBlur:
 * 'off'` disables authored page motion blur; `totalFrames`
 * overrides the count in the generated data file; `spoolMaxBytes`
 * bounds the frame spool (default 2 GB in the render package);
 * `useKeyframes` turns the front-layer keyframe optimisation off;
 * `timeoutMs` bounds each HyperFrames invocation. The compiler
 * today emits only `{rate}`, which the schema accepts; rate comes
 * from the run context.
 */
export const RenderLayerParamsSchema = z
  .strictObject({
    profile: z
      .enum(['draft', 'final'])
      .default('final')
      .describe('Render profile: draft at proxy scale, or final at the preset size.'),
    width: z.number().int().positive().optional().describe('Target width in pixels.'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    layer: LayerSchema.describe(
      'Graphics layer this execution renders: back, front, wall, or full.',
    ).optional(),
    format: z
      .enum(['prores4444', 'webm-alpha'])
      .describe('Transparent movie kind: prores4444 MOV or webm-alpha.')
      .default('prores4444'),
    workers: z
      .number()
      .int()
      .positive()
      .describe('Render worker count; absent sizes via hyperframes/api.')
      .optional(),
    frameRange: z
      .strictObject({
        startFrame: FrameCountSchema.describe('First frame to render, inclusive.'),
        endFrame: z.number().int().positive().describe('First frame after the range, exclusive.'),
      })
      .describe('Exact frame range to render; absent renders the whole timeline.')
      .optional(),
    motionBlur: z
      .enum(['on', 'off'])
      .describe('Authored page motion blur: off disables it, on keeps the composition setting.')
      .optional(),
    hdr: z.boolean().describe('Force HDR output passthrough for this layer.').default(false),
    totalFrames: z
      .number()
      .int()
      .positive()
      .describe('Total timeline frames; defaults to the generated data file count.')
      .optional(),
    spoolMaxBytes: z
      .number()
      .int()
      .positive()
      .describe('Frame spool byte cap; defaults to the render package 2 GB bound.')
      .optional(),
    useKeyframes: z
      .boolean()
      .describe('Render only unique front caption keyframes and hold them; default true.')
      .default(true),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .describe('Per-invocation HyperFrames timeout in milliseconds.')
      .optional(),
    rate: z
      .strictObject({
        num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
        den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
      })
      .describe('Compiler-supplied rate, accepted for wiring compatibility; the run rate wins.')
      .optional(),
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
 * The timeline fields this node reads from the generated layer
 * `data.js`: total frames, word spans, and cue mount windows
 * (the front keyframe planner's change points).
 */
const LayerDataSchema = z.object({
  timeline: z.object({
    frames: z.number().int().positive(),
  }),
  words: z.array(z.object({ startFrame: FrameCountSchema, endFrame: FrameCountSchema })).optional(),
  cues: z.array(z.object({ startFrame: FrameCountSchema, endFrame: FrameCountSchema })).optional(),
});

/**
 * Injectable seams for {@link createRenderLayerNode}: tests fake
 * the HyperFrames runner while the default node spawns the
 * pinned CLI through the render package's system runner.
 */
export interface RenderLayerNodeDeps {
  /** HyperFrames runner; defaults to the capped system runner. */
  runner?: HyperframesRunner;
}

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
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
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
 * are incompatible with VP9 alpha: the media alpha preset's
 * rules), with no audio, metadata stripped, and both
 * `-frames:v N` and the matching `-t` plus output `-r` bounding
 * the frame count exactly. 4K inputs run with `-threads 2` (C9).
 *
 * @param options - Input, output, size, quality and streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E6601 for an invalid size or CRF, or a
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
 * @throws {CutwrightError} CR-E6602 when frames, codec or size disagree.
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
 * Parses the generated `data.js` document body into JSON data:
 * the generator writes one `window.CUTWRIGHT_LAYER_DATA = {...};`
 * assignment, so the object text is extracted and JSON-parsed
 * at this boundary.
 *
 * @param dataText - `data.js` file text.
 * @returns The parsed document, or null when unusable.
 */
function parseLayerDataText(dataText: string): unknown {
  const match = /=\s*(\{[\s\S]*\});?\s*$/u.exec(dataText.trim());
  if (match?.[1] === undefined) {
    return null;
  }
  try {
    return JSON.parse(match[1].replaceAll('<\\/', '</')) as unknown;
  } catch {
    return null;
  }
}

/**
 * Runs composition mode (P5.09): materialises the bundled layer
 * composition, reads its timeline data, plans front keyframes,
 * renders through the render package, surfaces cleanup warnings,
 * and stamps the asset.
 *
 * @param ctx - Node execution context.
 * @param composition - Bundled layer composition asset.
 * @param runner - HyperFrames runner seam.
 * @returns The stamped video asset by port.
 */
async function executeCompositionMode(
  ctx: NodeContext<RenderLayerParams>,
  composition: Asset,
  runner: HyperframesRunner,
): Promise<Record<'video', Asset>> {
  const params = ctx.params;
  const layer = params.layer;
  if (layer === undefined) {
    throw processFailure(
      'The render-layer node has no layer param.',
      'Set the layer param (back, front, wall, or full) of the render-layer node to name the layer to render.',
      { reason: 'missing-layer' },
    );
  }
  const projectDir = join(ctx.tmpDir, 'project', layer);
  try {
    materializeLayerProject(composition.path, projectDir);
  } catch (error) {
    if (error instanceof CutwrightError) {
      ctx.findings.add(error.finding);
    }
    throw error;
  }
  // Timeline truth rides in the generated data file: total
  // frames for the range check, word and cue edges for the
  // front keyframe plan.
  let dataText: string;
  try {
    dataText = await readFile(join(projectDir, 'data.js'), {
      encoding: 'utf8',
      signal: ctx.signal,
    });
  } catch (error) {
    throw processFailure(
      `The ${layer} layer project has no readable data file.`,
      'Regenerate the layer page with the compose-layers node, then run the node again.',
      { reason: 'unreadable-data', path: join(projectDir, 'data.js'), layer },
      error,
    );
  }
  const dataParsed = LayerDataSchema.safeParse(parseLayerDataText(dataText));
  if (!dataParsed.success) {
    throw processFailure(
      `The ${layer} layer data file carries no usable timeline.`,
      'Regenerate the layer page with the compose-layers node, then run the node again.',
      { reason: 'invalid-data', path: join(projectDir, 'data.js'), layer },
    );
  }
  const data = dataParsed.data;
  const totalFrames = params.totalFrames ?? data.timeline.frames;
  let frontKeyframes: number[] | undefined;
  if (layer === 'front' && params.useKeyframes) {
    try {
      frontKeyframes = planFrontKeyframes({
        totalFrames,
        words: (data.words ?? []).map((word) => ({
          startFrame: word.startFrame,
          endFrame: word.endFrame,
        })),
        cueRanges: (data.cues ?? []).map((cue) => ({
          startFrame: cue.startFrame,
          endFrame: cue.endFrame,
        })),
      }).map((frame) => Number(frame));
    } catch (error) {
      if (error instanceof CutwrightError) {
        ctx.findings.add(error.finding);
      }
      throw error;
    }
  }
  const format = params.format;
  const outputPath = join(ctx.tmpDir, `${layer}.${format === 'webm-alpha' ? 'webm' : 'mov'}`);
  let result: LayerRenderResult;
  try {
    result = await renderLayer({
      projectDir,
      layer,
      outputPath,
      spoolDir: join(ctx.tmpDir, 'spool'),
      totalFrames,
      rate: ctx.rate,
      format,
      ...(params.workers === undefined ? {} : { workers: params.workers }),
      ...(params.frameRange === undefined ? {} : { frameRange: params.frameRange }),
      ...(frontKeyframes === undefined ? {} : { frontKeyframes }),
      ...(params.motionBlur === undefined ? {} : { motionBlur: params.motionBlur }),
      hdr: params.hdr,
      ...(params.spoolMaxBytes === undefined ? {} : { spoolMaxBytes: params.spoolMaxBytes }),
      runner,
      signal: ctx.signal,
      ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
      memoryMb: RENDER_LAYER_MEMORY_MB,
    });
  } catch (error) {
    if (error instanceof CutwrightError) {
      ctx.findings.add(error.finding);
    }
    throw error;
  }
  // Cleanup leftovers never fail the render, but they are
  // never silent either: one warning per unremoved cache.
  for (const entry of result.cleanup.results) {
    if (entry.error !== undefined) {
      ctx.findings.add(
        finding('CR-W6202', {
          message: `Render cache cleanup incomplete for ${entry.path}: ${entry.error}`,
          location: { file: entry.path },
          data: { path: entry.path, layer },
        }),
      );
    }
  }
  let hashed: { sha256: string; bytes: number };
  try {
    hashed = await hashFileSha256(result.outputPath);
  } catch (error) {
    throw processFailure(
      `The rendered ${layer} layer movie could not be read back.`,
      'Check that the render-layer node temporary folder exists and is writable.',
      { reason: 'unreadable-output', path: result.outputPath, layer },
      error,
    );
  }
  ctx.log.info(
    `Rendered ${layer} layer: ${String(result.framesRendered)} frames with ${String(result.workers)} workers, spool peak ${String(result.spoolPeakBytes)} bytes.`,
  );
  return {
    video: {
      key: hashed.sha256,
      type: 'video',
      path: result.outputPath,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      producedBy: {
        node: 'render-layer',
        kind: 'render-layer',
        kindVersion: RENDER_LAYER_NODE_VERSION,
        inputs: [composition.key],
      },
    },
  };
}

/**
 * Runs profile video mode (P8.08): probes the wired layer stream,
 * scales and encodes it as VP9 alpha at the profile target size,
 * verifies the output, and stamps the asset.
 *
 * @param ctx - Node execution context.
 * @param video - Layer video asset.
 * @returns The stamped video asset by port.
 */
async function executeProfileVideoMode(
  ctx: NodeContext<RenderLayerParams>,
  video: Asset,
): Promise<Record<'video', Asset>> {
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
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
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
    throw new CutwrightError(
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
}

/**
 * Creates the `render-layer` node kind. Composition mode runs when
 * a `composition` input is wired; otherwise profile video mode
 * runs on the optional `video` input.
 *
 * @param deps - Optional runner seam for tests.
 * @returns The `render-layer` node kind.
 */
export function createRenderLayerNode(
  deps: RenderLayerNodeDeps = {},
): NodeKind<RenderLayerParams, { video: 'video' }> {
  const runner = deps.runner ?? createSystemHyperframesRunner();
  return {
    kind: 'render-layer',
    version: RENDER_LAYER_NODE_VERSION,
    params: RenderLayerParamsSchema,
    inputs: { composition: 'composition' },
    // The profile video stream (P8.08) is the optional wired layer
    // video; composition mode above stays the declared input.
    optionalInputs: { video: 'video' },
    outputs: { video: 'video' },
    // One layer decode plus the encode (C9): heavy, and one 4K
    // decoder while the layer decodes. Mirrors the compiler's
    // planned `render-layer` entry (2048 MB, heavy).
    resources: { heavy: true, memoryMb: RENDER_LAYER_MEMORY_MB, decoders4k: 1 },
    deterministic: false,
    async execute(ctx: NodeContext<RenderLayerParams>): Promise<Record<'video', Asset>> {
      const composition = ctx.inputs.composition;
      if (composition !== undefined) {
        return executeCompositionMode(ctx, composition, runner);
      }
      const video = ctx.inputs.video;
      if (video !== undefined) {
        return executeProfileVideoMode(ctx, video);
      }
      throw processFailure(
        'The render-layer node has no composition or video input.',
        'Connect a composition asset from the compose-layers node to the composition input, or a layer video asset to the video input, of the render-layer node.',
        { reason: 'missing-input', input: 'composition' },
      );
    },
  };
}

/**
 * The shared `render-layer` node kind, ready to register.
 */
export const renderLayerNode: NodeKind<RenderLayerParams, { video: 'video' }> =
  createRenderLayerNode();
