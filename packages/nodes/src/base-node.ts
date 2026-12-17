import type { ChildProcess } from 'node:child_process';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { detectMemoryCapKind, isFourKInput, probeMedia } from '@cutwright/media';
import type { MemoryCapKind } from '@cutwright/media';
import { z } from 'zod';
import { CameraDocumentSchema } from './camera.js';
import { executeProfileEncode, resolveProfileTargetSize } from './encode.js';
import type { X264PresetName } from './encode.js';
import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import type { BaseChildFailureOptions, BaseChildOutcome } from './base-child.js';
import {
  FramePipeReader,
  baseChildFailure,
  pipeStdout,
  readJsonDocument,
  spawnCapped,
} from './base-child.js';
import { applySplitGrade, blurAlphaMask, warpAlphaFrame, warpRgbFrame } from './base-frames.js';
import type { BaseParams } from './base-params.js';
import {
  BASE_ALPHA_DECODER_MEMORY_MB,
  BASE_DECODER_MEMORY_MB,
  BASE_DRAFT_CRF,
  BASE_ENCODER_MEMORY_MB,
  BASE_FINAL_CRF,
  BASE_MEMORY_MB,
  BASE_NODE_VERSION,
  BaseParamsSchema,
  BaseParamsSchemaRaw,
  baseFailure,
  buildBaseAlphaDecodeArgs,
  buildBaseDecodeArgs,
  buildBaseEncodeArgs,
  validateBaseCameraRows,
} from './base-params.js';

/**
 * Options for {@link createBaseNode}.
 */
export interface CreateBaseNodeOptions {
  /**
   * Memory-cap detection seam, defaulting to the media package's
   * `detectMemoryCapKind`. Tests force `none` to pin the refusal
   * to spawn uncapped; production never overrides it.
   */
  detectMemoryCap?: (() => Promise<MemoryCapKind>) | undefined;
}

/**
 * The finished base node result: the published base asset and the
 * same asset on the profile video port name (task P8.08).
 */
export interface BaseNodeResult {
  /** Index signature keeps the result assignable to `Record<string, Asset>`. */
  [port: string]: Asset;
  /** The published base video asset. */
  base: Asset;
  /** The same video asset under the profile encode port name. */
  video: Asset;
}

/**
 * The `base` node kind with its two port names: runtime outputs keep
 * the P4.07 `base` contract while direct profile-mode callers read
 * `video` (task P8.08).
 */
export type BaseNodeKind = Omit<NodeKind<BaseParams, { base: 'video' }>, 'execute'> & {
  execute(ctx: NodeContext<BaseParams>): Promise<BaseNodeResult>;
};

/**
 * Creates the `base` node kind. Without a `format` it runs the
 * profile encode of the wired video (draft or final size); with a
 * format it decodes the graded cut picture once at the work share,
 * warps every frame with its camera row, applies the matte-split
 * grade when an alpha is wired, and master-encodes exactly the
 * camera row count of frames at the profile size.
 *
 * @param options - Optional seams; none uses the real cap detection.
 * @returns The base node kind.
 */
export function createBaseNode(options: CreateBaseNodeOptions = {}): BaseNodeKind {
  const detectCap =
    options.detectMemoryCap ?? ((): Promise<MemoryCapKind> => detectMemoryCapKind());
  return {
    kind: 'base',
    version: BASE_NODE_VERSION,
    params: BaseParamsSchema,
    inputs: { video: 'video', camera: 'json' },
    // Optional alpha: the split grade applies only when a producer
    // wires a matte; without one the warp resamples graded footage.
    optionalInputs: { alpha: 'matte' },
    outputs: { base: 'video' },
    // Three concurrent capped children (picture decoder, alpha
    // decoder, encoder) sum to the declaration; heavy because a
    // full-reel decode and per-frame warp is shared-machine work.
    resources: { heavy: true, memoryMb: BASE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<BaseParams>): Promise<BaseNodeResult> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The base node has no video input.',
          'Connect the graded cut video asset to the video input of the base node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const params = ctx.params;
      const rate: Rate = ctx.rate;
      const isDraft = params.profile === 'draft';
      const encodePreset: X264PresetName = params.encodePreset ?? (isDraft ? 'veryfast' : 'medium');
      const crf = isDraft ? BASE_DRAFT_CRF : BASE_FINAL_CRF;
      // Read through the raw parsed shape so the profile-only form
      // (no timeline format at runtime) stays visible to the type checker.
      const rawParams: z.infer<typeof BaseParamsSchemaRaw> = params;
      const format = rawParams.format;
      if (format === undefined) {
        // Profile-only base (task P8.08): encode the wired video at
        // the profile size when no camera rows or format are wired.
        const encoded = await executeProfileEncode({
          source: video,
          profile: params.profile,
          width: params.width,
          height: params.height,
          encodePreset,
          crf,
          denseKeyframes: true,
          memoryMb: BASE_MEMORY_MB,
          tmpDir: ctx.tmpDir,
          signal: ctx.signal,
          findings: ctx.findings,
          log: ctx.log,
          kind: 'base',
          kindVersion: BASE_NODE_VERSION,
          outputName: 'base.mp4',
        });
        return { base: encoded, video: encoded };
      }
      const cameraInput = ctx.inputs.camera;
      if (cameraInput === undefined) {
        throw processFailure(
          'The base node has no camera input.',
          'Connect the camera.json asset from the camera node to the camera input of the base node.',
          { reason: 'missing-input', input: 'camera' },
        );
      }
      const alphaInput: Asset | undefined = ctx.inputs.alpha;
      const fpsFloat = rate.num / rate.den;
      if (Math.abs(format.fps - fpsFloat) > 1e-6) {
        throw baseFailure(
          `Base format fps ${String(format.fps)} does not match the run rate ${String(rate.num)}/${String(rate.den)}.`,
          'Set the base format fps to the timeline frame rate, or fix the run rate to the format fps.',
          { formatFps: format.fps, rate, reason: 'format-fps-mismatch' },
        );
      }
      const cameraResult = CameraDocumentSchema.safeParse(
        await readJsonDocument(cameraInput.path, 'camera'),
      );
      if (!cameraResult.success) {
        throw baseFailure(
          `Camera file does not match the camera.json shape: ${cameraInput.path}.`,
          'Wire the camera.json document the camera node wrote, then run again.',
          { path: cameraInput.path, reason: 'camera-invalid' },
        );
      }
      const document = cameraResult.data;
      validateBaseCameraRows(document);
      if (Math.abs(document.fps - fpsFloat) > 0.01) {
        throw baseFailure(
          `Camera rate ${String(document.fps)} fps does not match the base rate ${String(fpsFloat)} fps.`,
          'Re-run the camera node at the timeline frame rate.',
          { cameraFps: document.fps, expectedFps: fpsFloat, reason: 'camera-rate-mismatch' },
        );
      }

      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.width === null || probe.height === null) {
        throw baseFailure(
          `Input video has no readable picture size: ${video.path}.`,
          'Wire a video asset with a picture stream to the base video input.',
          { path: video.path, reason: 'video-size-missing' },
        );
      }
      // The decode caps frames by count and the encoder stamps the
      // timeline rate, so a clip probed at any other rate would
      // silently produce a wrong-duration, out-of-sync base with
      // the right frame count. Cross-multiplication compares
      // speeds, so an unreduced spelling such as 60/2 still
      // matches 30/1 (the punch.ts pattern).
      if (probe.frameRate === null) {
        throw baseFailure(
          `Input video has no readable frame rate: ${video.path}.`,
          'Wire a video asset with a readable frame rate to the base video input.',
          { path: video.path, reason: 'video-frame-rate-missing' },
        );
      }
      if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
        throw baseFailure(
          `Input video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the input video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'video-frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      // The decode caps frames by row count, so a longer clip would
      // be silently truncated into a right-count base cut from the
      // wrong timeline span. Allow one frame for header rounding,
      // then refuse any larger disagreement (the rate-mismatch rule
      // above guards the same silent-desync class).
      const videoFrames = Number(probe.durationFrames);
      if (Math.abs(videoFrames - document.frames) > 1) {
        throw baseFailure(
          `Input video holds ${String(videoFrames)} frames (${video.path}) but the camera document has ${String(document.frames)} rows.`,
          'Wire the full graded cut picture (one frame per camera row), then run again.',
          {
            path: video.path,
            reason: 'video-frame-count-mismatch',
            actualFrames: videoFrames,
            expectedFrames: document.frames,
          },
        );
      }
      // Display size: a rotated source decodes rotated (autorotate
      // is on), and the camera rows are planned in display pixels.
      const quarterTurn = Math.abs(probe.rotation % 180) > 1;
      const sourceWidth = quarterTurn ? probe.height : probe.width;
      const sourceHeight = quarterTurn ? probe.width : probe.height;
      const target = resolveProfileTargetSize({
        inputWidth: format.width,
        inputHeight: format.height,
        profile: params.profile,
        width: params.width,
        height: params.height,
      });
      const outputWidth = target.width;
      const outputHeight = target.height;
      // Every row window must fit the source picture, origin
      // included (1 px slack for the camera node's 2-decimal
      // rounding): a landscape or wrong-size input would warp the
      // wrong pixels silently, and an origin past the source edge
      // would replicate-smear (F/P) or go black (S) instead of
      // refusing.
      for (const row of document.rows) {
        const effScale = row.scale * (outputWidth / params.cameraOutputWidth);
        const windowWidth = outputWidth / effScale;
        const windowHeight = outputHeight / effScale;
        if (windowWidth > sourceWidth + 1 || windowHeight > sourceHeight + 1) {
          throw baseFailure(
            `Camera row ${String(row.f)} windows ${String(Math.round(windowWidth))}x${String(Math.round(windowHeight))} source pixels, larger than the ${String(sourceWidth)}x${String(sourceHeight)} input.`,
            'Wire the source-size graded picture the camera rows were planned for (2160x3840 display size for the kit geometry).',
            {
              frame: row.f,
              windowWidth,
              windowHeight,
              sourceWidth,
              sourceHeight,
              reason: 'window-larger-than-source',
            },
          );
        }
        const maxX = sourceWidth - windowWidth;
        const maxY = sourceHeight - windowHeight;
        const xOutOfRange = row.x0 < -1 || row.x0 > maxX + 1;
        // F/P replicate every border, so the window must stay
        // inside the source on both axes. S allows its black top
        // band above the source (negative y0) but must still show
        // some picture and must not pass the bottom edge.
        const yOutOfRange =
          row.layout === 'S'
            ? row.y0 > maxY + 1 || row.y0 + windowHeight <= 0
            : row.y0 < -1 || row.y0 > maxY + 1;
        if (xOutOfRange || yOutOfRange) {
          throw baseFailure(
            `Camera row ${String(row.f)} window origin (${String(row.x0)}, ${String(row.y0)}) falls outside the ${String(sourceWidth)}x${String(sourceHeight)} input for a ${String(Math.round(windowWidth))}x${String(Math.round(windowHeight))} window.`,
            'Wire the source-size graded picture the camera rows were planned for (2160x3840 display size for the kit geometry).',
            {
              frame: row.f,
              layout: row.layout,
              x0: row.x0,
              y0: row.y0,
              windowWidth,
              windowHeight,
              sourceWidth,
              sourceHeight,
              reason: 'window-origin-out-of-range',
            },
          );
        }
      }
      const workWidth = Math.max(1, Math.round(sourceWidth * params.work));
      const workHeight = Math.max(1, Math.round(sourceHeight * params.work));
      const alphaWidth = Math.max(1, Math.round(sourceWidth * params.alphaScale));
      const alphaHeight = Math.max(1, Math.round(sourceHeight * params.alphaScale));
      const fourK = isFourKInput(sourceWidth, sourceHeight);
      // The encoder thread cap follows the output size it encodes,
      // not the source size it was fed (its docstring says so).
      const outputFourK = isFourKInput(outputWidth, outputHeight);
      // Probe the alpha the same way as the picture: a readable
      // size and a frame rate cross-multiplied equal to the
      // timeline rate, or the split grade would blend a mask from
      // another timeline. The probed display size also decides
      // the alpha decoder thread cap below. The alpha's exact
      // dimensions are not required, because the decode scale
      // normalizes the mask to the alpha size either way.
      let alphaFourK = false;
      if (alphaInput !== undefined) {
        const alphaProbe = await probeMedia(alphaInput.path, { signal: ctx.signal });
        for (const item of alphaProbe.findings) {
          ctx.findings.add(item);
        }
        if (alphaProbe.width === null || alphaProbe.height === null) {
          throw baseFailure(
            `Alpha video has no readable picture size: ${alphaInput.path}.`,
            'Wire a matte asset with a picture stream to the base alpha input.',
            { path: alphaInput.path, reason: 'alpha-size-missing' },
          );
        }
        if (alphaProbe.frameRate === null) {
          throw baseFailure(
            `Alpha video has no readable frame rate: ${alphaInput.path}.`,
            'Wire a matte asset with a readable frame rate to the base alpha input.',
            { path: alphaInput.path, reason: 'alpha-frame-rate-missing' },
          );
        }
        if (alphaProbe.frameRate.num * rate.den !== rate.num * alphaProbe.frameRate.den) {
          throw baseFailure(
            `Alpha frame rate ${String(alphaProbe.frameRate.num)}/${String(alphaProbe.frameRate.den)} fps (${alphaInput.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
            'Re-export the alpha at the timeline frame rate, or set the timeline rate to the alpha frame rate.',
            {
              path: alphaInput.path,
              reason: 'alpha-frame-rate-mismatch',
              actualRate: alphaProbe.frameRate,
              expectedRate: rate,
            },
          );
        }
        // The alpha decode is capped like the picture decode, so a
        // longer alpha would silently desync the matte behind the
        // split grade. Allow one frame for header rounding only.
        const alphaFrames = Number(alphaProbe.durationFrames);
        if (Math.abs(alphaFrames - document.frames) > 1) {
          throw baseFailure(
            `Alpha video holds ${String(alphaFrames)} frames (${alphaInput.path}) but the camera document has ${String(document.frames)} rows.`,
            'Wire the alpha with one frame per camera row, then run again.',
            {
              path: alphaInput.path,
              reason: 'alpha-frame-count-mismatch',
              actualFrames: alphaFrames,
              expectedFrames: document.frames,
            },
          );
        }
        const alphaQuarterTurn = Math.abs(alphaProbe.rotation % 180) > 1;
        const alphaDisplayWidth = alphaQuarterTurn ? alphaProbe.height : alphaProbe.width;
        const alphaDisplayHeight = alphaQuarterTurn ? alphaProbe.width : alphaProbe.height;
        alphaFourK = isFourKInput(alphaDisplayWidth, alphaDisplayHeight);
      }

      const outputPath = join(ctx.tmpDir, 'out', 'base.mp4');
      const tempPath = tempSiblingPath(outputPath);
      await mkdir(dirname(outputPath), { recursive: true });

      const capKind = await detectCap();
      const decoder = spawnCapped(
        'ffmpeg',
        buildBaseDecodeArgs({
          inputPath: video.path,
          workWidth,
          workHeight,
          frameCount: document.frames,
          fourK,
        }),
        BASE_DECODER_MEMORY_MB,
        capKind,
      );
      const alphaDecoder =
        alphaInput === undefined
          ? undefined
          : spawnCapped(
              'ffmpeg',
              buildBaseAlphaDecodeArgs({
                inputPath: alphaInput.path,
                alphaWidth,
                alphaHeight,
                frameCount: document.frames,
                fourK: alphaFourK,
              }),
              BASE_ALPHA_DECODER_MEMORY_MB,
              capKind,
            );
      const encoder = spawnCapped(
        'ffmpeg',
        buildBaseEncodeArgs({
          outputPath: tempPath,
          width: outputWidth,
          height: outputHeight,
          rate,
          fourK: outputFourK,
          encodePreset,
          crf,
        }),
        BASE_ENCODER_MEMORY_MB,
        capKind,
      );

      const pictureReader = new FramePipeReader(
        pipeStdout(decoder.child, 'decoder'),
        workWidth * workHeight * 3,
      );
      const alphaReader =
        alphaDecoder === undefined
          ? undefined
          : new FramePipeReader(
              pipeStdout(alphaDecoder.child, 'alpha decoder'),
              alphaWidth * alphaHeight,
            );

      // Record encoder stdin failures instead of letting an EPIPE
      // from a dead encoder (bad output path, full disk) crash the
      // process as an unhandled stream error, and wake drain waits
      // on error/close so a dead encoder fails the loop with the
      // encode-failed finding instead of hanging it.
      const encoderStdin = encoder.child.stdin;
      let encoderWriteError: Error | null = null;
      let encoderClosed = false;
      const encoderWakeWaiters = new Set<() => void>();
      const wakeEncoderWaiters = (): void => {
        const waiters = [...encoderWakeWaiters];
        encoderWakeWaiters.clear();
        for (const wake of waiters) {
          wake();
        }
      };
      if (encoderStdin !== null) {
        encoderStdin.on('error', (error: Error) => {
          encoderWriteError ??= error;
          wakeEncoderWaiters();
        });
        encoderStdin.on('close', () => {
          encoderClosed = true;
          wakeEncoderWaiters();
        });
      }
      const throwEncoderWriteFailure = (): never => {
        // stopAll destroys the stdin pipes on abort, whose close
        // lands here too: an abort is not an encode failure.
        if (ctx.signal.aborted) {
          throw processFailure(
            'Base render was aborted.',
            'Run the base render again to resume from the last good node output.',
            { reason: 'aborted' },
          );
        }
        const detail =
          encoderWriteError?.message ??
          'the encoder closed its stdin before all frames were written';
        throw processFailure(
          `Base encode failed: ${detail}.`,
          'Check the base output folder is writable and ffmpeg is installed (cutwright doctor).',
          { reason: 'encode-failed', detail },
          encoderWriteError ?? undefined,
        );
      };
      // Read through a function: the loop must not narrow the
      // closure variables from an earlier iteration, because the
      // listeners above mutate them between frames.
      const encoderHasFailed = (): boolean => encoderWriteError !== null || encoderClosed;
      const waitForEncoderDrain = async (): Promise<void> => {
        if (encoderStdin === null || encoderWriteError !== null || encoderClosed) {
          return;
        }
        await new Promise<void>((resolve) => {
          const onWake = (): void => {
            encoderStdin.off('drain', onDrain);
            resolve();
          };
          const onDrain = (): void => {
            encoderWakeWaiters.delete(onWake);
            resolve();
          };
          encoderWakeWaiters.add(onWake);
          encoderStdin.once('drain', onDrain);
        });
      };

      const children: ChildProcess[] = [decoder.child, encoder.child];
      if (alphaDecoder !== undefined) {
        children.push(alphaDecoder.child);
      }
      const stopAll = (): void => {
        pictureReader.end();
        alphaReader?.end();
        // Destroy the stdio pipes: a child that already died at
        // open (the encoder in the failure path below) never
        // closes its 'close' event while a parent pipe stays
        // open, and a capped scope child blocked writing to a
        // paused stdout pipe never exits either (killing the
        // wrapper alone leaves the scope child orphaned on the
        // pipe). Destroying every pipe ends both waits: writers
        // get EPIPE and exit, readers see EOF.
        for (const child of children) {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM');
            // A capped wrapper can leave its scope child behind on
            // SIGTERM, so escalate to SIGKILL after a grace window
            // instead of letting the outcome wait forever.
            const timer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
              }
            }, 3000);
            timer.unref();
          }
        }
      };
      const onAbort = (): void => {
        stopAll();
      };
      if (!ctx.signal.aborted) {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }

      let failure: unknown;
      let written = 0;
      try {
        let currentSegment = '';
        for (const row of document.rows) {
          if (ctx.signal.aborted) {
            throw processFailure(
              'Base render was aborted.',
              'Run the base render again to resume from the last good node output.',
              { reason: 'aborted' },
            );
          }
          const frame = await pictureReader.next();
          if (frame === null) {
            throw baseFailure(
              `Input video ended at frame ${String(written)} of ${String(document.frames)} camera rows.`,
              'Wire the full graded cut picture (one frame per camera row), then run again.',
              { frame: written, frames: document.frames, reason: 'short-decode' },
            );
          }
          let warped = warpRgbFrame({
            source: frame,
            sourceWidth: workWidth,
            sourceHeight: workHeight,
            outputWidth,
            outputHeight,
            x0: row.x0,
            y0: row.y0,
            scale: row.scale,
            work: params.work,
            referenceWidth: params.cameraOutputWidth,
            border: row.layout === 'S' ? 'constant' : 'replicate',
          });
          if (alphaReader !== undefined) {
            const alphaFrame = await alphaReader.next();
            if (alphaFrame === null) {
              throw baseFailure(
                `Alpha video ended at frame ${String(written)} of ${String(document.frames)} camera rows.`,
                'Wire the alpha with one frame per camera row, then run again.',
                { frame: written, frames: document.frames, reason: 'short-alpha-decode' },
              );
            }
            const warpedAlpha = blurAlphaMask(
              warpAlphaFrame({
                source: alphaFrame,
                sourceWidth: alphaWidth,
                sourceHeight: alphaHeight,
                outputWidth,
                outputHeight,
                x0: row.x0,
                y0: row.y0,
                scale: row.scale,
                alphaScale: params.alphaScale,
                referenceWidth: params.cameraOutputWidth,
              }),
              outputWidth,
              outputHeight,
              params.bgFeatherPx / 2,
            );
            warped = applySplitGrade({
              frame: warped,
              width: outputWidth,
              height: outputHeight,
              mask: warpedAlpha,
              personContrast: params.personContrast,
              bgSaturation: params.bgSaturation,
              bgExposureStops: params.bgExposureStops,
            });
          }
          const stdin = encoder.child.stdin;
          if (stdin === null) {
            throw processFailure(
              'Base encoder stdin is not available.',
              'Re-run the base node; if it repeats, check the ffmpeg installation with cutwright doctor.',
              { reason: 'encoder-stdin-missing' },
            );
          }
          if (encoderHasFailed()) {
            throwEncoderWriteFailure();
          }
          if (!stdin.write(Buffer.from(warped))) {
            await waitForEncoderDrain();
          }
          if (encoderHasFailed()) {
            throwEncoderWriteFailure();
          }
          written += 1;
          if (row.seg !== currentSegment) {
            currentSegment = row.seg;
            ctx.log.info(
              `Base: segment ${row.seg} (frames ${String(row.f)} of ${String(document.frames)}).`,
            );
          } else if (written % 300 === 0) {
            ctx.log.info(`Base: ${String(written)} of ${String(document.frames)} frames warped.`);
          }
        }
      } catch (error) {
        failure = error;
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
      }

      const decodeFailureOptions: BaseChildFailureOptions = {
        label: 'decode',
        capMb: BASE_DECODER_MEMORY_MB,
        reason: 'decode-failed',
        hint: 'Check the input video decodes cleanly, for example with cutwright doctor.',
      };
      const alphaFailureOptions: BaseChildFailureOptions = {
        label: 'alpha decode',
        capMb: BASE_ALPHA_DECODER_MEMORY_MB,
        reason: 'alpha-decode-failed',
        hint: 'Check the alpha video decodes cleanly, for example with cutwright doctor.',
      };
      const encodeFailureOptions: BaseChildFailureOptions = {
        label: 'encode',
        capMb: BASE_ENCODER_MEMORY_MB,
        reason: 'encode-failed',
        hint: 'Check the base output folder is writable and ffmpeg is installed (cutwright doctor).',
      };

      if (failure !== undefined) {
        stopAll();
        // Let the children die before reporting, so no pipe outlives us.
        const [failureDecodeOutcome, failureEncodeOutcome, failureAlphaOutcome] = await Promise.all(
          [
            decoder.outcome,
            encoder.outcome,
            alphaDecoder?.outcome ?? Promise.resolve<BaseChildOutcome | null>(null),
          ],
        );
        // A short decode is often a decoder that died (cap kill or
        // spawn failure) rather than a short clip: map that typed
        // outcome instead of reporting the short read. A clean
        // decoder exit keeps the short-decode finding. The same
        // applies to an encoder stdin failure caused by a cap kill
        // or a spawn failure, which outranks the generic EPIPE.
        const failureReason =
          failure instanceof CutwrightError ? failure.finding.data?.reason : undefined;
        if (failureReason === 'short-decode') {
          const mapped = baseChildFailure(failureDecodeOutcome, decodeFailureOptions);
          if (mapped !== null) {
            throw mapped;
          }
        }
        if (failureReason === 'short-alpha-decode' && failureAlphaOutcome !== null) {
          const mapped = baseChildFailure(failureAlphaOutcome, alphaFailureOptions);
          if (mapped !== null) {
            throw mapped;
          }
        }
        if (failureReason === 'encode-failed') {
          const mapped = baseChildFailure(failureEncodeOutcome, encodeFailureOptions);
          if (
            mapped !== null &&
            (mapped.finding.code === 'CR-E9101' || failureEncodeOutcome.spawnError !== null)
          ) {
            throw mapped;
          }
        }
        if (failure instanceof CutwrightError) {
          throw failure;
        }
        throw new CutwrightError(
          finding('CR-E3503', {
            message: 'The base render failed unexpectedly.',
            hint: 'Re-run the base node; if it repeats, run with --debug and report what you ran.',
            data: { reason: 'unexpected-failure' },
          }),
          { cause: failure },
        );
      }

      encoder.child.stdin?.end();
      const [decodeOutcome, encodeOutcome, alphaOutcome] = await Promise.all([
        decoder.outcome,
        encoder.outcome,
        alphaDecoder?.outcome ?? Promise.resolve<BaseChildOutcome | null>(null),
      ]);
      if (ctx.signal.aborted) {
        throw processFailure(
          'Base render was aborted.',
          'Run the base render again to resume from the last good node output.',
          { reason: 'aborted' },
        );
      }
      // One mapping for every child: spawn failures keep their
      // cause, cap kills become CR-E9101, the rest keep the
      // per-process generic failure above.
      const decodeFailure = baseChildFailure(decodeOutcome, decodeFailureOptions);
      if (decodeFailure !== null) {
        throw decodeFailure;
      }
      if (alphaOutcome !== null) {
        const alphaFailure = baseChildFailure(alphaOutcome, alphaFailureOptions);
        if (alphaFailure !== null) {
          throw alphaFailure;
        }
      }
      const encodeFailure = baseChildFailure(encodeOutcome, encodeFailureOptions);
      if (encodeFailure !== null) {
        throw encodeFailure;
      }

      await rename(tempPath, outputPath);
      const { sha256, bytes } = await hashFileSha256(outputPath);
      const base: Asset = {
        key: sha256,
        type: 'video',
        path: outputPath,
        sha256,
        bytes,
        producedBy: {
          node: 'base',
          kind: 'base',
          kindVersion: BASE_NODE_VERSION,
          inputs: [
            video.key,
            cameraInput.key,
            ...(alphaInput === undefined ? [] : [alphaInput.key]),
          ],
        },
      };
      ctx.log.info(
        `Base: ${String(written)} frames at ${String(outputWidth)}x${String(outputHeight)} (sha ${sha256.slice(0, 12)}).`,
      );
      return { base, video: base };
    },
  };
}

/**
 * The `base` node kind with the real capped media spawns: the
 * shared instance planners and executors register.
 */
export const baseNode: BaseNodeKind = createBaseNode();
