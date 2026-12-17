import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { z } from 'zod';

import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `chapters` node kind (task P14.01, feature F-140): embeds the
 * edit chapters in the finished video metadata by stream copy, so
 * the export carries chapter markers without a re-encode, and stamps
 * a JSON chapter list (with YouTube description timestamps) beside
 * it for the rough-cut station. Chapter times arrive as frames on
 * the output timeline; the first chapter must start at frame 0 and
 * starts must strictly increase, the two rules the platform imposes.
 * Like every node, outputs are written under `ctx.tmpDir` by temp
 * sibling rename, so a failure leaves nothing half-written (C4).
 */

/**
 * Memory cap for one chapters run, in megabytes: a stream copy only
 * remuxes packets, so it stays far below an encode cap (C9).
 */
export const CHAPTERS_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const CHAPTERS_NODE_VERSION = '1' as const;

/**
 * One chapter param: a title and its start on the output timeline in
 * frames. The end is the next chapter start (or the video end for the
 * last chapter), so params never carry a redundant end to disagree.
 */
export const ChapterParamsSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .describe('Chapter title shown on the rough cut and in the export metadata.'),
  startFrame: z
    .number()
    .int()
    .nonnegative()
    .describe('Chapter start on the output timeline, in frames; the first chapter starts at 0.'),
});

/**
 * Parsed chapter param type.
 */
export type ChapterParams = z.infer<typeof ChapterParamsSchema>;

/**
 * Params of the `chapters` node kind: the chapter list in timeline
 * order. At least one chapter is required, because an empty list
 * would embed nothing and silently drop the station list.
 */
export const ChaptersParamsSchema = z.strictObject({
  chapters: z
    .array(ChapterParamsSchema.describe('One chapter: title and start frame.'))
    .min(1)
    .describe('Chapters in output-timeline order; the first starts at frame 0.'),
});

/**
 * Parsed params of the `chapters` node kind.
 */
export type ChaptersParams = z.infer<typeof ChaptersParamsSchema>;

/**
 * Options for {@link buildChaptersArgs}.
 */
export interface BuildChaptersArgsOptions {
  /** Finished video file to copy streams from. */
  inputPath: string;
  /** ffmetadata chapters file built by {@link buildChaptersMetadata}. */
  metadataPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
}

/**
 * Builds a registered error for one chapters failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function chaptersFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Escapes one ffmetadata title value: backslash first, then the
 * separator characters `=`, `;` and `#`, then newlines, so a title
 * with punctuation stays one title instead of ending the chapter.
 *
 * @param title - Raw chapter title.
 * @returns The escaped ffmetadata value.
 */
function escapeMetadataTitle(title: string): string {
  return title
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/=/g, '\\=')
    .replace(/#/g, '\\#')
    .replace(/\n/g, '\\\n');
}

/**
 * Validates chapter bounds against the finished video: a non-empty
 * list, non-blank titles, a first chapter at frame 0, strictly
 * increasing starts, and every start inside the video. Shared by
 * the metadata builder, so pure tests and the node execute path
 * hold one rule.
 *
 * @param chapters - Chapter params in timeline order.
 * @param durationFrames - Probed frame count of the finished video.
 * @throws {CutwrightError} CR-E3003 on any broken bound.
 */
function assertValidChapterBounds(
  chapters: readonly ChapterParams[],
  durationFrames: number,
): void {
  if (chapters.length === 0) {
    throw chaptersFailure(
      'CR-E3003',
      'The chapters node needs at least one chapter.',
      'Add a chapter starting at frame 0 to the chapters list.',
      { chapterCount: 0 },
    );
  }
  let previousStartFrame = -1;
  chapters.forEach((chapter, index) => {
    if (chapter.title.trim().length === 0) {
      throw chaptersFailure(
        'CR-E3003',
        `Chapter ${String(index + 1)} has a blank title.`,
        'Give every chapter a title.',
        { chapterIndex: index },
      );
    }
    if (index === 0 && chapter.startFrame !== 0) {
      throw chaptersFailure(
        'CR-E3003',
        `The first chapter must start at frame 0; got frame ${String(chapter.startFrame)}.`,
        'Set the first chapter startFrame to 0.',
        { chapterIndex: index, startFrame: chapter.startFrame },
      );
    }
    if (chapter.startFrame <= previousStartFrame) {
      throw chaptersFailure(
        'CR-E3003',
        'Chapter starts must strictly increase along the timeline.',
        'Order the chapters by startFrame and give each start its own frame.',
        { chapterIndex: index, startFrame: chapter.startFrame },
      );
    }
    if (chapter.startFrame >= durationFrames) {
      throw chaptersFailure(
        'CR-E3003',
        `Chapter "${chapter.title}" starts at frame ${String(chapter.startFrame)}, which is not inside the video of ${String(durationFrames)} frames.`,
        'Move the chapter start inside the video, before its last frame.',
        { chapterIndex: index, startFrame: chapter.startFrame, durationFrames },
      );
    }
    previousStartFrame = chapter.startFrame;
  });
}

/**
 * Builds the ffmetadata text embedding the chapters: millisecond
 * bounds (each chapter ends where the next begins, the last at the
 * video end) under the `1/1000` timebase, with titles escaped for
 * the format.
 *
 * @param chapters - Chapter params in timeline order.
 * @param durationFrames - Probed frame count of the finished video.
 * @param frameRate - Timeline rate the frames belong to.
 * @returns The ffmetadata document text.
 * @throws {CutwrightError} CR-E3003 on a broken chapter bound.
 */
export function buildChaptersMetadata(
  chapters: readonly ChapterParams[],
  durationFrames: Frame,
  frameRate: Rate,
): string {
  assertValidChapterBounds(chapters, Number(durationFrames));
  const lines = [';FFMETADATA1'];
  chapters.forEach((chapter, index) => {
    const next = chapters[index + 1];
    const endFrame = next === undefined ? Number(durationFrames) : next.startFrame;
    const startMs = Math.round(frameToSeconds(toFrame(chapter.startFrame), frameRate) * 1000);
    const endMs = Math.round(frameToSeconds(toFrame(endFrame), frameRate) * 1000);
    lines.push(
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${String(startMs)}`,
      `END=${String(endMs)}`,
      `title=${escapeMetadataTitle(chapter.title)}`,
    );
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Formats one chapter start as a YouTube description timestamp:
 * `M:SS` under an hour, `H:MM:SS` at or past an hour, always with
 * Latin digits because the platform parses that spelling.
 *
 * @param startFrame - Chapter start in frames.
 * @param frameRate - Timeline rate the frame belongs to.
 * @returns The timestamp text.
 */
export function formatChapterTimestamp(startFrame: Frame, frameRate: Rate): string {
  const totalSeconds = Math.floor(frameToSeconds(startFrame, frameRate));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const padTwo = (value: number): string => String(value).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours)}:${padTwo(minutes)}:${padTwo(seconds)}`;
  }
  return `${String(Math.floor(totalSeconds / 60))}:${padTwo(seconds)}`;
}

/**
 * Builds ffmpeg arguments for the chapter remux, without the
 * `ffmpeg` executable: streams are copied (no decode, no re-encode,
 * so the picture is bit-identical), and global metadata plus
 * chapters come from the ffmetadata input instead of the source,
 * which also drops any source metadata the finished video carried.
 *
 * @param options - Video input, metadata file and output path.
 * @returns ffmpeg arguments in spawn order.
 */
export function buildChaptersArgs(options: BuildChaptersArgsOptions): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-i',
    options.metadataPath,
    '-map',
    '0',
    '-map_metadata',
    '1',
    '-map_chapters',
    '1',
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    options.outputPath,
  ];
}

/**
 * Options for {@link assertChaptersOutput}.
 */
export interface AssertChaptersOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the chapters were embedded into, named in a failure. */
  sourcePath: string;
  /** Exact frame count the source held (a stream copy must keep it). */
  expectedFrameCount: number;
  /** Probe result of the finished chaptered file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a chaptered copy kept the source frame count, throwing
 * CR-E3101 on any mismatch. A stream copy cannot change frame
 * counts, so a mismatch means the remux truncated the file; the
 * guard is exported as the test seam the same way the proxy guard
 * is.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutwrightError} CR-E3101 when the frame count disagrees.
 */
export function assertChaptersOutput(options: AssertChaptersOutputOptions): void {
  const actualFrameCount = Number(options.outputProbe.durationFrames);
  if (actualFrameCount !== options.expectedFrameCount) {
    throw chaptersFailure(
      'CR-E3101',
      `Chaptered video frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrameCount)}.`,
      'Re-run the chapters node so the video is copied into the chaptered file again in full.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount,
      },
    );
  }
}

/**
 * The JSON chapter list stamped beside the video: bounds in frames
 * and seconds plus the description timestamp, so the rough-cut
 * station and a human pasting into the video description read the
 * same numbers the metadata carries.
 *
 * @param chapters - Chapter params in timeline order.
 * @param durationFrames - Probed frame count of the finished video.
 * @param frameRate - Timeline rate the frames belong to.
 * @returns The JSON-ready chapter list value.
 */
function chaptersJsonValue(
  chapters: readonly ChapterParams[],
  durationFrames: Frame,
  frameRate: Rate,
): Record<string, unknown> {
  return {
    rate: { num: frameRate.num, den: frameRate.den },
    durationFrames: Number(durationFrames),
    chapters: chapters.map((chapter, index) => {
      const next = chapters[index + 1];
      const endFrame = next === undefined ? Number(durationFrames) : next.startFrame;
      return {
        title: chapter.title,
        startFrame: chapter.startFrame,
        endFrame,
        startSeconds: frameToSeconds(toFrame(chapter.startFrame), frameRate),
        endSeconds: frameToSeconds(toFrame(endFrame), frameRate),
        timestamp: formatChapterTimestamp(toFrame(chapter.startFrame), frameRate),
      };
    }),
  };
}

/**
 * Creates the `chapters` node kind.
 *
 * @returns The `chapters` node kind.
 */
export function createChaptersNode(): NodeKind<
  ChaptersParams,
  { video: 'video'; chapters: 'json' }
> {
  return {
    kind: 'chapters',
    version: CHAPTERS_NODE_VERSION,
    params: ChaptersParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video', chapters: 'json' },
    resources: { memoryMb: CHAPTERS_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<ChaptersParams>): Promise<Record<'video' | 'chapters', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw chaptersFailure(
          'CR-E2001',
          'The chapters node has no video input.',
          'Connect the finished video asset to the video input of the chapters node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw chaptersFailure(
          'CR-E3002',
          `Media file has no usable video stream to chapter: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      if (probe.durationFrames < 1) {
        throw chaptersFailure(
          'CR-E3002',
          `Media file has no frames to chapter: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const frameRate = probe.frameRate;
      const expectedFrameCount = Number(probe.durationFrames);
      // The node contract: outputs are written under `ctx.tmpDir` and
      // those paths returned; the executor publishes them into the
      // store atomically on success.
      const outputPath = join(ctx.tmpDir, 'video.mp4');
      const chaptersPath = join(ctx.tmpDir, 'chapters.json');
      const metadataPath = join(ctx.tmpDir, 'chapters.txt');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const metadata = buildChaptersMetadata(
          ctx.params.chapters,
          probe.durationFrames,
          frameRate,
        );
        await writeFile(metadataPath, metadata, 'utf8');
        const argv = buildChaptersArgs({
          inputPath: video.path,
          metadataPath,
          outputPath: tempPath,
        });
        await run('ffmpeg', argv, { memoryMb: CHAPTERS_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertChaptersOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir`.
        await rename(tempPath, outputPath);
        await writeFile(
          chaptersPath,
          `${JSON.stringify(chaptersJsonValue(ctx.params.chapters, probe.durationFrames, frameRate), null, 2)}\n`,
          'utf8',
        );
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        await rm(chaptersPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the chaptered output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let videoHash: { sha256: string; bytes: number };
      let chaptersHash: { sha256: string; bytes: number };
      try {
        videoHash = await hashFileSha256(outputPath);
        chaptersHash = await hashFileSha256(chaptersPath);
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished chaptered output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(`Embedded ${String(ctx.params.chapters.length)} chapters into ${outputPath}.`);
      const producedBy = {
        node: 'chapters',
        kind: 'chapters',
        kindVersion: CHAPTERS_NODE_VERSION,
        inputs: [video.key],
      };
      return {
        video: {
          key: videoHash.sha256,
          type: 'video',
          path: outputPath,
          sha256: videoHash.sha256,
          bytes: videoHash.bytes,
          producedBy,
        },
        chapters: {
          key: chaptersHash.sha256,
          type: 'json',
          path: chaptersPath,
          sha256: chaptersHash.sha256,
          bytes: chaptersHash.bytes,
          producedBy,
        },
      };
    },
  };
}

/**
 * The `chapters` node kind: the shared instance planners and
 * executors register.
 */
export const chaptersNode: NodeKind<ChaptersParams, { video: 'video'; chapters: 'json' }> =
  createChaptersNode();
