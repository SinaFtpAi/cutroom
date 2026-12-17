import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import { readMeasuredTimeline } from './audio-chain.js';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import { assertPunchOutput, buildPunchArgs, readHeadTrack } from './punch-args.js';
import { derivePunchShotsFromTimeline } from './punch-geometry.js';
import type { PunchParams } from './punch-types.js';
import {
  PUNCH_MEMORY_MB,
  PUNCH_NODE_VERSION,
  PunchParamsSchema,
  punchFailure,
} from './punch-types.js';

/**
 * Creates the `punch` node kind.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe the source, read the head track
 * when a shot anchors on it, punch, verify the output and stamp its
 * asset in one dispatch (the same shape as the other node kinds in
 * this package).
 *
 * `headTrack` is not an optional port. Core requires every declared
 * input wired (`buildPlan` refuses an unwired port with CR-E4203 and
 * the executor refuses it the same way), so planning or executing
 * this kind always wires it: the real head track when any shot is
 * head-anchored, otherwise a dummy json asset, which `execute` never
 * reads on the centre/manual path (the plan-level and dummy-track
 * tests in punch.test.ts pin both halves of this contract). Support
 * for an unwired centre punch would need optional-input support in
 * core graph and executor, taken deliberately in P3.08 or by a
 * decisions.md ruling, never assumed by this node.
 *
 * @returns The `punch` node kind.
 */
export function createPunchNode(): NodeKind<PunchParams, { video: 'video' }> {
  return {
    kind: 'punch',
    version: PUNCH_NODE_VERSION,
    params: PunchParamsSchema,
    inputs: { video: 'video', headTrack: 'json', timeline: 'timeline' },
    outputs: { video: 'video' },
    // Contract (fix round): the compiler declares punch video,
    // headTrack and the measured timeline in, video out at 2048 MB
    // with one 4K decoder, emits the declared-shot blueprint, and
    // wires the dummy head-track external asset the run supplies.
    // headTrack is always wired - the real track when a shot anchors
    // on the head, otherwise the dummy json asset that execute never
    // reads - because core buildPlan and the executor require every
    // declared input (an unwired centre punch is refused with
    // CR-E4203 at plan time). Direct callers that wire no timeline
    // keep the params `shots` fallback, as audio-chain does.
    resources: { heavy: true, memoryMb: PUNCH_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<PunchParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw punchFailure(
          'CR-E2001',
          'The punch node has no video input.',
          'Connect a video asset to the video input of the punch node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // Measured spans win over the declared tiling (finding 6): a
      // wired timeline recomputes the shots from measured edges;
      // without one, direct callers keep the params `shots` fallback.
      const earlyRate: Rate = ctx.params.rate ?? ctx.rate;
      const timelineInput = ctx.inputs.timeline;
      const effectiveParams: PunchParams =
        timelineInput === undefined
          ? ctx.params
          : {
              ...ctx.params,
              shots: derivePunchShotsFromTimeline(
                await readMeasuredTimeline(timelineInput.path),
                ctx.params.declaredShots ?? [],
                earlyRate,
              ),
            };
      // A head anchor without a wired track can never resolve; refuse
      // before probing so the wiring error names the missing port.
      const needsHeadTrack = (effectiveParams.shots ?? []).some((shot) => shot.anchor === 'head');
      const headTrackInput = ctx.inputs.headTrack;
      if (needsHeadTrack && headTrackInput === undefined) {
        throw punchFailure(
          'CR-E2001',
          'The punch node has a head anchor but no head track input.',
          'Connect a head track json asset to the headTrack input of the punch node, or use the centre or a manual anchor.',
          { reason: 'missing-input', input: 'headTrack' },
        );
      }

      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.video === null || probe.frameRate === null) {
        throw punchFailure(
          'CR-E3002',
          `Media file has no usable video stream to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The builder trims by frame number and copies the audio
      // untouched, and the trailing `fps` stamps the timeline rate, so
      // a video probed at any other rate would be silently retimed and
      // its audio desynced. Cross-multiplication compares speeds, so
      // an unreduced spelling such as 60/2 still matches 30/1.
      if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
        throw punchFailure(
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
        throw punchFailure(
          'CR-E3002',
          `Media file has no frames to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const sourceSize = displayedSize(probe.width, probe.height, probe.rotation);
      // Displayed SAR for the output-aspect crop (finding 6): a
      // quarter-turn display swaps the coded sides, so it also swaps
      // the SAR squares. Unknown SAR reads as square pixels.
      const probedSar = probe.video.sampleAspectRatio ?? undefined;
      const displayRotation = ((probe.rotation % 360) + 360) % 360;
      const sourceSar =
        probedSar === undefined
          ? undefined
          : displayRotation === 90 || displayRotation === 270
            ? { num: probedSar.den, den: probedSar.num }
            : probedSar;
      if (sourceSize === null) {
        throw punchFailure(
          'CR-E3002',
          `Media file reports no picture size to punch: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }

      // The head track is read only when a shot anchors on it: an
      // unused track file must not fail an ordinary centre punch.
      const headTrack =
        needsHeadTrack && headTrackInput !== undefined
          ? await readHeadTrack(headTrackInput.path)
          : undefined;

      // The node contract: outputs are written under `ctx.tmpDir` by
      // the temp sibling and only renamed into place once verified.
      const outputPath = join(ctx.tmpDir, 'punch.mp4');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = buildPunchArgs({
          inputPath: video.path,
          outputPath: tempPath,
          params: effectiveParams,
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          frameCount: probe.durationFrames,
          frameRate: rate,
          hasAudio: probe.audio !== null,
          inputWidth: probe.width,
          inputHeight: probe.height,
          ...(headTrack === undefined ? {} : { headTrack }),
          ...(sourceSar === undefined ? {} : { sourceSar }),
        });
        await run('ffmpeg', argv, { memoryMb: PUNCH_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertPunchOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          expectedWidth: ctx.params.outputWidth,
          expectedHeight: ctx.params.outputHeight,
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
            message: `Could not write the punch output file: ${outputPath}.`,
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
            message: `Could not read the finished punch output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Punched ${video.path} in ${String(effectiveParams.shots?.length ?? 0)} shot(s) at ${String(ctx.params.outputWidth)}x${String(ctx.params.outputHeight)}.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'punch',
            kind: 'punch',
            kindVersion: PUNCH_NODE_VERSION,
            inputs: [
              video.key,
              ...(needsHeadTrack && headTrackInput !== undefined ? [headTrackInput.key] : []),
              ...(timelineInput === undefined ? [] : [timelineInput.key]),
            ],
          },
        },
      };
    },
  };
}

/**
 * The `punch` node kind: the shared instance planners and executors
 * register.
 */
export const punchNode: NodeKind<PunchParams, { video: 'video' }> = createPunchNode();
