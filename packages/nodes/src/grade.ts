import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { CutroomError, finding } from '@cutroom/core';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { processFailure } from './internal/bridge-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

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
 * (`CR-W3401`, registered in the core findings registry). Grading
 * is a pure point operation plus one encode, so the kind promises
 * byte-identical outputs across runs.
 *
 * Skin-region precedence is the same in this node and the Python
 * tool: an explicit `skinRegion` param wins when set; otherwise a
 * wired matte asset supplies its head box (re-derived per sampled
 * timestamp, stamped as `regionSource` in each `CR-W3401`
 * finding); otherwise the centre box. The explicit param wins
 * because it is the caller's direct instruction for this grade,
 * while a matte is an inferred region. The compiler's declared
 * graph still runs matte after grade,
 * so no compiled plan wires the port yet; wiring it into the
 * pipeline order is P4.07/P4.08 work, not a node change.
 *
 * One node execution grades one file (one shot): `exposureStops`
 * is a whole-file scalar, so shots needing different exposures are
 * separate grade executions, never one blended value.
 *
 * A relative `lut` path resolves in the compiler against the edit
 * folder (like sources and choices); the node and the bridge read
 * the path they are given, never their own working directory.
 */

/**
 * Memory cap for one grade run, in megabytes. The tool decodes one
 * stream (constitution C9, held via `decoders4k: 1`), bakes a 65^3
 * LUT (a few hundred MB of float64 grid at most) and encodes with
 * `lut3d` in 16-bit RGB. The compiler's planned `grade` entry in
 * `packages/core/src/compile.ts` mirrors this declaration (2048 MB,
 * heavy, one 4K decoder, no GPU) so a plan made before this kind
 * registered budgets the executor the same way; this constant is
 * the measured value and wins once the kind is registered.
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
 *
 * Keep in step with `GradeSkinRegionPresetSchema` in
 * `packages/schema/src/preset.ts`, which spells the same geometry,
 * bounds and inside-frame refine for the preset `grade.skin_region`
 * key. The two copies stay separate because `@cutroom/nodes` does
 * not depend on `@cutroom/schema` (review P4.05 finding 8); change
 * the bounds or the refine in both places or neither.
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
 * `skinCheck`) and adds the numeric look and skin range; the preset
 * grade block now carries the same values as optional snake_case
 * keys (`saturation`, `s_curve_gain`, `warm_skin`, `exposure_stops`,
 * `denoise`, `skin_luma_min`, `skin_luma_max`, `skin_region`) and
 * the compiler passes through whichever of them a preset sets, so
 * the look is reachable per preset in the integrated pipeline.
 * `exposureStops` applies only to
 * the HLG and Apple Log technical bases (linear-light exposure
 * before the tone map); Rec.709 input is already display-referred,
 * so a non-zero exposure there is ignored by design. It is one
 * whole-file value for this one execution (one shot per grade);
 * per-shot exposure on a multi-shot reel means one grade execution
 * per shot, because neither the preset, the compiler nor this node
 * carries a per-segment exposure list.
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
    // Default skin range floor 0.15: the 0.35 this replaced was set
    // before any real footage was measured, and reel 11's shipped
    // shaded-terrace face grades to 0.21 to 0.27 luma, so the old
    // floor flagged every key frame of a finished reel (pending
    // proposal R-13 in plan/decisions.md, awaiting root confirmation).
    // 0.15 leaves headroom under that measured face while still
    // flagging near-black skin; presets may tighten
    // it per creator. The compiler mirrors this default for its
    // lone-bound check (packages/core/src/compile.ts).
    skinLumaMin: z.number().min(0).max(1).default(0.15),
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
export type GradeBridgeRunner = BridgeRunner;

/**
 * File name of the preset LUT snapshot inside the node tmpDir: the
 * bridge grades from these copied bytes, never from the preset path
 * itself, so a LUT replaced mid-run cannot change a grade whose
 * cache key already hashed the earlier bytes.
 */
const LUT_SNAPSHOT_NAME = 'preset-lut.cube';

/**
 * Copies the preset LUT into the node tmpDir and returns the copy.
 *
 * @param sourcePath - Preset LUT path from the grade params.
 * @param tmpDir - Node temporary folder holding the snapshot.
 * @returns The snapshot path handed to the bridge as its `lut` param.
 * @throws {CutroomError} `CR-E3402` when the preset LUT does not exist
 *   or cannot be read, before the bridge is ever called.
 */
async function snapshotLutFile(sourcePath: string, tmpDir: string): Promise<string> {
  const missingLut = (): CutroomError =>
    new CutroomError(
      finding('CR-E3402', {
        message: `Preset LUT file does not exist: ${sourcePath}.`,
        hint: 'Point the grade lut param at an existing .cube file, or set it to null.',
        data: { lut: sourcePath },
      }),
    );
  let sourceStat;
  try {
    sourceStat = await stat(sourcePath);
  } catch {
    throw missingLut();
  }
  if (!sourceStat.isFile()) {
    throw missingLut();
  }
  const snapshotPath = join(tmpDir, LUT_SNAPSHOT_NAME);
  try {
    await mkdir(dirname(snapshotPath), { recursive: true });
    await pipeline(createReadStream(sourcePath), createWriteStream(snapshotPath));
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3402', {
        message: `Preset LUT file could not be read: ${sourcePath}.`,
        hint: 'Point the grade lut param at a readable .cube file, or set it to null.',
        data: { lut: sourcePath },
      }),
      { cause: error },
    );
  }
  return snapshotPath;
}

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
    // Optional matte: the skin check reads its head box only when
    // no explicit skinRegion param is set (param first, then
    // matte, then centre box, matching the Python tool); when the
    // plan omits one, the param or the centre box applies.
    // Declaring it optional (not required) keeps every existing
    // plan valid.
    optionalInputs: { matte: 'matte' },
    outputs: { graded: 'video' },
    // No gpu declaration: the tool is CPU-only ffmpeg plus numpy, so
    // taking the machine GPU lock would block real GPU work for the
    // whole grade (constitution C9).
    resources: { heavy: true, memoryMb: GRADE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    // The preset LUT is named only by the `lut` param path, so its
    // content hash joins the cache key through this declaration:
    // replacing the file at the same path must miss the cache.
    paramFilePaths: (params: unknown): string[] => {
      if (typeof params !== 'object' || params === null) {
        return [];
      }
      const lut: unknown = (params as { lut?: unknown }).lut;
      return typeof lut === 'string' && lut !== '' ? [lut] : [];
    },
    async execute(ctx: NodeContext<GradeParams>): Promise<{ graded: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The grade node has no video input.',
          'Connect a video asset to the video input of the grade node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const matte: Asset | undefined = ctx.inputs.matte;
      // The bridge output folder is a staging folder inside tmpDir,
      // never ctx.outDir: the executor hands nodes the work folder
      // as outDir but only publishes files returned from inside
      // tmpDir, so grading straight into ctx.outDir failed every
      // executor run as an output outside the temporary directory.
      const stagingOutDir = join(ctx.tmpDir, 'out');
      await mkdir(stagingOutDir, { recursive: true });
      // Grade from the snapshot bytes copied here, so the LUT the
      // tool reads is the file this execution hashed for its cache
      // key, not whatever the preset path holds when Python opens it.
      const bridgeParams: Record<string, unknown> =
        ctx.params.lut === null
          ? { ...ctx.params }
          : { ...ctx.params, lut: await snapshotLutFile(ctx.params.lut, ctx.tmpDir) };
      // The shared single-output helper forwards findings and log
      // lines, throws the tool's first error on failure, and hashes
      // and stamps the graded file here (streamed, constitution C9).
      // A wired matte travels as the bridge's optional `matte`
      // input and joins the stamped provenance inputs, so runs
      // with and without one never share a cache identity.
      const graded = await runSingleOutputBridgeOperation({
        tool: 'grade',
        operation: 'grade',
        outputName: 'graded',
        inputName: 'video',
        outputType: 'video',
        params: bridgeParams,
        input: video,
        ...(matte === undefined ? {} : { additionalInputs: { matte } }),
        outDir: stagingOutDir,
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        log: ctx.log,
        findings: ctx.findings,
        runner,
        memoryMb: GRADE_MEMORY_MB,
        timeoutMs: GRADE_TIMEOUT_MS,
        kind: 'grade',
        kindVersion: GRADE_NODE_VERSION,
      });
      return { graded };
    },
  };
}

/**
 * The `grade` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const gradeNode: NodeKind<GradeParams, { graded: 'video' }> = createGradeNode();
