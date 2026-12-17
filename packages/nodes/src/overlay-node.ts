import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { isFourKInput, probeMedia, run } from '@cutwright/media';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import { assertOverlayOutput, buildCardPrepareArgs, buildOverlayArgs } from './overlay-args.js';
import type { OverlayParams } from './overlay-types.js';
import {
  OVERLAY_MEMORY_MB,
  OVERLAY_NODE_VERSION,
  OverlayParamsSchema,
  overlayFailure,
  scaledCardSize,
} from './overlay-types.js';

/**
 * Creates the `overlay` node kind.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe both inputs, check the video
 * rate against the timeline rate, composite, verify the output and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 *
 * @returns The `overlay` node kind.
 */
export function createOverlayNode(): NodeKind<OverlayParams, { video: 'video' }> {
  return {
    kind: 'overlay',
    version: OVERLAY_NODE_VERSION,
    params: OverlayParamsSchema,
    inputs: { video: 'video', card: 'image' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: OVERLAY_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<OverlayParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw overlayFailure(
          'CR-E2001',
          'The overlay node has no video input.',
          'Connect a video asset to the video input of the overlay node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const card = ctx.inputs.card;
      if (card === undefined) {
        throw overlayFailure(
          'CR-E2001',
          'The overlay node has no card input.',
          'Connect an image asset to the card input of the overlay node.',
          { reason: 'missing-input', input: 'card' },
        );
      }

      // Both inputs are probed before anything is spawned: the builder
      // needs the exact sizes to place the card and the scrim.
      const videoProbe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of videoProbe.findings) {
        ctx.findings.add(item);
      }
      const videoFrameRate = videoProbe.frameRate;
      if (videoProbe.video === null || videoFrameRate === null) {
        throw overlayFailure(
          'CR-E3002',
          `Media file has no usable video stream to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: videoProbe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The builder re-times the picture onto the timeline rate and
      // copies the audio untouched, so a video probed at any other rate
      // (or a variable-rate one, which probes at its average) would be
      // silently retimed and its audio desynced. Cross-multiplication
      // compares speeds, so an unreduced spelling such as 60/2 still
      // matches the timeline rate 30/1.
      if (videoFrameRate.num * ctx.rate.den !== ctx.rate.num * videoFrameRate.den) {
        throw overlayFailure(
          'CR-E3002',
          `Video frame rate ${String(videoFrameRate.num)}/${String(videoFrameRate.den)} fps (${video.path}) does not match the timeline rate ${String(ctx.rate.num)}/${String(ctx.rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: videoFrameRate,
            expectedRate: ctx.rate,
          },
        );
      }
      if (videoProbe.durationFrames < 1) {
        throw overlayFailure(
          'CR-E3002',
          `Media file has no frames to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const videoSize = displayedSize(videoProbe.width, videoProbe.height, videoProbe.rotation);
      if (videoSize === null) {
        throw overlayFailure(
          'CR-E3002',
          `Media file reports no picture size to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const cardProbe = await probeMedia(card.path, { signal: ctx.signal });
      for (const item of cardProbe.findings) {
        ctx.findings.add(item);
      }
      const cardSize = displayedSize(cardProbe.width, cardProbe.height, cardProbe.rotation);
      if (cardProbe.video === null || cardSize === null) {
        throw overlayFailure(
          'CR-E3002',
          `Card file has no usable picture to overlay: ${card.path}.`,
          'Check that the card is a complete image file, or re-export it and try again.',
          {
            path: card.path,
            reason: cardProbe.video === null ? 'no-video-stream' : 'no-picture-size',
          },
        );
      }

      // The node contract: outputs are written under `ctx.tmpDir` by the
      // builder's temp sibling and only renamed into place once verified.
      const outputPath = join(ctx.tmpDir, 'overlay.mp4');
      const tempPath = tempSiblingPath(outputPath);
      const preparedCardPath = join(ctx.tmpDir, 'card-prepared.png');
      const preparedTempPath = tempSiblingPath(preparedCardPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Decoder budget (finding 2, C9): a 4K card over a 4K base is
        // decoded and resized in a separate capped step first, then
        // the composite loops the prepared image. When the scaled
        // card would still be 4K the separate step cannot help, so
        // refuse before spawning anything.
        let effectiveCardPath = card.path;
        let effectiveCardWidth = cardSize.width;
        let effectiveCardHeight = cardSize.height;
        let effectiveParams: OverlayParams = ctx.params;
        if (
          isFourKInput(videoProbe.width, videoProbe.height) &&
          isFourKInput(cardProbe.width, cardProbe.height)
        ) {
          const croppedWidth = ctx.params.crop?.width ?? cardSize.width;
          const croppedHeight = ctx.params.crop?.height ?? cardSize.height;
          const scaled = scaledCardSize(ctx.params, croppedWidth, croppedHeight);
          if (isFourKInput(scaled.width, scaled.height)) {
            throw overlayFailure(
              'CR-E3003',
              `Overlay card scaled to ${String(scaled.width)}x${String(scaled.height)} is still 4K over a 4K video, over the one-4K-decoder budget.`,
              'Scale the card below 4K in the overlay params, or use a smaller card or video.',
              {
                cardPath: card.path,
                scaledWidth: scaled.width,
                scaledHeight: scaled.height,
              },
            );
          }
          await run(
            'ffmpeg',
            buildCardPrepareArgs({
              cardPath: card.path,
              outputPath: preparedTempPath,
              params: ctx.params,
              cardWidth: cardSize.width,
              cardHeight: cardSize.height,
            }),
            { memoryMb: OVERLAY_MEMORY_MB, signal: ctx.signal },
          );
          await rename(preparedTempPath, preparedCardPath);
          effectiveCardPath = preparedCardPath;
          effectiveCardWidth = scaled.width;
          effectiveCardHeight = scaled.height;
          effectiveParams = { ...ctx.params, crop: undefined, width: undefined, height: undefined };
        }
        const argv = buildOverlayArgs({
          videoPath: video.path,
          cardPath: effectiveCardPath,
          outputPath: tempPath,
          params: effectiveParams,
          videoWidth: videoSize.width,
          videoHeight: videoSize.height,
          cardWidth: effectiveCardWidth,
          cardHeight: effectiveCardHeight,
          frameCount: videoProbe.durationFrames,
          frameRate: ctx.rate,
          hasAudio: videoProbe.audio !== null,
          inputWidth: videoProbe.width,
          inputHeight: videoProbe.height,
        });
        await run('ffmpeg', argv, { memoryMb: OVERLAY_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertOverlayOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(videoProbe.durationFrames),
          expectedWidth: videoSize.width,
          expectedHeight: videoSize.height,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for the
        // executor to publish.
        await rename(tempPath, outputPath);
        await rm(preparedCardPath, { force: true }).catch(() => undefined);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        await rm(preparedTempPath, { force: true }).catch(() => undefined);
        await rm(preparedCardPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the overlay output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path, cardPath: card.path },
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
            message: `Could not read the finished overlay output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Overlaid ${card.path} on ${video.path}: frames ${String(ctx.params.startFrame)} to ${String(ctx.params.endFrame - 1)}.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'overlay',
            kind: 'overlay',
            kindVersion: OVERLAY_NODE_VERSION,
            inputs: [video.key, card.key],
          },
        },
      };
    },
  };
}

/**
 * The `overlay` node kind: the shared instance planners and executors
 * register.
 */
export const overlayNode: NodeKind<OverlayParams, { video: 'video' }> = createOverlayNode();
