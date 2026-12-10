import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

import { forwardBridgeLog, processFailure, throwToolFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `grade` node kind (task P4.05): a thin bridge caller that runs
 * the Python `grade` tool's `grade` operation over one video asset.
 *
 * The tool detects the input colour space (`auto` reads Rec.709,
 * HLG and Apple Log from the file tags; a bare S-Log or V-Log hint
 * stays undetectable and errors instead of guessing), bakes the
 * technical base plus preset look into one LUT (AgX for Apple Log, an
 * HLG technical conversion, or the look alone for Rec.709), encodes the graded
 * picture, and measures skin luma on the graded output, flagging
 * out-of-range samples as warnings the context sink receives here
 * (the code itself is registered by root at the phase gate, like
 * the P3 caption codes before it). Grading is a pure point operation
 * plus one encode, so the kind promises byte-identical outputs
 * across runs.
 */

/**
 * Memory cap for one grade run, in megabytes. The tool decodes one
 * stream (constitution C9, held via `decoders4k: 1`), bakes a 65^3
 * LUT (a few hundred MB of float64 grid at most) and encodes with
 * `lut3d` in 16-bit RGB; the cap matches the compiler's planned
 * grade resources with headroom for the bake.
 */
export const GRADE_MEMORY_MB = 2048;

/**
 * Bridge timeout for one grade, in milliseconds. A feature-length
 * 4K grade at medium preset takes minutes; thirty minutes keeps a
 * healthy long file from timing out while still bounding a hang.
 */
const GRADE_TIMEOUT_MS = 30 * 60_000;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const GRADE_NODE_VERSION = '1' as const;

/**
 * Normalized skin rectangle inside the frame, as frame fractions.
 * The corners must stay inside the frame; the tool measures skin
 * luma there instead of its centre-box fallback.
 */
export const SkinRegionSchema = z
  .strictObject({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    error: 'skinRegion must lie within the frame',
  });

/**
 * Parsed normalized skin rectangle.
 */
export type SkinRegion = z.infer<typeof SkinRegionSchema>;

/**
 * Params of the `grade` node kind, validated at the boundary and
 * mirrored by the grade tool's pydantic request model (the bridge
 * contract test compares the two JSON Schemas). The surface starts
 * from the compiler's grade params (`input`, `lut`, `look`,
 * `skinCheck`) and adds the numeric look and skin range the preset
 * grade block has no keys for yet. `exposureStops` applies only to
 * the HLG and Apple Log technical bases (linear-light exposure
 * before the tone map); Rec.709 input is already display-referred,
 * so a non-zero exposure there is ignored by design.
 */
export const GradeParamsSchema = z
  .strictObject({
    input: z.enum(['auto', 'rec709', 'hlg', 'apple-log']).default('auto'),
    lut: z.string().min(1).nullable().default(null),
    look: z.string().min(1).nullable().default(null),
    skinCheck: z.boolean().default(true),
    saturation: z.number().min(0).max(3).default(1),
    sCurveGain: z.number().min(0).max(3).default(1),
    warmSkin: z.number().min(0).max(1).default(0),
    exposureStops: z
      .number()
      .min(-6)
      .max(6)
      .default(0)
      .describe(
        'Linear-light exposure before the tone map; applies to HLG and Apple Log only, ignored for Rec.709 input.',
      ),
    // An enum, not a nullable boolean: zod renders a bare boolean
    // union with null as a type array while pydantic renders anyOf,
    // and the bridge contract test compares the two JSON Schemas.
    denoise: z.enum(['auto', 'on', 'off']).default('auto'),
    skinLumaMin: z.number().min(0).max(1).default(0.35),
    skinLumaMax: z.number().min(0).max(1).default(0.75),
    skinRegion: SkinRegionSchema.nullable().default(null),
  })
  .refine((params) => params.skinLumaMin <= params.skinLumaMax, {
    error: 'skinLumaMin must not be above skinLumaMax',
  });

/**
 * Parsed params of the `grade` node kind.
 */
export type GradeParams = z.infer<typeof GradeParamsSchema>;

/**
 * The bridge runner grade operations call: the real runner by
 * default, or a fake in tests so the node's mapping can be exercised
 * without spawning Python.
 */
export type GradeBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Creates the `grade` node kind around one bridge runner.
 *
 * Execution runs the Python `grade` operation over the `video`
 * input, forwards its log lines and findings (including the skin
 * luma warnings) to the context sinks, throws its first error
 * finding on failure, and stamps the finished graded file (hash,
 * size and provenance) as the `graded` video asset.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `grade` node kind.
 */
export function createGradeNode(
  runner: GradeBridgeRunner = runBridgeNode,
): NodeKind<GradeParams, { graded: 'video' }> {
  return {
    kind: 'grade',
    version: GRADE_NODE_VERSION,
    params: GradeParamsSchema,
    inputs: { video: 'video' },
    outputs: { graded: 'video' },
    // No gpu declaration: the tool is CPU-only ffmpeg plus numpy, so
    // taking the machine GPU lock would block real GPU work for the
    // whole grade (constitution C9).
    resources: { heavy: true, memoryMb: GRADE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<GradeParams>): Promise<{ graded: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The grade node has no video input.',
          'Connect a video asset to the video input of the grade node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const response = await runner({
        tool: 'grade',
        operation: 'grade',
        params: { ...ctx.params },
        inputs: { video: video.path },
        outDir: ctx.outDir,
        tmpDir: ctx.tmpDir,
        memoryMb: GRADE_MEMORY_MB,
        timeoutMs: GRADE_TIMEOUT_MS,
        signal: ctx.signal,
        onLog: (line) => {
          forwardBridgeLog(line, ctx.log);
        },
      });
      for (const item of response.findings) {
        ctx.findings.add(item);
      }
      if (!response.ok) {
        throwToolFailure(response.findings, 'grade', response.stderrTail);
      }
      const gradedPath = response.outputs.graded;
      if (gradedPath === undefined) {
        throw processFailure(
          'The grade tool reported success without a "graded" output.',
          'Fix the grade tool so it returns its graded output, or check its log.',
          { reason: 'missing-output', output: 'graded' },
        );
      }
      // Stream the hash instead of reading the whole file: a graded
      // 4K asset can be gigabytes (constitution C9).
      const { sha256, bytes: byteCount } = await hashFileSha256(gradedPath);
      return {
        graded: {
          key: sha256,
          type: 'video',
          path: gradedPath,
          sha256,
          bytes: byteCount,
          producedBy: {
            node: 'grade',
            kind: 'grade',
            kindVersion: GRADE_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `grade` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const gradeNode: NodeKind<GradeParams, { graded: 'video' }> = createGradeNode();
