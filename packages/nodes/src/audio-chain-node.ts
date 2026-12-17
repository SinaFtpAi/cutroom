import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { parseLoudnormMeasurement, probeMedia, run } from '@cutwright/media';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import {
  assertAudioChainOutput,
  buildAudioChainArgs,
  buildAudioChainMeasureArgs,
} from './audio-chain-args.js';
import { deriveAudioShotsFromTimeline, readMeasuredTimeline } from './audio-chain-timeline.js';
import type { AudioChainParams } from './audio-chain-types.js';
import {
  AUDIO_CHAIN_MEMORY_MB,
  AUDIO_CHAIN_NODE_VERSION,
  AudioChainParamsSchema,
  audioChainFailure,
} from './audio-chain-types.js';

/**
 * Creates the `audio-chain` node kind.
 *
 * @returns The `audio-chain` node kind.
 */
export function createAudioChainNode(): NodeKind<AudioChainParams, { video: 'video' }> {
  return {
    kind: 'audio-chain',
    version: AUDIO_CHAIN_NODE_VERSION,
    params: AudioChainParamsSchema,
    inputs: { video: 'video', timeline: 'timeline' },
    outputs: { video: 'video' },
    // Heavy (constitution C9): two loudnorm decode passes run over the
    // copied stream, so the executor must take the heavy lock for this
    // node like it does for punch and encode-final (finding 5).
    resources: { heavy: true, memoryMb: AUDIO_CHAIN_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<AudioChainParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw audioChainFailure(
          'CR-E2001',
          'The audio-chain node has no video input.',
          'Connect a video asset to the video input of the audio-chain node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.audio === null) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no audio stream to chain: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw audioChainFailure(
          'CR-E3002',
          `Media file has no measurable timeline to chain audio on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but the shot spans are read
      // in timeline frames: a video probed at another rate would put
      // every fade at the wrong audio time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den
      ) {
        throw audioChainFailure(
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

      // Measured spans win over declared tiling (finding 3): a wired
      // timeline recomputes the shots from measured edges; without
      // one, direct callers keep the params `shots` fallback.
      const timelineInput = ctx.inputs.timeline;
      const effectiveParams: AudioChainParams =
        timelineInput === undefined
          ? ctx.params
          : {
              ...ctx.params,
              shots: deriveAudioShotsFromTimeline(
                await readMeasuredTimeline(timelineInput.path),
                ctx.params.declaredShots ?? [],
                rate,
              ),
            };

      const outputPath = join(ctx.tmpDir, 'audio-chain.mov');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Pass one measures to the null muxer; the report is collected
        // from the stderr callback because the runner returns only a
        // tail of the log.
        const measurementLines: string[] = [];
        await run(
          'ffmpeg',
          buildAudioChainMeasureArgs({
            inputPath: video.path,
            params: effectiveParams,
            frameCount: probe.durationFrames,
            frameRate: rate,
          }),
          {
            memoryMb: AUDIO_CHAIN_MEMORY_MB,
            signal: ctx.signal,
            onStderrLine: (line) => {
              measurementLines.push(line);
            },
          },
        );
        const measurement = parseLoudnormMeasurement(measurementLines);
        await run(
          'ffmpeg',
          buildAudioChainArgs({
            inputPath: video.path,
            outputPath: tempPath,
            params: effectiveParams,
            frameCount: probe.durationFrames,
            frameRate: rate,
            hasVideo: probe.video !== null,
            measurement,
          }),
          { memoryMb: AUDIO_CHAIN_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertAudioChainOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the audio-chain output file: ${outputPath}.`,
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
            message: `Could not read the finished audio-chain output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Chained audio of ${video.path} to ${String(ctx.params.loudness.integratedLufs)} LUFS.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'audio-chain',
            kind: 'audio-chain',
            kindVersion: AUDIO_CHAIN_NODE_VERSION,
            inputs: timelineInput === undefined ? [video.key] : [video.key, timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `audio-chain` node kind: the shared instance planners and
 * executors register.
 */
export const audioChainNode: NodeKind<AudioChainParams, { video: 'video' }> =
  createAudioChainNode();
