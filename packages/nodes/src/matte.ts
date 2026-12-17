import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { runBridgeNode } from '@cutwright/bridge';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

/**
 * The `matte` node kind (tasks P4.08 and P8.06): builds the person
 * alpha the grade, punch and composite chains read, for one planned
 * frame range of one source video.
 *
 * One execution mattes one range, never the whole file: the compiler
 * plans ranges with `planMatteRanges` (packages/core compile/ranges)
 * and emits one matte execution per range, so the graph cache key,
 * which hashes these params with the input, reuses every range that
 * already has an output when a new cue adds a range. The `mattehq`
 * bridge tool (BiRefNet) seeks with `startSeconds` and stops after
 * `durationSeconds`, so frames outside the range are never decoded.
 *
 * Before the tool runs, the node probes the source and refuses a rate
 * other than the params rate (the seconds conversion would seek the
 * wrong frames). After it returns, the preset erosion and feather are
 * applied to the raw alpha (P4.08), and the finished alpha is probed:
 * a frame count other than the planned range length is refused with
 * `CR-E3501`, so a drifted, mislabelled or truncated per-range asset is
 * never stamped as the range's matte.
 *
 * `enabled: false` is the preset switch: it produces an empty (black)
 * alpha of the range length at the params rate, and never starts the
 * bridge, so a preset that turns the matte off spends no GPU time. The
 * compiler already drops the matte entries for such a preset; the node
 * keeps the same promise for direct plans.
 */

/**
 * Memory cap for one matte range run, in megabytes. Mirrors the
 * compiler's planned `matte` entry in `packages/core/src/compile.ts`
 * (4096 MB, heavy) so a plan made before this kind registered budgets
 * the executor the same way; decoding one 4K stream (constitution C9,
 * held via `decoders4k: 1`) and matting it must fit inside it.
 */
export const MATTE_MEMORY_MB = 4096;

/**
 * Bridge timeout for one matte range, in milliseconds. A long range
 * on the CPU takes minutes per the tool's own estimate (2.5 s per
 * frame); ninety minutes bounds a hang without timing out a healthy
 * feature-length range.
 */
const MATTE_TIMEOUT_MS = 90 * 60_000;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 * Version 3 joins the P8.06 per-range matte with the P4.08 erosion
 * and feather finish, so no alpha cached by either earlier kind is
 * reused.
 */
const MATTE_NODE_VERSION = '3' as const;

/**
 * The only engine this kind implements: the `mattehq` bridge tool, the
 * one `matte` engine in the engine registry (`packages/core` engines).
 */
const MATTE_ENGINE = 'mattehq';

/**
 * One whole frame count at the params boundary: at or after 0.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * Params of the `matte` node kind, validated at the boundary. The
 * compiler fills the preset fields from the preset `matte` block
 * (`enabled`, `engine`, `device`, `erode_px`, `feather_px`) and the
 * range fields from its range plan. The range fields are frames
 * (constitution C3); the node converts them to the bridge tool's
 * seconds at its rational `rate` exactly once, in
 * {@link matteBridgeParams}. `device` and `allowCpuFallback` are the
 * mattehq tool's own params, spelled the same as its request model so
 * the bridge contract holds. A fractional preset erosion is rounded to
 * whole pixels because the ffmpeg erosion filter steps by one pixel at
 * a time.
 */
export const MatteParamsSchema = z
  .strictObject({
    enabled: z
      .boolean()
      .default(true)
      .describe('Build the matte; false writes an empty alpha and never starts the bridge.'),
    engine: z
      .string()
      .trim()
      .min(1)
      .default(MATTE_ENGINE)
      .describe('Matte engine name from the preset; only mattehq is implemented.'),
    device: z
      .enum(['auto', 'cuda', 'cpu'])
      .default('auto')
      .describe('Compute device for the matte engine: auto, cuda or cpu.'),
    allowCpuFallback: z
      .boolean()
      .default(true)
      .describe('Run on the CPU when cuda was requested but no GPU is available.'),
    // The preset accepts any nonnegative pixel width, including a
    // fractional one; ffmpeg erosion works in whole pixels, so round here
    // once instead of rejecting a valid preset or passing 1.5 to a filter
    // that expects a count.
    erodePx: z
      .number()
      .nonnegative()
      .transform((value) => Math.round(value))
      .default(0)
      .describe('Erosion of the person mask edge in whole pixels.'),
    featherPx: z
      .number()
      .nonnegative()
      .default(0)
      .describe('Feather soft-edge width of the mask in pixels.'),
    rate: z
      .strictObject({
        num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
        den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
      })
      .describe('Rational source rate the range frames were planned at.'),
    sourceId: z.string().trim().min(1).describe('Source id the range plays from, such as take-a.'),
    startFrame: FrameCountSchema.describe('First frame to matte, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the range, exclusive.'),
  })
  .refine((params) => params.endFrame > params.startFrame, {
    error: 'endFrame must be after startFrame: a matte range covers at least one frame.',
  });

/**
 * Parsed params of the `matte` node kind.
 */
export type MatteParams = z.infer<typeof MatteParamsSchema>;

/**
 * The bridge runner matte operations call: the real runner by
 * default, or a fake in tests so the node's mapping can be exercised
 * without spawning Python or loading the ML stack.
 */
export type MatteBridgeRunner = BridgeRunner;

/**
 * Builds the bridge params for one matte execution from the node
 * params: the tool takes seconds, so the planned frame range
 * converts at the params rate, frame-exact through
 * {@link frameToSeconds} (NTSC rates stay exact fractions of a
 * second instead of a rounded fps).
 *
 * @param params - Validated matte node params.
 * @returns Plain bridge params for the `mattehq` `matte` operation.
 */
export function matteBridgeParams(params: MatteParams): Record<string, unknown> {
  return {
    device: params.device,
    allowCpuFallback: params.allowCpuFallback,
    startSeconds: frameToSeconds(toFrame(params.startFrame), params.rate),
    durationSeconds: frameToSeconds(toFrame(params.endFrame - params.startFrame), params.rate),
  };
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
 * the gray plane, so the output stays a single alpha video with the
 * same frame count.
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
  /** First planned frame of the range, inclusive. */
  startFrame: number;
  /** First frame after the planned range, exclusive. */
  endFrame: number;
  /** Probed finished alpha. */
  alphaProbe: MediaProbe;
}

/**
 * Asserts the finished alpha holds exactly the planned range length,
 * throwing CR-E3501 on a mismatch: the compositing stitch reads the
 * range from the params, not from the clip, so a short or long alpha
 * would matte the wrong frames and still pass as this range's matte.
 *
 * @param options - Paths, planned range and the probed alpha.
 * @throws {CutwrightError} CR-E3501 when the alpha frame count is not the range length.
 */
export function assertMatteFrameCount(options: AssertMatteFrameCountOptions): void {
  const expectedFrames = options.endFrame - options.startFrame;
  const actualFrames = Number(options.alphaProbe.durationFrames);
  if (actualFrames !== expectedFrames) {
    throw new CutwrightError(
      finding('CR-E3501', {
        message: `Matte frame count mismatch: the planned range ${String(options.startFrame)}-${String(options.endFrame)} of ${options.sourcePath} needs ${String(expectedFrames)} frames, the alpha has ${String(actualFrames)}.`,
        data: {
          sourcePath: options.sourcePath,
          alphaPath: options.alphaPath,
          startFrame: options.startFrame,
          endFrame: options.endFrame,
          expectedFrames,
          actualFrames,
        },
      }),
    );
  }
}

/**
 * Tells whether two rational rates name the same speed.
 *
 * @param first - First rate.
 * @param second - Second rate.
 * @returns True when the rates are equal as speeds.
 */
function ratesMatch(first: Rate, second: Rate): boolean {
  // Cross-multiplication compares speeds without reducing either
  // spelling, so 30000/1001 and 60000/2002 match (the composite
  // node's rate check does the same).
  return first.num * second.den === second.num * first.den;
}

/**
 * Creates the `matte` node kind around one bridge runner.
 *
 * Execution probes the `video` input, refuses an engine other than
 * mattehq, a file without a video stream, and a source rate other than
 * the params rate. It then runs the `mattehq` tool over the input
 * restricted to the param range (or writes a black alpha of the range
 * length when the matte is disabled), applies the preset erosion and
 * feather, probes the finished alpha and refuses a frame count other
 * than the planned range length, and stamps it as the `matte` asset.
 * The alpha clip starts at `startFrame`: consumers read frame `f` of
 * the source as frame `f - startFrame` of the clip, and the compositor
 * only reads it for frames inside the range.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @param mediaRun - Process runner for ffmpeg; defaults to the real one.
 * @returns The `matte` node kind.
 * @throws {CutwrightError} `CR-E2001` when the engine, the source stream
 *   or its rate cannot be matted, and `CR-E3501` when the finished
 *   alpha frame count does not match the planned range.
 */
export function createMatteNode(
  runner: MatteBridgeRunner = runBridgeNode,
  mediaRun: typeof run = run,
): NodeKind<MatteParams, { matte: 'matte' }> {
  return {
    kind: 'matte',
    version: MATTE_NODE_VERSION,
    params: MatteParamsSchema,
    inputs: { video: 'video' },
    outputs: { matte: 'matte' },
    // Heavy (one ML decode at a time on the shared machine, constitution
    // C9) with the one 4K decoder slot, because the tool decodes the
    // source itself. No executor GPU lock: the mattehq tool takes the
    // shared GPU flock itself on cuda runs, and the executor lock is the
    // same non-reentrant flock, so holding both would deadlock (P4.08).
    resources: { heavy: true, memoryMb: MATTE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<MatteParams>): Promise<{ matte: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The matte node has no video input.',
          'Connect a video asset to the video input of the matte node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const sourceProbe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of sourceProbe.findings) {
        ctx.findings.add(item);
      }
      // The bridge tool this kind calls is mattehq; another preset
      // engine would otherwise be silently measured by the wrong tool.
      if (ctx.params.enabled && ctx.params.engine !== MATTE_ENGINE) {
        throw processFailure(
          `The matte node has no implementation for engine "${ctx.params.engine}".`,
          `Set matte.engine to ${MATTE_ENGINE} in the preset.`,
          { reason: 'unsupported-engine', engine: ctx.params.engine },
        );
      }
      if (sourceProbe.video === null || sourceProbe.width === null || sourceProbe.height === null) {
        throw processFailure(
          `Media file has no usable video stream to matte: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-video-stream' },
        );
      }
      // The tool seeks in seconds converted at the params rate, so a
      // source at another rate would matte the wrong frames and still
      // stamp an alpha clip that looks like this range's matte.
      if (sourceProbe.frameRate === null || !ratesMatch(sourceProbe.frameRate, ctx.params.rate)) {
        throw processFailure(
          `The source video frame rate does not match the planned matte range rate of ${String(ctx.params.rate.num)}/${String(ctx.params.rate.den)}.`,
          'Render the source video at the timeline rate the matte ranges were planned at.',
          { reason: 'source-rate-mismatch', path: video.path },
        );
      }
      const rangeFrames = ctx.params.endFrame - ctx.params.startFrame;
      await mkdir(ctx.tmpDir, { recursive: true });
      // The finished alpha lives in tmpDir: the executor publishes only
      // files returned from inside tmpDir (the same reason grade stages
      // its output). The tool writes its own temp file as tmpDir/alpha.mp4
      // before moving it out, so the finished file takes another name.
      let alphaPath = join(ctx.tmpDir, 'matte.mp4');
      if (!ctx.params.enabled) {
        // Empty matte: a black clip of the source size and the range
        // length, made by ffmpeg alone so the preset switch skips all
        // GPU work.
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
            `color=black:s=${String(sourceProbe.width)}x${String(sourceProbe.height)}:r=${String(ctx.params.rate.num)}/${String(ctx.params.rate.den)}`,
            '-frames:v',
            String(rangeFrames),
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
        // The bridge output folder is a staging folder inside tmpDir,
        // never ctx.outDir.
        const stagingOutDir = join(ctx.tmpDir, 'out');
        await mkdir(stagingOutDir, { recursive: true });
        const rawAlpha = await runSingleOutputBridgeOperation({
          tool: MATTE_ENGINE,
          operation: 'matte',
          outputName: 'alpha',
          inputName: 'video',
          outputType: 'matte',
          params: matteBridgeParams(ctx.params),
          input: video,
          outDir: stagingOutDir,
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
      // Probe the finished alpha before stamping it: a short or
      // mislabelled per-range clip would matte only part of the
      // planned range and pass as this range's matte, because the
      // compositing stitch reads the range from these params, not
      // from the clip itself.
      const alphaProbe = await probeMedia(alphaPath, { signal: ctx.signal });
      for (const item of alphaProbe.findings) {
        ctx.findings.add(item);
      }
      assertMatteFrameCount({
        sourcePath: video.path,
        alphaPath,
        startFrame: ctx.params.startFrame,
        endFrame: ctx.params.endFrame,
        alphaProbe,
      });
      const { sha256, bytes } = await hashFileSha256(alphaPath);
      ctx.log.info(
        `Matted ${ctx.params.sourceId} frames ${String(ctx.params.startFrame)}-${String(ctx.params.endFrame)}: ${String(rangeFrames)} frames.`,
      );
      return {
        matte: {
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
 * The `matte` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const matteNode: NodeKind<MatteParams, { matte: 'matte' }> = createMatteNode();
