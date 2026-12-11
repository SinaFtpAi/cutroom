import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { encodeMedia, probeMedia, run, subtitles as subtitlesFilter } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `encode-final` node kind (task P3.08): the story delivery encode
 * that closes the pipeline. The picture and audio are encoded with the
 * media package's `delivery` preset (libx264 CRF 18, high profile,
 * BT.709 tags, `+faststart`, AAC 320 kbit/s at 48 kHz stereo), which is
 * the story profile the export QA gate measures, and the result is
 * verified frame-exact before anything is renamed into place.
 *
 * Captions follow the preset engine. With `libass`, the ASS script the
 * captions step produced is burnt into the picture first (`subtitles`
 * filter with `fontsdir`, the P3.05 form) at intermediate quality, and
 * the delivery encode then runs on the captioned file, so the burnt
 * text survives at delivery quality while the audio is encoded once.
 * With `hyperframes`, the caption block was already composited by the
 * render steps upstream and this node only encodes. With `none`, it
 * encodes the plain picture. The ASS script is a graph input asset
 * (`captionsAss`), not a path param (task P3.08 review, finding 7):
 * the executor hashes every declared input into the cache key, so
 * editing the script at the same path invalidates a stale captioned
 * encode instead of reusing it. Core requires every declared input
 * wired, so non-libass runs wire a dummy captions asset this node
 * never reads, the same contract punch declares for its head track.
 * The fonts directory stays a param: fonts ship with the Cutroom
 * install under `assets/fonts`, pinned by `setup.sh`, so their
 * contents change only with the install version the cache key
 * already versions.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, optionally burn captions,
 * encode, verify and stamp its asset in one dispatch (the same shape
 * as the other node kinds in this package).
 */

/**
 * Memory cap for one final encode run, in megabytes: one 4K decode
 * (constitution C9, held via `decoders4k: 1`) plus the delivery encode
 * must fit inside it.
 */
export const ENCODE_FINAL_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const ENCODE_FINAL_NODE_VERSION = '2' as const;

/**
 * x264 CRF of the caption burn-in intermediate: the delivery encode
 * re-encodes this file at CRF 18, so the burn step stays near-lossless
 * at the level the punch and overlay intermediates use.
 */
const CAPTION_BURN_VIDEO_CRF = 12;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `encode-final` node kind. `profile` names one of the
 * delivery profiles this node implements (task P3.08 review, finding
 * 6): both base profiles currently share the media `delivery` encode,
 * so any other value is refused at parse time instead of silently
 * encoding the delivery preset anyway. `width` and `height` are the
 * story profile size the compiler emits from the preset format; they
 * travel as a pair, and when both are given the input picture must
 * already match them (framing belongs to punch, not to the final
 * encode). `captionsEngine` names the preset caption engine; `libass`
 * additionally requires `fontsDir` here and the ASS script as the
 * `captionsAss` graph input (finding 7).
 */
export const EncodeFinalParamsSchema = z
  .strictObject({
    profile: z.enum(['story', 'reel']).default('story'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    rate: RateSchema.optional(),
    captionsEngine: z.enum(['libass', 'hyperframes', 'none']).default('none'),
    fontsDir: z.string().min(1).optional(),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error:
      'Final encode profile size needs both width and height, or neither; pass both together or omit both.',
    path: ['width'],
  })
  .refine((params) => params.captionsEngine !== 'libass' || params.fontsDir !== undefined, {
    error:
      'libass caption burn-in needs fontsDir; pass the fonts directory holding the caption fonts (assets/fonts).',
    path: ['fontsDir'],
  });

/**
 * Parsed params of the `encode-final` node kind.
 */
export type EncodeFinalParams = z.infer<typeof EncodeFinalParamsSchema>;

/**
 * Options for {@link buildCaptionBurnArgs}.
 */
export interface BuildCaptionBurnArgsOptions {
  /** Source media file to burn captions into (probed before spawning). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** ASS script path: the `captionsAss` input asset path in `execute`. */
  assPath: string;
  /** Parsed encode-final params carrying the fonts dir. */
  params: EncodeFinalParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: Frame;
  /** Timeline frame rate; sets the matching `-t` value. */
  frameRate: Rate;
  /** True when the input carries an audio stream to copy through. */
  hasAudio: boolean;
}

/**
 * Builds a registered error for one encode-final failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function encodeFinalFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Builds ffmpeg arguments for the libass caption burn-in intermediate,
 * without the `ffmpeg` executable. Pure: the same options always give
 * the same arguments. The ASS script is burnt with the `subtitles`
 * filter and its `fontsdir`, the picture is encoded near-losslessly,
 * the source audio is copied untouched for the delivery encode, and
 * both `-frames:v N` and the matching `-t` bound the output exactly.
 *
 * @param options - Input, output, params and probed streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 when the ASS path or fonts directory
 *   is missing or empty, or the frame rate is invalid (from the filter
 *   builder); CR-E3101 for a zero frame count.
 */
export function buildCaptionBurnArgs(options: BuildCaptionBurnArgsOptions): string[] {
  const { params } = options;
  // The cross-field rule is re-checked here because the builder is
  // also called directly by tests and future compiler code, bypassing
  // the zod boundary that `execute` normally parses through.
  if (options.assPath === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the ASS script path, but none was given.',
      'Wire the libass script the captions step produced to the captionsAss input.',
      { field: 'assPath', captionsEngine: params.captionsEngine },
    );
  }
  if (params.fontsDir === undefined || params.fontsDir === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the fonts directory, but none was given.',
      'Pass fontsDir naming the folder holding the caption fonts (assets/fonts).',
      { field: 'fontsDir', captionsEngine: params.captionsEngine },
    );
  }
  if (options.frameCount < 1) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Caption burn-in needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the burn-in frame count is the input frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const burnFilter = subtitlesFilter({ filename: options.assPath, fontsDir: params.fontsDir });
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vf',
    burnFilter,
    '-map',
    '0:v:0',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CAPTION_BURN_VIDEO_CRF),
    '-preset',
    'veryfast',
  ];
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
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
    options.outputPath,
  );
  return args;
}

/**
 * Options for {@link assertEncodeFinalOutput}.
 */
export interface AssertEncodeFinalOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was encoded, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Story profile width the output must have, when the params give one. */
  expectedWidth?: number | undefined;
  /** Story profile height the output must have, when the params give one. */
  expectedHeight?: number | undefined;
  /** True when the input carried audio the delivery encode must keep as AAC. */
  hasAudio: boolean;
  /** Probe result of the finished encode-final file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished encode-final output holds the exact frame count,
 * is H.264 at the profile size (when one was given) and carries AAC
 * audio (when the input had audio), throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutroomError} CR-E3101 when frames, codec, size or audio disagree.
 */
export function assertEncodeFinalOutput(options: AssertEncodeFinalOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the final encode so it is encoded again with the exact input frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  const widthMatches =
    options.expectedWidth === undefined || options.outputProbe.width === options.expectedWidth;
  const heightMatches =
    options.expectedHeight === undefined || options.outputProbe.height === options.expectedHeight;
  if (options.outputProbe.video?.codecName !== 'h264' || !widthMatches || !heightMatches) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the final encode so it is encoded again at the story profile size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth ?? null,
        expectedHeight: options.expectedHeight ?? null,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
  if (options.hasAudio && options.outputProbe.audio?.codecName !== 'aac') {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode audio mismatch for ${options.outputPath}: expected AAC audio, got ${String(options.outputProbe.audio?.codecName)}.`,
      'Re-run the final encode so the delivery audio is encoded as AAC again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: options.outputProbe.audio?.codecName ?? null,
      },
    );
  }
}

/** Font file extensions libass can resolve from the fonts directory. */
const FONT_FILE_PATTERN = /\.(ttf|otf|ttc|woff2?)$/i;

/**
 * Whether a fonts directory holds at least one font file libass can
 * resolve. A missing or empty folder would make the burn silently
 * fall back to a system font, breaking the pinned Vazirmatn look and
 * Persian glyph coverage (constitution C3/C8), so execute refuses
 * instead of burning with the wrong typeface (task P3.08 review
 * round 2, finding 7).
 *
 * @param fontsDir - Folder the burn resolves caption fonts from.
 * @returns True when the folder holds a font file.
 */
async function fontsDirHasFontFiles(fontsDir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(fontsDir);
  } catch {
    return false;
  }
  return entries.some((entry) => FONT_FILE_PATTERN.test(entry));
}

/**
 * Creates the `encode-final` node kind.
 *
 * @returns The `encode-final` node kind.
 */
export function createEncodeFinalNode(): NodeKind<EncodeFinalParams, { video: 'video' }> {
  return {
    kind: 'encode-final',
    version: ENCODE_FINAL_NODE_VERSION,
    params: EncodeFinalParamsSchema,
    // `captionsAss` is always wired (a dummy asset when the engine
    // does not burn) because core requires every declared input; see
    // the module doc. Its hash enters the cache key either way.
    inputs: { video: 'video', captionsAss: 'captions' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: ENCODE_FINAL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<EncodeFinalParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw encodeFinalFailure(
          'CR-E2001',
          'The encode-final node has no video input.',
          'Connect a video asset to the video input of the encode-final node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // A libass burn without its script asset can never caption;
      // refuse before probing so the wiring error names the port.
      const captionsAss = ctx.inputs.captionsAss;
      if (ctx.params.captionsEngine === 'libass' && captionsAss === undefined) {
        throw encodeFinalFailure(
          'CR-E2001',
          'The encode-final node has a libass caption engine but no captionsAss input.',
          'Connect the ASS script asset to the captionsAss input of the encode-final node, or switch the caption engine away from libass.',
          { reason: 'missing-input', input: 'captionsAss' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.video === null || probe.frameRate === null) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file has no usable video stream to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The frame count is measured at the timeline rate, so a video at
      // any other rate would encode a different number of frames than
      // the timeline holds. Cross-multiplication compares speeds, so
      // an unreduced spelling such as 60/2 still matches 30/1.
      if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      if (probe.durationFrames < 1) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file has no frames to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file reports no picture size to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      // The story profile size is a contract on the punch output, not a
      // resize step: a mismatch means the framing steps upstream
      // produced the wrong canvas and must be fixed there.
      const { width, height } = ctx.params;
      if ((width === undefined) !== (height === undefined)) {
        throw encodeFinalFailure(
          'CR-E3003',
          'Final encode profile size needs both width and height, or neither.',
          'Pass the story profile width and height together, or omit both.',
          { field: 'width/height', width: width ?? null, height: height ?? null },
        );
      }
      if (
        width !== undefined &&
        height !== undefined &&
        (displayed.width !== width || displayed.height !== height)
      ) {
        throw encodeFinalFailure(
          'CR-E3003',
          `Final encode profile ${String(width)}x${String(height)} does not match the input picture ${String(displayed.width)}x${String(displayed.height)} (${video.path}).`,
          'Fix the framing steps upstream so the picture already has the story profile size, or set the profile size to the picture size.',
          {
            path: video.path,
            expectedWidth: width,
            expectedHeight: height,
            actualWidth: displayed.width,
            actualHeight: displayed.height,
          },
        );
      }
      if (ctx.params.captionsEngine === 'libass') {
        // The builder re-checks the fonts dir so a hand-built params
        // object that bypassed the schema still fails before any
        // encode runs. The ASS path itself comes from the captionsAss
        // input checked above, never from params.
        if (ctx.params.fontsDir === undefined || ctx.params.fontsDir === '') {
          throw encodeFinalFailure(
            'CR-E3003',
            'Caption burn-in needs the fonts directory, but none was given.',
            'Pass fontsDir naming the folder holding the caption fonts (assets/fonts).',
            { field: 'fontsDir', captionsEngine: ctx.params.captionsEngine },
          );
        }
        // An empty fonts folder burns with a substituted system font
        // instead of the pinned Vazirmatn (C3 determinism, C8 Persian
        // glyphs): refuse before any burn runs (finding 7).
        if (!(await fontsDirHasFontFiles(ctx.params.fontsDir))) {
          throw encodeFinalFailure(
            'CR-E3003',
            `Caption burn-in fonts directory holds no font files: ${ctx.params.fontsDir}.`,
            'Run bash setup.sh in the Cutroom checkout to fetch the pinned caption fonts into assets/fonts, or pass a fontsDir holding font files.',
            {
              field: 'fontsDir',
              fontsDir: ctx.params.fontsDir,
              captionsEngine: ctx.params.captionsEngine,
              reason: 'fonts-dir-empty',
            },
          );
        }
      }

      const outputPath = join(ctx.tmpDir, 'encode-final.mp4');
      const tempPath = tempSiblingPath(outputPath);
      const captionedPath = join(ctx.tmpDir, 'captioned.mp4');
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        let encodeInputPath = video.path;
        if (ctx.params.captionsEngine === 'libass') {
          const burnTempPath = tempSiblingPath(captionedPath);
          await run(
            'ffmpeg',
            buildCaptionBurnArgs({
              inputPath: video.path,
              outputPath: burnTempPath,
              assPath: captionsAss?.path ?? '',
              params: ctx.params,
              frameCount: probe.durationFrames,
              frameRate: rate,
              hasAudio: probe.audio !== null,
            }),
            { memoryMb: ENCODE_FINAL_MEMORY_MB, signal: ctx.signal },
          );
          await rename(burnTempPath, captionedPath);
          encodeInputPath = captionedPath;
        }
        // Both implemented profiles (`story`, `reel`) share the media
        // delivery encode today; the schema enum above refuses any
        // other profile before this point. `encodeMedia`
        // writes a temp sibling, verifies the exact frame count and
        // renames, and this node verifies codec, size and audio on
        // top before publishing under `ctx.tmpDir`.
        await encodeMedia({
          inputPath: encodeInputPath,
          outputPath: tempPath,
          preset: 'delivery',
          frameCount: probe.durationFrames,
          frameRate: rate,
          memoryMb: ENCODE_FINAL_MEMORY_MB,
          signal: ctx.signal,
        });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertEncodeFinalOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          ...(width === undefined ? {} : { expectedWidth: width }),
          ...(height === undefined ? {} : { expectedHeight: height }),
          hasAudio: probe.audio !== null,
          outputProbe,
        });
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        await rm(captionedPath, { force: true }).catch(() => undefined);
        await rm(tempSiblingPath(captionedPath), { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the final encode output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }
      // The captioned intermediate has served its purpose once the
      // delivery file is verified; remove it so the temp folder holds
      // only the published output.
      await rm(captionedPath, { force: true }).catch(() => undefined);

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished final encode output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Encoded ${video.path} finally at ${String(displayed.width)}x${String(displayed.height)} (${ctx.params.profile}).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'encode-final',
            kind: 'encode-final',
            kindVersion: ENCODE_FINAL_NODE_VERSION,
            // The ASS asset joins provenance only when it influenced
            // the encode (a libass burn); a dummy wire never does.
            inputs:
              ctx.params.captionsEngine === 'libass' && captionsAss !== undefined
                ? [video.key, captionsAss.key]
                : [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `encode-final` node kind: the shared instance planners and
 * executors register.
 */
export const encodeFinalNode: NodeKind<EncodeFinalParams, { video: 'video' }> =
  createEncodeFinalNode();
