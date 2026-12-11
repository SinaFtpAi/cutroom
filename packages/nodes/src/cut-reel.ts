import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { probeMedia, run } from '@cutroom/media';
import { z } from 'zod';

import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `cut-reel` node kind (pulled forward from task P4.03 by the
 * P3.09 fix round, finding 1): assembles the measured cut-plan
 * timeline into one cut video. Each measured clip is trimmed by
 * frame from its own source file (the timeline clip's `sourcePath`,
 * written by cut-plan), scaled to the first clip's canvas, stamped
 * at the timeline rate, and concatenated in
 * timeline order with its audio trimmed to the same span. The
 * output is a near-lossless intermediate: punch reframes it
 * per shot and the final encode replaces it, so the assembly encode
 * never decides delivery quality. Gaps and mixed audio presence
 * refuse `CR-E3003` instead of fabricating black or silent frames
 * the cut plan never measured.
 */

/**
 * Memory cap for one cut-reel run, in megabytes: one 4K decoder
 * (held via `decoders4k: 1`) plus the trim and concat branches.
 */
export const CUT_REEL_MEMORY_MB = 1024;

/**
 * x264 CRF of the assembly output: an intermediate punch re-encodes,
 * so it stays near-lossless at the punch intermediate level (12),
 * never at a delivery CRF.
 */
const CUT_REEL_VIDEO_CRF = 12;

/** Version of this node kind; bumped when its output can change. */
const CUT_REEL_NODE_VERSION = '1' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `cut-reel` node kind: the timeline rate, the segment
 * ids the compiler planned (the measured timeline is authoritative),
 * and per-source hashes run wiring stamps so the cache key sees
 * every source's bytes (fix round, finding 7 twin).
 */
export const CutReelParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  segments: z.array(z.string().min(1)).optional(),
  sourceHashes: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
});

/**
 * Parsed params of the `cut-reel` node kind.
 */
export type CutReelParams = z.infer<typeof CutReelParamsSchema>;

/**
 * One clip to assemble: a source file span in frames (end exclusive).
 */
export interface CutReelClip {
  /** Source file the clip is trimmed from. */
  sourcePath: string;
  /** First source frame of the clip. */
  startFrame: number;
  /** End source frame of the clip (exclusive). */
  endFrame: number;
}

/**
 * Options for {@link buildCutReelArgs}.
 */
export interface BuildCutReelArgsOptions {
  /** Clips to assemble, in timeline order. */
  clips: readonly CutReelClip[];
  /** Canvas width every clip scales to, in pixels. */
  canvasWidth: number;
  /** Canvas height every clip scales to, in pixels. */
  canvasHeight: number;
  /** Timeline rate the output is stamped at. */
  rate: Rate;
  /** True when every clip source carries audio to trim along. */
  hasAudio: boolean;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
}

/**
 * Builds a registered error for one cut-reel failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function cutReelFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Formats a frame count as seconds for an ffmpeg trim value at
 * microsecond precision, the frame count converted through the rate
 * so the audio trim lands on the same instant as the video trim.
 *
 * @param frame - Frame count to format.
 * @param rate - Timeline rate.
 * @returns The seconds text.
 */
function secondsText(frame: number, rate: Rate): string {
  return frameToSeconds(toFrame(frame), rate).toFixed(6);
}

/**
 * Builds the ffmpeg arguments assembling the clips: one input per
 * distinct source file, a frame-trimmed branch per clip scaled to
 * the canvas when its source size differs, then one concat. Pure
 * string building over probed dimensions, so the graph shape is
 * testable without spawning ffmpeg.
 *
 * @param options - Clips, canvas, rate, audio flag and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelArgs(options: BuildCutReelArgsOptions): string[] {
  const inputIndexByPath = new Map<string, number>();
  for (const clip of options.clips) {
    if (!inputIndexByPath.has(clip.sourcePath)) {
      inputIndexByPath.set(clip.sourcePath, inputIndexByPath.size);
    }
  }
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
  ];
  for (const sourcePath of inputIndexByPath.keys()) {
    args.push('-i', sourcePath);
  }
  const rateText = `${String(options.rate.num)}/${String(options.rate.den)}`;
  const branches: string[] = [];
  const videoLabels: string[] = [];
  options.clips.forEach((clip, clipIndex) => {
    const inputIndex = inputIndexByPath.get(clip.sourcePath) ?? 0;
    const videoLabel = `v${String(clipIndex)}`;
    const audioLabel = `a${String(clipIndex)}`;
    branches.push(
      `[${String(inputIndex)}:v]trim=start_frame=${String(clip.startFrame)}:end_frame=${String(clip.endFrame)},setpts=PTS-STARTPTS,scale=${String(options.canvasWidth)}:${String(options.canvasHeight)}:flags=lanczos,setsar=1,fps=${rateText}[${videoLabel}]`,
    );
    videoLabels.push(`[${videoLabel}]`);
    if (options.hasAudio) {
      branches.push(
        `[${String(inputIndex)}:a]atrim=start=${secondsText(clip.startFrame, options.rate)}:end=${secondsText(clip.endFrame, options.rate)},asetpts=PTS-STARTPTS[${audioLabel}]`,
      );
    }
  });
  if (options.clips.length === 1) {
    args.push('-filter_complex', branches.join(';'), '-map', '[v0]');
    if (options.hasAudio) {
      args.push('-map', '[a0]', '-c:a', 'aac');
    }
  } else if (options.hasAudio) {
    // Concat pads interleave per segment (video then audio), never
    // all videos followed by all audios.
    const interleavedLabels = options.clips
      .map((unused, clipIndex) => `[v${String(clipIndex)}][a${String(clipIndex)}]`)
      .join('');
    args.push(
      '-filter_complex',
      `${branches.join(';')};${interleavedLabels}concat=n=${String(options.clips.length)}:v=1:a=1[vout][aout]`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-c:a',
      'aac',
    );
  } else {
    args.push(
      '-filter_complex',
      `${branches.join(';')};${videoLabels.join('')}concat=n=${String(options.clips.length)}:v=1:a=0[vout]`,
      '-map',
      '[vout]',
      '-an',
    );
  }
  const totalFrames = options.clips.reduce(
    (total, clip) => total + (clip.endFrame - clip.startFrame),
    0,
  );
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CUT_REEL_VIDEO_CRF),
    '-frames:v',
    String(totalFrames),
    options.outputPath,
  );
  return args;
}

/**
 * Creates the `cut-reel` node kind.
 *
 * @returns The cut-reel node kind.
 */
export function createCutReelNode(): NodeKind<CutReelParams, { video: 'video' }> {
  return {
    kind: 'cut-reel',
    version: CUT_REEL_NODE_VERSION,
    params: CutReelParamsSchema,
    inputs: { timeline: 'timeline' },
    outputs: { video: 'video' },
    resources: { memoryMb: CUT_REEL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<CutReelParams>): Promise<Record<'video', Asset>> {
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw cutReelFailure(
          'CR-E2001',
          'The cut-reel node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the cut-reel node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw cutReelFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          { reason: 'timeline-rate-mismatch', timelineRate: timeline.rate, expectedRate: rate },
        );
      }
      const clips: CutReelClip[] = [];
      for (const span of timelineVideoSpans(timeline)) {
        if (span.sourceStartFrame === undefined || span.sourceEndFrame === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline carries a gap at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)}, which the cut reel cannot assemble.`,
            'Run the cut plan again so the measured timeline is one clip per segment with no gaps.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-gap',
            },
          );
        }
        if (span.sourcePath === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline clip "${span.name ?? ''}" carries no source file to trim from.`,
            'Wire the timeline the cut-plan node wrote, whose clips name their source files.',
            { segmentId: span.name ?? '', reason: 'timeline-missing-source-path' },
          );
        }
        clips.push({
          sourcePath: span.sourcePath,
          startFrame: span.sourceStartFrame,
          endFrame: span.sourceEndFrame,
        });
      }
      if (clips.length === 0) {
        throw cutReelFailure(
          'CR-E3003',
          'The measured timeline carries no clips to assemble.',
          'Wire the cut-plan timeline asset, which carries one clip per measured segment.',
          { reason: 'timeline-no-clips' },
        );
      }

      // Probe each distinct source once: the first clip's displayed
      // size is the canvas, every source must run at the timeline
      // rate, and audio presence must agree across sources.
      interface SourceFacts {
        width: number;
        height: number;
        hasAudio: boolean;
      }

      const factsByPath = new Map<string, SourceFacts>();
      for (const clip of clips) {
        if (factsByPath.has(clip.sourcePath)) {
          continue;
        }
        const probe = await probeMedia(clip.sourcePath, { signal: ctx.signal });
        for (const item of probe.findings) {
          ctx.findings.add(item);
        }
        const size = displayedSize(probe.width, probe.height, probe.rotation);
        if (probe.video === null || probe.frameRate === null || size === null) {
          throw cutReelFailure(
            'CR-E3002',
            `Media file has no usable video stream to cut from: ${clip.sourcePath}.`,
            'Check that the source file is a complete media file, or re-export it and try again.',
            { path: clip.sourcePath, reason: 'no-video-stream' },
          );
        }
        if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
          throw cutReelFailure(
            'CR-E3002',
            `Source frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${clip.sourcePath}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
            'Cut from sources at the preset frame rate, or set the preset rate to the source rate.',
            {
              path: clip.sourcePath,
              reason: 'frame-rate-mismatch',
              actualRate: probe.frameRate,
              expectedRate: rate,
            },
          );
        }
        factsByPath.set(clip.sourcePath, {
          width: size.width,
          height: size.height,
          hasAudio: probe.audio !== null,
        });
      }
      const firstClip = clips[0];
      const canvas = firstClip === undefined ? undefined : factsByPath.get(firstClip.sourcePath);
      const audioPresence = new Set([...factsByPath.values()].map((facts) => facts.hasAudio));
      if (canvas === undefined || audioPresence.size !== 1) {
        throw cutReelFailure(
          'CR-E3003',
          'Cut sources disagree on audio presence, so the reel cannot keep one audio stream.',
          'Trim sources that all carry audio, or all carry none, then run again.',
          { reason: 'mixed-audio-presence' },
        );
      }
      const hasAudio = canvas.hasAudio;
      const expectedFrames = clips.reduce(
        (total, clip) => total + (clip.endFrame - clip.startFrame),
        0,
      );

      const outputPath = join(ctx.tmpDir, 'cut-reel.mp4');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await run(
          'ffmpeg',
          buildCutReelArgs({
            clips,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
            rate,
            hasAudio,
            outputPath: tempPath,
          }),
          { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        if (Number(outputProbe.durationFrames) !== expectedFrames) {
          throw cutReelFailure(
            'CR-E3101',
            `Cut reel has ${String(Number(outputProbe.durationFrames))} frames, not the measured ${String(expectedFrames)}.`,
            'Check the source files against the measured timeline, then run again.',
            {
              expectedFrames,
              actualFrames: Number(outputProbe.durationFrames),
              reason: 'frame-count-mismatch',
            },
          );
        }
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the cut-reel output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }

      let hash: { sha256: string; bytes: number };
      try {
        hash = await hashFileSha256(outputPath);
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished cut-reel output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Assembled cut reel of ${String(clips.length)} clip(s), ${String(expectedFrames)} frames.`,
      );
      return {
        video: {
          key: hash.sha256,
          type: 'video',
          path: outputPath,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy: {
            node: 'cut-reel',
            kind: 'cut-reel',
            kindVersion: CUT_REEL_NODE_VERSION,
            inputs: [timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `cut-reel` node kind: the shared instance planners and
 * executors register.
 */
export const cutReelNode: NodeKind<CutReelParams, { video: 'video' }> = createCutReelNode();
