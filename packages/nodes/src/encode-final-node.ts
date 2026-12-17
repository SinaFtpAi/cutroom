import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { encodeMedia, probeMedia, run } from '@cutwright/media';
import { renderChunked } from '@cutwright/render';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import type { EncodeFinalParams } from './encode-final-args.js';
import {
  ENCODE_FINAL_MEMORY_MB,
  ENCODE_FINAL_NODE_VERSION,
  EncodeFinalParamsSchema,
  assertEncodeFinalOutput,
  buildCaptionBurnArgs,
  encodeFinalFailure,
  encodeFinalParamFilePaths,
} from './encode-final-args.js';
import { resolveAssFontFiles } from './encode-final-fonts.js';
import { chunkToolVersions, videoFrameHashes } from './encode-final-hashes.js';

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
    paramFilePaths: encodeFinalParamFilePaths,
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
      // Chunked mode muxes the once-encoded audio in the splice, so
      // a silent input has nothing to mux (task P8.13): refuse here,
      // before any burn or encode work, naming the chunked reason.
      if (ctx.params.chunked === true && probe.audio === null) {
        throw encodeFinalFailure(
          'CR-E3003',
          `Chunked final encode needs an audio stream to mux, but ${video.path} has none.`,
          'Turn chunked off for silent inputs, or supply the mixed audio on the input video.',
          { reason: 'chunked-needs-audio', path: video.path },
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
        // Verify the ASS script's required font family actually
        // exists in fontsDir (finding 9): an empty folder or a
        // wrong-family font burns with a substituted system font
        // instead of the pinned Vazirmatn (C3 determinism, C8
        // Persian glyphs), so refuse before any burn runs.
        await resolveAssFontFiles(captionsAss?.path ?? '', ctx.params.fontsDir);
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
        if (ctx.params.chunked === true) {
          // Chunked production path (task P8.13, F-97): the render
          // engine encodes cached closed-GOP chunks and splices them
          // by stream copy, muxing this input's audio encoded once.
          // The schema refine guarantees chunkCacheDir when chunked
          // is on; the empty-string fallback keeps a hand-built
          // params object failing inside the chunk cache instead of
          // crashing here. `renderChunked` verifies the spliced temp
          // file's frame count and durations before renaming it onto
          // `tempPath`, and this node verifies codec, size and audio
          // on top before publishing under `ctx.tmpDir`.
          const frameHashes = await videoFrameHashes(
            encodeInputPath,
            Number(probe.durationFrames),
            { memoryMb: ENCODE_FINAL_MEMORY_MB, signal: ctx.signal },
          );
          const report = await renderChunked({
            sourcePath: encodeInputPath,
            audioPath: encodeInputPath,
            outputPath: tempPath,
            cacheDirectory: ctx.params.chunkCacheDir ?? '',
            profile: ctx.params.profile,
            settings: {
              width: width ?? displayed.width,
              height: height ?? displayed.height,
              crf: ctx.params.chunkCrf ?? 18,
              preset: ctx.params.chunkPreset ?? 'medium',
              pixelFormat: 'yuv420p',
            },
            frameRate: rate,
            frameCount: Number(probe.durationFrames),
            layers: { video: frameHashes },
            tools: await chunkToolVersions(ctx.signal),
            memoryMb: ENCODE_FINAL_MEMORY_MB,
            signal: ctx.signal,
          });
          ctx.log.info(
            `Chunked final encode rebuilt ${String(report.rebuiltChunks.length)} chunk(s), reused ${String(report.reusedChunks.length)} chunk(s): ${outputPath}.`,
          );
        } else {
          // All implemented profiles share the media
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
        }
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
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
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
        throw new CutwrightError(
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
