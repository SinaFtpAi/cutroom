import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, PortType, Rate } from '@cutroom/core';
import {
  asetpts,
  atrim,
  concat,
  isFourKInput,
  probeMedia,
  run,
  setptsForRate,
} from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `ingest` node kind (task P2.12): the first step of every edit. It
 * probes every part of one declared source, joins multi-part sources
 * into one metadata-stripped video file, and writes `sources.json`
 * recording, per source, its frames, rate, rotation, colour, HDR/log
 * detection and each part's own probe record. Like every node, it
 * writes its outputs under `ctx.tmpDir` and returns those paths; the
 * executor publishes them into the store on success.
 *
 * Join rules, from the Studio lessons this node encodes:
 * - A single-part source is remuxed by stream copy with all metadata
 *   stripped. Copying is lossless and frame-exact, and it is the way
 *   Studio itself joined reel 15's camera files into `R15.MOV`.
 * - A multi-part source is decoded and joined through the `concat`
 *   filter with every part re-timed by `setpts=N/(FPS*TB)`
 *   ({@link setptsForRate}), never by raw concat: a stream-copy concat
 *   of per-take parts once carried uneven timestamps at the joins and
 *   the matte stage resampled it into 13 extra frames (the 13-frame
 *   matte lesson). Re-timing at the timeline rate keeps the joined
 *   frame count exactly the sum of the parts, which this node verifies
 *   by probing its output before anything is renamed into place.
 * - Each part's audio is trimmed or padded to that part's
 *   frame-derived video duration before the concat (R5b P2 finding
 *   7), so a longer audio tail cannot move the next concat boundary;
 *   the joined audio duration is verified against the joined picture
 *   duration the same way.
 *
 * The joined encode is libx264 CRF 12 (the `master` preset quality of
 * `@cutroom/media`) at the `veryfast` preset: measured on this machine,
 * a 4K input under the `-threads 2` machine rule encodes at about
 * 4 frames/s at x264's default medium preset but about 14 frames/s at
 * veryfast, and CRF 12 keeps the picture at master quality either way.
 *
 * Runs long because this one `execute` owns probe, join, verify and
 * the atomic two-file write (video plus `sources.json`); splitting it
 * would only move the temp-file bookkeeping between helpers.
 */

/**
 * Memory cap for one ingest run, in megabytes. Decoding and encoding
 * one 4K stream at a time under the `-threads 2` rule (constitution
 * C9) must fit inside it; 4 GiB covers the HEVC decoder and the x264
 * encoder working set with headroom on the run computer.
 */
export const INGEST_MEMORY_MB = 4096;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const INGEST_NODE_VERSION = '2' as const;

/**
 * A rational frame rate at a params/file boundary, as the compiler's
 * ingest params carry it (`{ num: 30, den: 1 }`).
 */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `ingest` node kind. The compiler emits one ingest node
 * per declared source with `{ sourceId, path, rate }` (see
 * `packages/core/src/compile.ts`); `parts` is the same source declared
 * as several camera files that belong together (reel 15's two files),
 * listed in join order, and then wins over `path` and the input asset.
 * With neither, the single `source` input asset is the source file.
 */
export const IngestParamsSchema = z.strictObject({
  sourceId: z.string().min(1).default('A'),
  path: z.string().min(1).optional(),
  parts: z.array(z.string().min(1)).min(1).optional(),
  rate: RateSchema.optional(),
});

/**
 * Parsed params of the `ingest` node kind.
 */
export type IngestParams = z.infer<typeof IngestParamsSchema>;

/**
 * Colour tags of one probed part, as `ffprobe` names them; null where
 * ffprobe reported none.
 */
export const IngestColorSchema = z.strictObject({
  primaries: z.string().nullable(),
  transfer: z.string().nullable(),
  space: z.string().nullable(),
  range: z.string().nullable(),
});

/**
 * Parsed colour tags of one probed part.
 */
export type IngestColor = z.infer<typeof IngestColorSchema>;

/**
 * The probe record of one part file inside `sources.json`.
 */
export const IngestPartRecordSchema = z.strictObject({
  path: z.string(),
  frames: z.number().int().nonnegative(),
  rate: RateSchema.nullable(),
  rotation: z.number(),
  color: IngestColorSchema,
  hdr: z.enum(['none', 'hlg', 'pq']),
  appleLog: z.enum(['apple-log', 'not-apple-log', 'unknown']),
});

/**
 * Parsed probe record of one part file.
 */
export type IngestPartRecord = z.infer<typeof IngestPartRecordSchema>;

/**
 * The `sources.json` record of one ingested source: the joined totals
 * its downstream nodes plan against, plus every part's own record.
 */
export const IngestSourceRecordSchema = z.strictObject({
  id: z.string(),
  path: z.string(),
  frames: z.number().int().nonnegative(),
  rate: RateSchema,
  rotation: z.number(),
  color: IngestColorSchema,
  hdr: z.enum(['none', 'hlg', 'pq']),
  appleLog: z.enum(['apple-log', 'not-apple-log', 'unknown']),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  parts: z.array(IngestPartRecordSchema),
});

/**
 * Parsed `sources.json` record of one ingested source.
 */
export type IngestSourceRecord = z.infer<typeof IngestSourceRecordSchema>;

/**
 * The `sources.json` document written by this node: versioned, with
 * one record per source this ingest execution handled.
 */
export const SourcesFileSchema = z.strictObject({
  version: z.literal(1),
  sources: z.array(IngestSourceRecordSchema),
});

/**
 * Parsed `sources.json` document.
 */
export type SourcesFile = z.infer<typeof SourcesFileSchema>;

/**
 * Options for {@link buildIngestCopyArgs}.
 */
export interface BuildIngestCopyArgsOptions {
  /** Single source file to remux. */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** True when the source carries an audio stream to keep. */
  hasAudio: boolean;
}

/**
 * Options for {@link buildIngestConcatArgs}.
 */
export interface BuildIngestConcatArgsOptions {
  /** Ordered part files that together are the one source. */
  partPaths: readonly string[];
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Exact joined frame count the output must contain (sum of parts). */
  frameCount: Frame;
  /** Timeline rate every part is re-timed to with `setpts`. */
  rate: Rate;
  /** True when every part carries an audio stream to join. */
  hasAudio: boolean;
  /**
   * Frame count per part, in join order. When given (and audio is
   * joined) each part's audio is trimmed or padded to its
   * frame-derived duration at `rate` before the concat (finding 7).
   */
  partFrameCounts?: readonly number[] | undefined;
  /** Encoder/decoder thread cap for 4K inputs (2), or null when uncapped. */
  threads: number | null;
}

/**
 * Builds a registered error for one ingest failure.
 *
 * @param code - Registered finding code, such as `CR-E3001`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function ingestFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Builds the CR-E3101 error for a joined frame count that is not the
 * sum of its parts.
 *
 * @param outputPath - Output path the count was expected at.
 * @param expectedFrames - Sum of the part frame counts.
 * @param actualFrames - Frame count probed from the joined output.
 * @returns The error to throw.
 */
function frameCountMismatch(
  outputPath: string,
  expectedFrames: number,
  actualFrames: number,
): CutroomError {
  return ingestFailure(
    'CR-E3101',
    `Joined frame count mismatch for ${outputPath}: expected ${String(expectedFrames)} frames (the sum of its parts), got ${String(actualFrames)}.`,
    'Re-run ingest so the parts are re-timed and joined again at the timeline rate.',
    { outputPath, expectedFrameCount: expectedFrames, actualFrameCount: actualFrames },
  );
}

/**
 * Asserts a joined output holds exactly the sum of its parts' frames,
 * throwing CR-E3101 when it does not. Exported as the test seam for
 * the post-encode mismatch guard `execute` runs before publishing:
 * a normal encode cannot disagree, so tests drive this guard
 * directly while `execute` calls it on the probed output.
 *
 * @param outputPath - Output path named in the failure.
 * @param expectedFrames - Sum of the part frame counts.
 * @param actualFrames - Frame count probed from the joined output.
 * @throws {CutroomError} CR-E3101 when the counts disagree.
 */
export function assertJoinedFrameCount(
  outputPath: string,
  expectedFrames: number,
  actualFrames: number,
): void {
  if (actualFrames !== expectedFrames) {
    throw frameCountMismatch(outputPath, expectedFrames, actualFrames);
  }
}

/**
 * Asserts a joined output's audio duration matches its picture
 * duration within tolerance, throwing CR-E3101 when it does not or
 * cannot be measured. Exported as the test seam for the guard
 * `execute` runs on the probed output (finding 7): a correctly
 * trimmed/padded join lands within a frame of the picture, while an
 * unconstrained audio tail shifts every later concat boundary.
 *
 * @param outputPath - Output path named in the failure.
 * @param expectedSeconds - Joined picture duration in seconds.
 * @param actualSeconds - Joined audio duration in seconds, or null.
 * @param toleranceSeconds - Largest allowed absolute difference.
 * @throws {CutroomError} CR-E3101 when the durations disagree.
 */
export function assertJoinedAudioDuration(
  outputPath: string,
  expectedSeconds: number,
  actualSeconds: number | null,
  toleranceSeconds: number,
): void {
  if (actualSeconds !== null && Math.abs(actualSeconds - expectedSeconds) <= toleranceSeconds) {
    return;
  }
  throw ingestFailure(
    'CR-E3101',
    `Joined audio duration mismatch for ${outputPath}: expected ${expectedSeconds.toFixed(DURATION_DECIMALS)} seconds (the joined picture duration), got ${actualSeconds === null ? 'none measurable' : `${actualSeconds.toFixed(DURATION_DECIMALS)} seconds`}.`,
    'Re-run ingest so each part audio is trimmed or padded to its part picture duration before the join.',
    {
      outputPath,
      expectedDurationSeconds: expectedSeconds,
      actualDurationSeconds: actualSeconds,
      toleranceSeconds,
    },
  );
}

/**
 * Builds ffmpeg arguments for the single-part ingest remux: stream
 * copy of the first video (and audio) stream with every metadata tag
 * and chapter stripped, so camera GPS location and take identifiers
 * never reach a downstream node. Copying preserves packets exactly,
 * which the caller verifies by probing the result.
 *
 * @param options - Input, output and probed stream presence.
 * @returns ffmpeg arguments in spawn order.
 */
export function buildIngestCopyArgs(options: BuildIngestCopyArgsOptions): string[] {
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', options.inputPath];
  args.push('-map', '0:v:0');
  if (options.hasAudio) {
    args.push('-map', '0:a:0');
  }
  args.push('-c', 'copy');
  args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1');
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push('-map_chapters', '-1', options.outputPath);
  return args;
}

/**
 * Builds ffmpeg arguments for joining the parts of one source through
 * a re-timed `concat` filtergraph: each part's video is re-timed with
 * `setpts=N/(FPS*TB)` at the timeline rate and its audio rebased with
 * `asetpts=PTS-STARTPTS` and, when `partFrameCounts` is given, trimmed
 * or padded to the part's frame-derived duration, so the join lands frame-exactly whatever
 * timestamps the camera files carried. The encode passes both
 * `-frames:v N` and the matching `-t` for the summed part count, and
 * strips all source metadata. A `threads` cap of 2 (the 4K machine
 * rule) is applied on both the decode inputs and the encoder.
 *
 * @param options - Parts, output, summed frame count, rate, audio and threads.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for an empty part list or a malformed
 *   rate (from the filter builders); CR-E3101 for a zero frame count;
 *   CR-E1001 for an invalid frame or rate (from the time conversion).
 */
export function buildIngestConcatArgs(options: BuildIngestConcatArgsOptions): string[] {
  if (options.partPaths.length === 0) {
    throw ingestFailure(
      'CR-E3003',
      'Ingest concat needs at least one part file.',
      'Declare at least one part file for the source being joined.',
      { reason: 'no-parts' },
    );
  }
  if (options.frameCount < 1) {
    throw ingestFailure(
      'CR-E3101',
      `Joined ingest needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the parts again so the joined frame count is the sum of their frames.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const durationSeconds = frameToSeconds(options.frameCount, options.rate);
  if (
    options.partFrameCounts !== undefined &&
    options.partFrameCounts.length !== options.partPaths.length
  ) {
    throw ingestFailure(
      'CR-E3003',
      `Ingest concat needs one frame count per part; got ${String(options.partFrameCounts.length)} counts for ${String(options.partPaths.length)} parts.`,
      'Pass the probed frame count of every part, in join order.',
      { reason: 'part-frame-counts-length' },
    );
  }
  const videoRetiming = setptsForRate(options.rate);
  const chains: string[] = [];
  options.partPaths.forEach((_partPath, index) => {
    chains.push(`[${String(index)}:v]${videoRetiming}[v${String(index)}]`);
    if (options.hasAudio) {
      const partFrameCount = options.partFrameCounts?.[index];
      if (partFrameCount === undefined) {
        chains.push(`[${String(index)}:a]${asetpts('PTS-STARTPTS')}[a${String(index)}]`);
      } else {
        // Bound each part's audio to its picture duration (finding 7):
        // `atrim` cuts a longer tail, `apad=whole_dur` silences a
        // shorter one, so every concat segment starts where the
        // picture says it does.
        if (!Number.isInteger(partFrameCount) || partFrameCount < 1) {
          throw ingestFailure(
            'CR-E3003',
            `Ingest concat part ${String(index)} needs a frame count of at least 1, got ${String(partFrameCount)}.`,
            'Pass the probed frame count of every part, in join order.',
            { reason: 'part-frame-counts-value', partIndex: index },
          );
        }
        const partDurationSeconds = frameToSeconds(toFrame(partFrameCount), options.rate);
        const partDurationText = partDurationSeconds.toFixed(DURATION_DECIMALS);
        chains.push(
          `[${String(index)}:a]${asetpts('PTS-STARTPTS')},${atrim({ endSeconds: partDurationSeconds })},apad=whole_dur=${partDurationText}[a${String(index)}]`,
        );
      }
    }
  });
  const concatInputs = options.partPaths
    .map((_partPath, index) =>
      options.hasAudio ? `[v${String(index)}][a${String(index)}]` : `[v${String(index)}]`,
    )
    .join('');
  chains.push(
    `${concatInputs}${concat({
      segments: options.partPaths.length,
      videoStreams: 1,
      audioStreams: options.hasAudio ? 1 : 0,
    })}[vout]${options.hasAudio ? '[aout]' : ''}`,
  );

  const gop = String(Math.max(1, Math.round(options.rate.num / options.rate.den)));
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const partPath of options.partPaths) {
    if (options.threads !== null) {
      args.push('-threads', String(options.threads));
    }
    args.push('-i', partPath);
  }
  args.push('-filter_complex', chains.join(';'));
  args.push('-map', '[vout]');
  if (options.hasAudio) {
    args.push('-map', '[aout]', '-c:a', 'pcm_s16le');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '12',
    '-preset',
    'veryfast',
    '-g',
    gop,
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
  );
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
  );
  if (options.threads !== null) {
    args.push('-threads', String(options.threads));
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Resolves the ordered part files of the one source this execution
 * ingests: an explicit `parts` declaration wins, then the compiler's
 * `path` param, then the `source` input asset.
 *
 * @param ctx - Node context carrying params and inputs.
 * @returns The part paths in join order.
 * @throws {CutroomError} CR-E2001 when no source file is given anywhere.
 */
function resolvePartPaths(ctx: NodeContext<IngestParams>): string[] {
  if (ctx.params.parts !== undefined && ctx.params.parts.length > 0) {
    return [...ctx.params.parts];
  }
  if (ctx.params.path !== undefined) {
    return [ctx.params.path];
  }
  const source = ctx.inputs.source;
  if (source !== undefined) {
    return [source.path];
  }
  throw ingestFailure(
    'CR-E2001',
    'The ingest node has no source file.',
    'Declare the source path in the edit, or connect a video asset to the source input of the ingest node.',
    { reason: 'missing-source' },
  );
}

/**
 * Probes one part and rejects media this source cannot be built from:
 * no video stream, no usable frame rate, or no frames at all.
 *
 * @param partPath - Part file to probe.
 * @param ctx - Node context for the signal and findings sink.
 * @returns The probe result.
 * @throws {CutroomError} Whatever probing throws (CR-E3001/CR-E3002);
 *   CR-E3002 when the part has no usable video.
 */
async function probePart(partPath: string, ctx: NodeContext<IngestParams>): Promise<MediaProbe> {
  const probe = await probeMedia(partPath, { signal: ctx.signal });
  for (const item of probe.findings) {
    ctx.findings.add(item);
  }
  if (probe.video === null) {
    throw ingestFailure(
      'CR-E3002',
      `Media file has no video stream: ${partPath}.`,
      'Check that the file is a complete camera media file, or re-export it and try again.',
      { path: partPath, reason: 'no-video-stream' },
    );
  }
  if (probe.frameRate === null) {
    throw ingestFailure(
      'CR-E3002',
      `Media file has no usable frame rate: ${partPath}.`,
      'Check that the file is a complete camera media file, or re-export it and try again.',
      { path: partPath, reason: 'no-frame-rate' },
    );
  }
  if (probe.durationFrames < 1) {
    throw ingestFailure(
      'CR-E3002',
      `Media file has no frames: ${partPath}.`,
      'Check that the file is a complete camera media file, or re-export it and try again.',
      { path: partPath, reason: 'no-frames' },
    );
  }
  return probe;
}

/**
 * Whether two rational rates name the same speed, compared by
 * cross-multiplication so unreduced spellings (60/2) still match
 * their reduced form (30/1).
 *
 * @param first - First rate.
 * @param second - Second rate.
 * @returns True when both rates are the same speed.
 */
function ratesEqual(first: Rate, second: Rate): boolean {
  return first.num * second.den === second.num * first.den;
}

/**
 * Names a rational rate the way ffprobe spells it, for messages.
 *
 * @param rate - Rate to name.
 * @returns The `num/den` spelling.
 */
function formatRate(rate: Rate): string {
  return `${String(rate.num)}/${String(rate.den)}`;
}

/**
 * Checks that every part can be joined with the first: same frame
 * rate (and, when the caller declares an explicit output rate, that
 * rate too), same coded size, rotation and colour, and the same
 * audio shape (presence, sample rate, channels). The `concat`
 * filter needs one shape, and a silent mismatch would mean joined
 * pictures from two different cameras being treated as one
 * continuous take.
 *
 * @param probes - Probe result per part, in join order.
 * @param partPaths - Part path per probe, for messages.
 * @param explicitRate - Declared output rate (the params `rate`) a
 *   multi-part join must match, or undefined when none was declared.
 * @throws {CutroomError} CR-E3002 naming the first disagreement; a
 *   frame-rate disagreement names both rates.
 */
function assertPartsCompatible(
  probes: readonly MediaProbe[],
  partPaths: readonly string[],
  explicitRate?: Rate,
): void {
  const first = probes[0];
  const firstPath = partPaths[0];
  if (first === undefined || firstPath === undefined) {
    return;
  }
  const disagree = (partPath: string, what: string): CutroomError =>
    ingestFailure(
      'CR-E3002',
      `Source parts disagree on ${what}: ${firstPath} and ${partPath} cannot be one continuous source.`,
      'Declare only matching camera files as parts of one source, or declare them as separate sources.',
      { firstPart: firstPath, part: partPath, field: what },
    );
  const firstRate = first.frameRate;
  if (explicitRate !== undefined && firstRate !== null && !ratesEqual(firstRate, explicitRate)) {
    throw ingestFailure(
      'CR-E3002',
      `Source parts frame rate ${formatRate(firstRate)} fps (${firstPath}) does not match the declared output rate ${formatRate(explicitRate)} fps; the parts cannot be joined at that rate.`,
      'Declare an output rate matching the parts, or declare the parts as separate sources at their own rates.',
      {
        firstPart: firstPath,
        part: firstPath,
        field: 'frame rate',
        actualRate: firstRate,
        expectedRate: explicitRate,
      },
    );
  }
  for (let index = 1; index < probes.length; index += 1) {
    const probe = probes[index];
    const partPath = partPaths[index];
    if (probe === undefined || partPath === undefined) {
      continue;
    }
    const partRate = probe.frameRate;
    if (firstRate !== null && partRate !== null && !ratesEqual(firstRate, partRate)) {
      throw ingestFailure(
        'CR-E3002',
        `Source parts disagree on frame rate: ${firstPath} is ${formatRate(firstRate)} fps and ${partPath} is ${formatRate(partRate)} fps; they cannot be one continuous source.`,
        'Declare only matching camera files as parts of one source, or declare them as separate sources.',
        {
          firstPart: firstPath,
          part: partPath,
          field: 'frame rate',
          firstRate,
          partRate,
          expectedRate: firstRate,
          actualRate: partRate,
        },
      );
    }
    if (probe.width !== first.width || probe.height !== first.height) {
      throw disagree(partPath, 'picture size');
    }
    if (probe.rotation !== first.rotation) {
      throw disagree(partPath, 'rotation');
    }
    const probeColor = probe.color;
    const firstColor = first.color;
    if (
      probeColor?.primaries !== firstColor?.primaries ||
      probeColor?.transfer !== firstColor?.transfer ||
      probeColor?.space !== firstColor?.space ||
      probeColor?.range !== firstColor?.range
    ) {
      throw disagree(partPath, 'colour');
    }
    if ((probe.audio === null) !== (first.audio === null)) {
      throw disagree(partPath, 'audio presence');
    }
    if (
      probe.audio !== null &&
      first.audio !== null &&
      (probe.audio.sampleRate !== first.audio.sampleRate ||
        probe.audio.channels !== first.audio.channels)
    ) {
      throw disagree(partPath, 'audio sample rate or channels');
    }
  }
}

/**
 * Builds the `sources.json` part record for one probed part.
 *
 * @param partPath - Part file path, as declared.
 * @param probe - Probe result of that part.
 * @returns The part record.
 */
function partRecordOf(partPath: string, probe: MediaProbe): IngestPartRecord {
  const color = probe.color ?? { primaries: null, transfer: null, space: null, range: null };
  return {
    path: partPath,
    frames: Number(probe.durationFrames),
    rate: probe.frameRate,
    rotation: probe.rotation,
    color,
    hdr: probe.hdr,
    appleLog: probe.appleLog,
  };
}

/**
 * Hashes one finished output file by streaming it (camera files are
 * gigabytes; they must never sit in memory whole) and sizes it.
 *
 * @param path - Finished output file.
 * @param type - Port type the asset carries.
 * @param producedBy - Provenance stamp for the asset.
 * @param outputPathForError - Final path named in a failure (the output).
 * @returns The stamped asset.
 * @throws {CutroomError} CR-E4303 when the output cannot be read back.
 */
async function assetOfFile(
  path: string,
  type: PortType,
  producedBy: Asset['producedBy'],
  outputPathForError: string,
): Promise<Asset> {
  try {
    const { sha256, bytes } = await hashFileSha256(path);
    return { key: sha256, type, path, sha256, bytes, producedBy };
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the finished ingest output: ${outputPathForError}.`,
        hint: 'Check that the output directory exists, is writable and has enough free space.',
        location: { file: outputPathForError },
        data: { outputPath: outputPathForError },
      }),
      { cause: error },
    );
  }
}

/**
 * Creates the `ingest` node kind.
 *
 * @returns The `ingest` node kind.
 */
export function createIngestNode(): NodeKind<IngestParams, { video: 'video'; sources: 'json' }> {
  return {
    kind: 'ingest',
    version: INGEST_NODE_VERSION,
    params: IngestParamsSchema,
    inputs: { source: 'video' },
    outputs: { video: 'video', sources: 'json' },
    resources: { heavy: true, memoryMb: INGEST_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    /**
     * Hashes every file the params name, in join order, for the cache
     * key (R5b P2 finding 5): `parts` wins, then `path`, mirroring
     * {@link resolvePartPaths}; the input-asset case needs no extra
     * hash because the executor already hashes that port. Without
     * this, replacing a later part at the same path would reuse the
     * previous join.
     *
     * @param params - Raw spec params, parsed at this boundary. Input
     *   assets are not consulted: params-named files are the extras.
     * @returns One content hash per params-named part file, in order.
     */
    async cacheInputHashes(params: IngestParams): Promise<readonly string[]> {
      const parsed = IngestParamsSchema.parse(params);
      const namedPaths =
        parsed.parts !== undefined && parsed.parts.length > 0
          ? parsed.parts
          : parsed.path !== undefined
            ? [parsed.path]
            : [];
      const hashes: string[] = [];
      for (const namedPath of namedPaths) {
        hashes.push((await hashFileSha256(namedPath)).sha256);
      }
      return hashes;
    },
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this one
     * `execute` method, which must resolve the source, probe and join
     * its parts, verify the joined count, write both outputs atomically
     * and stamp two assets in one dispatch; splitting it would only move
     * the temp-file bookkeeping into helpers that still need the context.
     */
    async execute(ctx: NodeContext<IngestParams>): Promise<Record<'video' | 'sources', Asset>> {
      const partPaths = resolvePartPaths(ctx);
      const probes: MediaProbe[] = [];
      for (const partPath of partPaths) {
        probes.push(await probePart(partPath, ctx));
      }
      assertPartsCompatible(probes, partPaths, partPaths.length > 1 ? ctx.params.rate : undefined);

      const firstProbe = probes[0];
      if (firstProbe === undefined) {
        throw ingestFailure(
          'CR-E2001',
          'The ingest node has no source file.',
          'Declare the source path in the edit, or connect a video asset to the source input of the ingest node.',
          { reason: 'missing-source' },
        );
      }
      const hasAudio = firstProbe.audio !== null;
      const totalFrames = probes.reduce((sum, probe) => sum + Number(probe.durationFrames), 0);
      const isMultiPart = partPaths.length > 1;
      const outputRate: Rate = isMultiPart
        ? (ctx.params.rate ?? ctx.rate)
        : (firstProbe.frameRate ?? ctx.params.rate ?? ctx.rate);
      const extension = isMultiPart ? '.mov' : extname(partPaths[0] ?? '').toLowerCase() || '.mov';
      // The node contract: outputs are written under `ctx.tmpDir` and
      // those paths returned; the executor publishes them into the
      // store (`ctx.outDir`/`workDir`) atomically on success.
      const videoPath = join(ctx.tmpDir, `video${extension}`);
      const sourcesPath = join(ctx.tmpDir, 'sources.json');
      const tempVideoPath = tempSiblingPath(videoPath);
      const tempSourcesPath = tempSiblingPath(sourcesPath);

      const sourceRecord: IngestSourceRecord = {
        id: ctx.params.sourceId,
        // Deterministic logical name (C3): never a `ctx.tmpDir`/
        // `ctx.outDir` absolute path, which would differ across
        // workDirs and go stale once the executor publishes the file.
        path: `video${extension}`,
        frames: totalFrames,
        rate: outputRate,
        rotation: firstProbe.rotation,
        color: firstProbe.color ?? {
          primaries: null,
          transfer: null,
          space: null,
          range: null,
        },
        hdr: firstProbe.hdr,
        appleLog: firstProbe.appleLog,
        width: firstProbe.width,
        height: firstProbe.height,
        parts: partPaths.map((partPath, index) => {
          const probe = probes[index];
          if (probe === undefined) {
            throw new Error(`internal error: no probe for part ${partPath}`);
          }
          return partRecordOf(partPath, probe);
        }),
      };
      const sourcesDocument: SourcesFile = { version: 1, sources: [sourceRecord] };

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = isMultiPart
          ? buildIngestConcatArgs({
              partPaths,
              outputPath: tempVideoPath,
              frameCount: toFrame(totalFrames),
              rate: outputRate,
              hasAudio,
              partFrameCounts: probes.map((probe) => Number(probe.durationFrames)),
              threads: isFourKInput(firstProbe.width, firstProbe.height) ? 2 : null,
            })
          : buildIngestCopyArgs({
              inputPath: partPaths[0] ?? '',
              outputPath: tempVideoPath,
              hasAudio,
            });
        await run('ffmpeg', argv, { memoryMb: INGEST_MEMORY_MB, signal: ctx.signal });
        const joinedProbe = await probeMedia(tempVideoPath, { signal: ctx.signal });
        const actualFrames = Number(joinedProbe.durationFrames);
        assertJoinedFrameCount(videoPath, totalFrames, actualFrames);
        if (isMultiPart && hasAudio) {
          // The frame count alone cannot see a shifted audio tail
          // (finding 7): the joined audio must span the joined
          // picture, within one frame of rounding.
          const framesPerSecond = outputRate.num / outputRate.den;
          assertJoinedAudioDuration(
            videoPath,
            frameToSeconds(toFrame(totalFrames), outputRate),
            joinedProbe.audio?.durationSeconds ?? null,
            1 / framesPerSecond + 0.005,
          );
        }
        await writeFile(tempSourcesPath, `${JSON.stringify(sourcesDocument, null, 2)}\n`, 'utf8');
        // No half-written output survives a failure (C4): both files are
        // complete at temp paths first, and only then renamed into place
        // under `ctx.tmpDir` for the executor to publish.
        await rename(tempSourcesPath, sourcesPath);
        await rename(tempVideoPath, videoPath);
      } catch (error) {
        await rm(tempVideoPath, { force: true }).catch(() => undefined);
        await rm(tempSourcesPath, { force: true }).catch(() => undefined);
        await rm(videoPath, { force: true }).catch(() => undefined);
        await rm(sourcesPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the ingest output files: ${videoPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: videoPath },
            data: { outputPath: videoPath, sourcesPath },
          }),
          { cause: error },
        );
      }

      const sourceAsset = ctx.inputs.source;
      const producedBy: Asset['producedBy'] = {
        node: 'ingest',
        kind: 'ingest',
        kindVersion: INGEST_NODE_VERSION,
        inputs: sourceAsset === undefined ? [] : [sourceAsset.key],
      };
      const videoAsset = await assetOfFile(videoPath, 'video', producedBy, videoPath);
      const sourcesAsset = await assetOfFile(sourcesPath, 'json', producedBy, sourcesPath);
      ctx.log.info(`Ingested source ${ctx.params.sourceId}: ${String(totalFrames)} frames.`);
      return { video: videoAsset, sources: sourcesAsset };
    },
  };
}

/**
 * The `ingest` node kind: the shared instance planners and executors
 * register.
 */
export const ingestNode: NodeKind<IngestParams, { video: 'video'; sources: 'json' }> =
  createIngestNode();
