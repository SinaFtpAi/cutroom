import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { materializeLayerProject } from '@cutroom/graphics';
import { createSystemHyperframesRunner, planFrontKeyframes, renderLayer } from '@cutroom/render';
import type { HyperframesRunner, LayerRenderResult } from '@cutroom/render';
import { LayerSchema } from '@cutroom/schema';
import { z } from 'zod';

import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `render-layer` node kind (task P5.09, architecture section
 * 5): a pure TypeScript node, no bridge process, that consumes
 * one bundled layer composition from `compose-layers`,
 * materialises its HyperFrames project, checks and renders the
 * layer through `@cutroom/render` (pinned HyperFrames, CPU,
 * `--strict`, telemetry off, worker count from
 * `hyperframes/api`), and stamps the transparent movie as a
 * `video` asset. The front layer renders only its unique
 * caption keyframes by default (words and cue edges from the
 * generated `data.js`); every layer's HyperFrames caches are
 * cleaned by the render package after the layer.
 *
 * Wiring note: the compiler's provisional ports and params for
 * this kind (video pass-through, `{rate}`) predate this
 * implementation, exactly as the `compose-layers` kind's did;
 * the params schema accepts the compiled `{rate}` shape so the
 * later runner wiring only adds the `layer` field and the
 * composition input. One execution renders one named layer.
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
 * provenance. Renders are not byte-deterministic (the pinned
 * encoder varies run to run, P5.00 measurements), so the kind
 * declares itself non-deterministic below.
 */
const RENDER_LAYER_NODE_VERSION = '1' as const;

/** One exact frame count at the params boundary. */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * Params of the `render-layer` node kind. `layer` names the one
 * layer this execution renders; `format` picks the transparent
 * movie kind (ProRes 4444 MOV by default, WebM alpha on
 * request); `workers` overrides the `hyperframes/api` sizing;
 * `frameRange` restricts the render to an exact frame span;
 * `hdr` forces HDR passthrough; `motionBlur: 'off'` disables
 * authored page motion blur; `totalFrames` overrides the count
 * in the generated data file; `spoolMaxBytes` bounds the frame
 * spool (default 2 GB in the render package); `useKeyframes`
 * turns the front-layer keyframe optimisation off;
 * `timeoutMs` bounds each HyperFrames invocation. The compiler
 * today emits only `{rate}`, which the schema accepts; rate
 * comes from the run context.
 */
export const RenderLayerParamsSchema = z.strictObject({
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
});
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
 * Creates the `render-layer` node kind.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind
 * interface is this one method, which must materialise the
 * composition input, read its timeline data, plan front
 * keyframes, render through the package, surface cleanup
 * warnings, and stamp the asset in one dispatch (the same shape
 * as the compose-layers node).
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
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: RENDER_LAYER_MEMORY_MB },
    deterministic: false,
    /**
     * Runs past 50 lines on purpose: see the factory docstring.
     */
    async execute(ctx: NodeContext<RenderLayerParams>): Promise<Record<'video', Asset>> {
      const composition = ctx.inputs.composition;
      if (composition === undefined) {
        throw processFailure(
          'The render-layer node has no composition input.',
          'Connect a composition asset from the compose-layers node to the composition input of the render-layer node.',
          { reason: 'missing-input', input: 'composition' },
        );
      }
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
        if (error instanceof CutroomError) {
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
          if (error instanceof CutroomError) {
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
        if (error instanceof CutroomError) {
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
    },
  };
}

/**
 * The shared `render-layer` node kind, ready to register.
 */
export const renderLayerNode: NodeKind<RenderLayerParams, { video: 'video' }> =
  createRenderLayerNode();

/**
 * Parses the generated `data.js` document body into JSON data:
 * the generator writes one `window.CUTROOM_LAYER_DATA = {...};`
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
