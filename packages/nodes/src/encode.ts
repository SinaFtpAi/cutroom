import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type {
  Asset,
  FindingSink,
  Frame,
  Logger,
  NodeContext,
  NodeKind,
  Rate,
} from '@cutwright/core';
import { isFourKInput, probeMedia, run, scale } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';
import { ExportParamsSchema, exportNode } from './export.js';

/**
 * The `encode` node kind and the shared profile encode (task P8.08):
 * one frame-exact H.264 encode that renders a picture at its draft
 * or final profile size. The `encode`, `base` and `render-layer`
 * kinds all encode through {@link executeProfileEncode} so the
 * profile rules live in one place: draft pictures scale down to the
 * 720 px proxy height (never up), final pictures keep the explicit
 * preset size (or the input size when none is given), every encode
 * carries the exact input frame count, and a mismatch refuses with
 * CR-E6602 instead of stamping a wrong picture as a success.
 *
 * The profile size and preset rules mirror
 * `packages/render/src/profile.ts` (`resolveRenderProfile`): this
 * package does not depend on `@cutwright/render`, so the saved copy of
 * the draft height and x264 preset list here is kept in step with it
 * (and with `X264PresetNameSchema` in `@cutwright/schema`) by the
 * comments on each constant. The compiler resolves the preset
 * `render` section into these plain params when it wires the kind.
 */

/**
 * Memory cap for one profile encode, in megabytes: one 4K decode
 * (constitution C9, held via `decoders4k: 1`) plus the encode must
 * fit inside it. Mirrors the compiler's planned `encode` entry.
 */
export const ENCODE_MEMORY_MB = 2048;

/**
 * Draft height in pixels when the preset sets none. Keep in step
 * with `DRAFT_DEFAULT_HEIGHT_PX` in `packages/render/src/profile.ts`.
 */
export const PROFILE_DRAFT_HEIGHT_PX = 720;

/**
 * x264 encode preset names, fastest first. Keep in step with
 * `X264_PRESET_NAMES` in `packages/render/src/profile.ts` and
 * `X264PresetNameSchema` in `packages/schema/src/preset.ts`.
 */
export const X264_PRESET_NAMES = [
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
] as const;

/**
 * One x264 encode preset name.
 */
export type X264PresetName = (typeof X264_PRESET_NAMES)[number];

/**
 * Render profile names (task P8.08): `draft` renders at proxy scale
 * with a fast encode, `final` at the full preset size.
 */
export type RenderProfileName = 'draft' | 'final';

/**
 * Version of the `encode` node kind; bumped when its output can
 * change, and part of every cache key and produced asset provenance.
 */
const ENCODE_NODE_VERSION = '1' as const;

/**
 * x264 CRF of a draft encode: review-legible at proxy scale without
 * spending delivery bitrate on a stand-in picture (the proxy node's
 * CRF, `packages/nodes/src/proxy.ts`).
 */
const PROFILE_DRAFT_CRF = 23;

/**
 * x264 CRF of a final encode: the media delivery preset's quality
 * (`packages/media/src/encode.ts`), kept here because this encode
 * takes its x264 preset from the render profile, which the media
 * presets do not carry.
 */
const PROFILE_FINAL_CRF = 18;

/**
 * Builds a registered error for one profile encode failure.
 *
 * @param code - Registered finding code, such as `CR-E6601`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function profileFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Params of the `encode` node kind: the render profile, the target
 * size as an explicit pair (the preset size for `final`; for
 * `draft` an explicit pair wins over the derived proxy size), and
 * the x264 encode preset. Every field is optional beyond the
 * profile because the compiler fills only what the preset sets:
 * unset sizes derive from the input picture and unset presets from
 * the profile defaults (draft `veryfast`, final `slow`). The size
 * pair is refused half-given at parse time, since one side alone
 * would silently stretch the picture.
 */
export const EncodeParamsSchema = z
  .strictObject({
    profile: z
      .enum(['draft', 'final'])
      .default('final')
      .describe('Render profile: draft at proxy scale, or final at the preset size.'),
    width: z.number().int().positive().optional().describe('Target width in pixels.'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    encodePreset: z
      .enum(X264_PRESET_NAMES)
      .optional()
      .describe('x264 encode preset overriding the profile default.'),
    format: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Primary export name from the preset format for final delivery publishing.'),
    exports: z
      .array(z.string().trim().min(1).describe('One requested export name.'))
      .optional()
      .describe('Export names the edit requests; triggers final export presets and publishing.'),
    slug: z
      .string()
      .trim()
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        'Export slug must be lowercase words joined by single dashes.',
      )
      .optional()
      .describe('Slug prefix of each published final file name.'),
    rendersDir: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Folder the finished <slug>-<export>.mp4 files are copied into.'),
    presetsFile: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Exports presets YAML file; defaults to presets/base/exports.yaml.'),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error: 'Profile target size needs both width and height, or neither; pass both or omit both.',
    path: ['width'],
  });

/**
 * Parsed params of the `encode` node kind.
 */
export type EncodeParams = z.infer<typeof EncodeParamsSchema>;

/**
 * Options for {@link resolveProfileTargetSize}: the probed input
 * size plus the profile's explicit size pair, when the compiler
 * resolved one from the preset.
 */
export interface ResolveProfileTargetSizeOptions {
  /** Coded input width in pixels (displayed size, rotation applied). */
  inputWidth: number;
  /** Coded input height in pixels (displayed size, rotation applied). */
  inputHeight: number;
  /** Render profile being resolved. */
  profile: RenderProfileName;
  /** Explicit target width in pixels; needs `height` with it. */
  width?: number | undefined;
  /** Explicit target height in pixels; needs `width` with it. */
  height?: number | undefined;
  /** Draft height in pixels; defaults to {@link PROFILE_DRAFT_HEIGHT_PX}. */
  draftHeightPx?: number | undefined;
}

/**
 * Rounds a pixel count to the nearest even number, at least 2:
 * yuv420p pictures need even sides. Mirrors the same rounding in
 * `packages/render/src/profile.ts`; keep in step with it.
 *
 * @param pixels - Pixel count to round.
 * @returns The nearest even pixel count.
 */
function roundToEvenPixels(pixels: number): number {
  return Math.max(2, Math.round(pixels / 2) * 2);
}

/**
 * Resolves the target picture size of one profile encode: an
 * explicit width and height pair wins in both profiles; without
 * one, `draft` scales the input down to the draft height
 * (preserving aspect within even rounding, never upscaling past
 * the input) and `final` keeps the input size. Pure.
 *
 * @param options - Input size, profile and explicit pair.
 * @returns Target width and height in pixels.
 * @throws {CutwrightError} CR-E6601 for a lone width or height, or a
 *   non-positive or non-whole size.
 */
export function resolveProfileTargetSize(options: ResolveProfileTargetSizeOptions): {
  width: number;
  height: number;
} {
  const { inputWidth, inputHeight, profile, width, height } = options;
  if ((width === undefined) !== (height === undefined)) {
    throw profileFailure(
      'CR-E6601',
      'Profile target size needs both width and height, or neither.',
      'Pass the target width and height together, or omit both and let the profile derive the size.',
      { width: width ?? null, height: height ?? null, profile },
    );
  }
  const sizes = [inputWidth, inputHeight, width, height];
  if (sizes.some((size) => size !== undefined && (!Number.isInteger(size) || size < 1))) {
    throw profileFailure(
      'CR-E6601',
      'Profile sizes must be positive whole numbers of pixels.',
      'Pass positive whole pixel sizes from the preset format, or omit the pair.',
      { width: width ?? null, height: height ?? null, profile },
    );
  }
  if (width !== undefined && height !== undefined) {
    return { width, height };
  }
  if (profile === 'final') {
    return { width: inputWidth, height: inputHeight };
  }
  const draftHeightPx = options.draftHeightPx ?? PROFILE_DRAFT_HEIGHT_PX;
  if (inputHeight <= draftHeightPx) {
    return { width: inputWidth, height: inputHeight };
  }
  const scaleFactor = draftHeightPx / inputHeight;
  return {
    width: roundToEvenPixels(inputWidth * scaleFactor),
    height: roundToEvenPixels(inputHeight * scaleFactor),
  };
}

/**
 * Options for {@link buildProfileEncodeArgs}.
 */
export interface BuildProfileEncodeArgsOptions {
  /** Source media file to encode (probed before spawning). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Exact target width in pixels. */
  width: number;
  /** Exact target height in pixels. */
  height: number;
  /** x264 encode preset, such as `veryfast` for draft. */
  encodePreset: X264PresetName;
  /** x264 constant rate factor, 0 to 51. */
  crf: number;
  /** Exact number of frames the output must contain. */
  frameCount: Frame;
  /** Timeline frame rate; sets the matching `-t` and output `-r`. */
  frameRate: Rate;
  /** True when the input carries an audio stream to keep as AAC. */
  hasAudio: boolean;
  /** Coded input width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded input height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
  /** True for dense keyframes (a GOP of one second, for scrubbing). */
  denseKeyframes?: boolean | undefined;
}

/**
 * Builds ffmpeg arguments for one profile encode, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The picture scales to the exact target size with
 * lanczos, encodes as libx264 at the profile preset and CRF, keeps
 * audio as AAC when present, strips all source metadata, and is
 * bounded by both `-frames:v N` and the matching `-t` plus an
 * output `-r`, so the frame count and timing cannot drift (the
 * frame-exact rules of `packages/media/src/encode.ts`). 4K inputs
 * run with `-threads 2` on decode and encode (constitution C9).
 *
 * @param options - Input, output, size, encode settings and streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E6601 for an invalid size or CRF, or a
 *   zero frame count; CR-E1001 for an invalid frame or rate (from
 *   the time conversion).
 */
export function buildProfileEncodeArgs(options: BuildProfileEncodeArgsOptions): string[] {
  if (
    !Number.isInteger(options.width) ||
    options.width < 1 ||
    !Number.isInteger(options.height) ||
    options.height < 1
  ) {
    throw profileFailure(
      'CR-E6601',
      `Profile target size must be positive whole pixels; got ${String(options.width)}x${String(options.height)}.`,
      'Pass positive whole target width and height values.',
      { width: options.width, height: options.height },
    );
  }
  if (!Number.isInteger(options.crf) || options.crf < 0 || options.crf > 51) {
    throw profileFailure(
      'CR-E6601',
      `Profile CRF must be a whole number from 0 to 51; got ${String(options.crf)}.`,
      'Pass an x264 CRF such as 23 for draft or 18 for final.',
      { crf: options.crf },
    );
  }
  if (options.frameCount < 1) {
    throw profileFailure(
      'CR-E6601',
      `Profile encode needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the encode frame count is the input frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-map', '0:v:0');
  if (options.hasAudio) {
    args.push('-map', '0:a:0');
  }
  args.push(
    '-vf',
    scale({ width: options.width, height: options.height, flags: 'lanczos' }),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(options.crf),
    '-preset',
    options.encodePreset,
  );
  if (options.denseKeyframes === true) {
    // A one-second GOP keeps intermediate pictures scrub-fast, like
    // the media master preset's dense keyframes.
    const gop = String(Math.max(1, Math.round(options.frameRate.num / options.frameRate.den)));
    args.push('-g', gop, '-keyint_min', gop);
  }
  if (options.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1');
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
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
 * Options for {@link assertProfileEncodeOutput}.
 */
export interface AssertProfileEncodeOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was encoded, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have. */
  expectedWidth: number;
  /** Exact displayed height the output must have. */
  expectedHeight: number;
  /** True when the input carried audio the encode must keep as AAC. */
  hasAudio: boolean;
  /** Probe result of the finished profile encode file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished profile encode holds the exact frame count at
 * the exact profile size as H.264 (and AAC audio when the input had
 * audio). This guard is what makes the draft QA profile checkable:
 * a draft output at the draft size with the final frame timing
 * passes, anything else refuses with CR-E6602 before the temp file
 * is renamed into place.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutwrightError} CR-E6602 when frames, codec, size or audio disagree.
 */
export function assertProfileEncodeOutput(options: AssertProfileEncodeOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw profileFailure(
      'CR-E6602',
      `Profile encode frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the encode so it is encoded again with the exact input frame count.',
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
  if (options.outputProbe.video?.codecName !== 'h264' || !pictureMatches) {
    throw profileFailure(
      'CR-E6602',
      `Profile encode size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the encode so it is encoded again at the profile target size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
  if (options.hasAudio && options.outputProbe.audio?.codecName !== 'aac') {
    throw profileFailure(
      'CR-E6602',
      `Profile encode audio mismatch for ${options.outputPath}: expected AAC audio, got ${String(options.outputProbe.audio?.codecName)}.`,
      'Re-run the encode so the audio is encoded as AAC again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: options.outputProbe.audio?.codecName ?? null,
      },
    );
  }
}

/**
 * One profile encode to run through {@link executeProfileEncode}:
 * the resolved encode settings plus the node context pieces the
 * shared runner needs. Each calling kind stamps its own kind name,
 * version and output name on the asset; everything else (probe,
 * target size, encode, verify, temp-then-rename) is shared.
 */
export interface ProfileEncodeRequest {
  /** Source video asset to encode. */
  source: Asset;
  /** Render profile being encoded. */
  profile: RenderProfileName;
  /** Explicit target width in pixels; needs `height` with it. */
  width?: number | undefined;
  /** Explicit target height in pixels; needs `width` with it. */
  height?: number | undefined;
  /** Draft height in pixels; defaults to {@link PROFILE_DRAFT_HEIGHT_PX}. */
  draftHeightPx?: number | undefined;
  /** x264 encode preset for this encode. */
  encodePreset: X264PresetName;
  /** x264 constant rate factor for this encode. */
  crf: number;
  /** True for dense (one-second GOP) keyframes in the output. */
  denseKeyframes: boolean;
  /** Memory cap in megabytes forwarded to the capped runner. */
  memoryMb: number;
  /** Node temporary folder the output is written under. */
  tmpDir: string;
  /** Cancellation signal forwarded to probe and ffmpeg. */
  signal: AbortSignal;
  /** Sink for probe findings. */
  findings: FindingSink;
  /** Node logger for the one completion line. */
  log: Logger;
  /** Node kind name stamped on the asset, such as `encode`. */
  kind: string;
  /** Node kind version stamped on the asset. */
  kindVersion: string;
  /** Output file name inside the node tmp folder, such as `encode.mp4`. */
  outputName: string;
}

/**
 * Runs one profile encode end to end: probe the source, resolve
 * the target size, encode to a temp sibling under the memory cap,
 * verify frames, size, codec and audio with
 * {@link assertProfileEncodeOutput}, rename into place and stamp
 * the asset. No half-written output survives a failure
 * (constitution C4): the temp file is removed on every error path.
 *
 * @param request - Source, resolved settings and context pieces.
 * @returns The stamped video asset for the finished encode.
 * @throws {CutwrightError} CR-E3002 when the source has no usable
 *   video; CR-E6601 for invalid target settings; CR-E6602 when the
 *   encoded output disagrees; CR-E4303 when the output cannot be
 *   written or read back.
 */
export async function executeProfileEncode(request: ProfileEncodeRequest): Promise<Asset> {
  const { source } = request;
  const probe = await probeMedia(source.path, { signal: request.signal });
  for (const item of probe.findings) {
    request.findings.add(item);
  }
  if (probe.video === null || probe.frameRate === null) {
    throw profileFailure(
      'CR-E3002',
      `Media file has no usable video stream to encode: ${source.path}.`,
      'Check that the file is a complete media file, or re-export it and try again.',
      {
        path: source.path,
        reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
      },
    );
  }
  if (probe.durationFrames < 1) {
    throw profileFailure(
      'CR-E3002',
      `Media file has no frames to encode: ${source.path}.`,
      'Check that the file is a complete media file, or re-export it and try again.',
      { path: source.path, reason: 'no-frames' },
    );
  }
  const displayed = displayedSize(probe.width, probe.height, probe.rotation);
  if (displayed === null) {
    throw profileFailure(
      'CR-E3002',
      `Media file reports no picture size to encode: ${source.path}.`,
      'Check that the file is a complete media file, or re-export it and try again.',
      { path: source.path, reason: 'no-picture-size' },
    );
  }
  const target = resolveProfileTargetSize({
    inputWidth: displayed.width,
    inputHeight: displayed.height,
    profile: request.profile,
    width: request.width,
    height: request.height,
    draftHeightPx: request.draftHeightPx,
  });

  const outputPath = join(request.tmpDir, request.outputName);
  const tempPath = tempSiblingPath(outputPath);
  try {
    await mkdir(request.tmpDir, { recursive: true });
    await run(
      'ffmpeg',
      buildProfileEncodeArgs({
        inputPath: source.path,
        outputPath: tempPath,
        width: target.width,
        height: target.height,
        encodePreset: request.encodePreset,
        crf: request.crf,
        frameCount: probe.durationFrames,
        frameRate: probe.frameRate,
        hasAudio: probe.audio !== null,
        inputWidth: probe.width,
        inputHeight: probe.height,
        denseKeyframes: request.denseKeyframes,
      }),
      { memoryMb: request.memoryMb, signal: request.signal },
    );
    const outputProbe = await probeMedia(tempPath, { signal: request.signal });
    assertProfileEncodeOutput({
      outputPath,
      sourcePath: source.path,
      expectedFrameCount: Number(probe.durationFrames),
      expectedWidth: target.width,
      expectedHeight: target.height,
      hasAudio: probe.audio !== null,
      outputProbe,
    });
    // No half-written output survives a failure (C4): the verified
    // temp file renames into place only after every check passes.
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    await rm(outputPath, { force: true }).catch(() => undefined);
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not write the profile encode output file: ${outputPath}.`,
        hint: 'Check that the output directory exists, is writable and has enough free space.',
        location: { file: outputPath },
        data: { outputPath, sourcePath: source.path },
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
        message: `Could not read the finished profile encode output: ${outputPath}.`,
        hint: 'Check that the output directory exists, is writable and has enough free space.',
        location: { file: outputPath },
        data: { outputPath },
      }),
      { cause: error },
    );
  }
  request.log.info(
    `Encoded ${source.path} as ${request.kind} (${request.profile}) at ${String(target.width)}x${String(target.height)}, ${String(Number(probe.durationFrames))} frames.`,
  );
  return {
    key: sha256,
    type: 'video',
    path: outputPath,
    sha256,
    bytes,
    producedBy: {
      node: request.kind,
      kind: request.kind,
      kindVersion: request.kindVersion,
      inputs: [source.key],
    },
  };
}

/**
 * Creates the `encode` node kind: the reel tail encode (task P8.08
 * profile form). Draft encodes at proxy scale with `veryfast` and
 * CRF 23 unless the params override them; final encodes at the
 * explicit preset size (or the input size) with `slow` and CRF 18.
 * Frame count and timing are identical in both profiles.
 *
 * @returns The `encode` node kind.
 */
export function createEncodeNode(): NodeKind<EncodeParams, { video: 'video' }> {
  return {
    kind: 'encode',
    version: ENCODE_NODE_VERSION,
    params: EncodeParamsSchema,
    inputs: { video: 'video' },
    // Reframe windows wired by compile() for non-9:16 exports (R-25):
    // accepted in both profiles, consumed by final export publishing.
    optionalInputs: { windows: 'json' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: ENCODE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    paramFilePaths: (params: unknown): string[] => {
      const parsed = EncodeParamsSchema.safeParse(params);
      return parsed.success && parsed.data.presetsFile !== undefined
        ? [parsed.data.presetsFile]
        : [];
    },
    async execute(ctx: NodeContext<EncodeParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw profileFailure(
          'CR-E2001',
          'The encode node has no video input.',
          'Connect a video asset to the video input of the encode node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const isDraft = ctx.params.profile === 'draft';
      const hasExportPublishing =
        !isDraft &&
        (ctx.inputs.windows !== undefined ||
          ctx.params.format !== undefined ||
          (ctx.params.exports !== undefined && ctx.params.exports.length > 0) ||
          ctx.params.rendersDir !== undefined ||
          ctx.params.presetsFile !== undefined);
      if (hasExportPublishing) {
        const exportParams = ExportParamsSchema.parse({
          format: ctx.params.format ?? 'reel',
          exports: ctx.params.exports ?? [],
          slug: ctx.params.slug ?? 'edit',
          ...(ctx.params.rendersDir === undefined ? {} : { rendersDir: ctx.params.rendersDir }),
          ...(ctx.params.presetsFile === undefined ? {} : { presetsFile: ctx.params.presetsFile }),
        });
        return exportNode.execute({
          ...ctx,
          params: exportParams,
        });
      }
      const asset = await executeProfileEncode({
        source: video,
        profile: ctx.params.profile,
        width: ctx.params.width,
        height: ctx.params.height,
        encodePreset: ctx.params.encodePreset ?? (isDraft ? 'veryfast' : 'slow'),
        crf: isDraft ? PROFILE_DRAFT_CRF : PROFILE_FINAL_CRF,
        denseKeyframes: false,
        memoryMb: ENCODE_MEMORY_MB,
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        findings: ctx.findings,
        log: ctx.log,
        kind: 'encode',
        kindVersion: ENCODE_NODE_VERSION,
        outputName: 'encode.mp4',
      });
      return { video: asset };
    },
  };
}

/**
 * The `encode` node kind: the shared instance planners register.
 */
export const encodeNode: NodeKind<EncodeParams, { video: 'video' }> = createEncodeNode();
