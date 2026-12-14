import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { runBridgeNode, type BridgeResponse, type RunBridgeOptions } from '@cutroom/bridge';
import {
  CutroomError,
  finding,
  type Asset,
  type FindingSink,
  type Logger,
  type NodeContext,
  type NodeKind,
} from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { z } from 'zod';

import {
  errorDetail,
  forwardBridgeLog,
  privateBridgeOutDir,
  throwToolFailure,
} from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';
import { PunchHeadTrackFrameSchema } from './punch.js';

/**
 * The `head-track` node kind (tasks P4.08 and P8.09): the per-frame head
 * JSON that framing and reframe read, without a matte in the common case.
 *
 * `engine: mediapipe-face` (the default) runs the headtrack bridge tool on
 * the 480p proxy: MediaPipe Face Landmarker in video mode every second
 * frame, interpolated and smoothed, in the existing head JSON shape.
 * `engine: matte-head` keeps the matte-based measurement as a second
 * engine: the wired video is then the alpha matte, and the matte tool's
 * `head` operation measures it.
 *
 * Both tools write the same document, `{fps, width, height, frames}` with
 * one `[top_y, center_x, shoulder_w]` row per frame (the producer order,
 * `matte/head.py` `as_list`). The node reads it against that layout
 * (P4.08), refuses a row count other than the probed input frame count
 * (`CR-E3501`), limits any head jump between neighbouring frames to
 * `maxJumpPx` unless the jump sits on a declared cut, and writes the
 * limited document in the same shape as the `head` output.
 * {@link headTrackDocumentFromMatteHead} converts that document to the
 * resolution-independent punch contract.
 *
 * The video input is passed through untouched as the node's `video`
 * output, because the declared camera chain still reads a video port
 * between the base and the camera (architecture section 5). Consumers of
 * the track read the `head` output; the pass-through is the same asset,
 * never a re-encode, so the node adds no picture cost.
 */

/**
 * Memory cap for one head track, in megabytes: MediaPipe's CPU graph on
 * 480p frames plus the decoded frame buffer fits far inside it.
 */
export const HEAD_TRACK_MEMORY_MB = 2048;

/**
 * Bridge timeout for one track, in milliseconds. A long reel decodes
 * frame by frame on CPU; the first run also downloads the model file.
 */
const HEAD_TRACK_TIMEOUT_MS = 30 * 60_000;

/**
 * Version of this node kind; bumped when its output can change, and part
 * of every cache key and of each produced asset's provenance. Version 2
 * adds the P4.08 jump limit to the written head rows.
 */
const HEAD_TRACK_NODE_VERSION = '2' as const;

/**
 * Default maximum head-centre jump between neighbouring frames, in
 * pixels. 40 px is the task's smoothness bar: a bigger move without a
 * cut is a measurement jump, not a move of the person.
 */
export const HEAD_TRACK_MAX_JUMP_PX = 40;

/**
 * Params of the `head-track` node kind, validated at the boundary before
 * execution and mirrored by the headtrack tool's pydantic request model
 * where the fields cross the bridge. `maxJumpPx` and `cutFrames` stay on
 * this side: `cutFrames` names the timeline cuts where a real jump may
 * occur.
 */
export const HeadTrackParamsSchema = z.strictObject({
  /** Engine that measures the head: MediaPipe on the proxy, or the alpha matte. */
  engine: z.enum(['mediapipe-face', 'matte-head']).default('mediapipe-face'),
  /** Run the face detector every this many frames; 2 at 25 fps is 12.5 Hz. */
  sampleEvery: z.number().int().min(1).max(10).default(2),
  /** Centred moving-average window in frames; must be odd to have a centre. */
  smoothingWindow: z
    .number()
    .int()
    .min(1)
    .max(15)
    .refine((value) => value % 2 === 1, { error: 'must be an odd whole number' })
    .default(5),
  /** Largest top or centre move between neighbouring frames, in pixels. */
  maxJumpPx: z.number().positive().default(HEAD_TRACK_MAX_JUMP_PX),
  /** Frame numbers where a real cut allows a jump. */
  cutFrames: z.array(z.number().int().nonnegative()).default([]),
});

/**
 * Parsed params of the `head-track` node kind.
 */
export type HeadTrackParams = z.infer<typeof HeadTrackParamsSchema>;

/**
 * One measured row from either head tool: top of the head y, head
 * centre x and shoulder width in pixels, or three nulls when no person
 * is in the frame. The order is the producer's (`matte/head.py`,
 * `as_list`): `[top_y, center_x, shoulder_w]`, confirmed by the matte
 * tool's own contract test.
 */
export const MatteHeadRowSchema = z.tuple([
  z.number().nullable().describe('Top of the head (y) in pixels'),
  z.number().nullable().describe('Centre of the head (x) in pixels'),
  z.number().nullable().describe('Shoulder width in pixels'),
]);

/**
 * Parsed matte head row.
 */
export type MatteHeadRow = z.infer<typeof MatteHeadRowSchema>;

/**
 * The `head.json` document both head tools write: rate, picture size
 * and one row per frame.
 */
export const MatteHeadDocumentSchema = z.strictObject({
  fps: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frames: z.array(MatteHeadRowSchema),
});

/**
 * Parsed matte head document.
 */
export type MatteHeadDocument = z.infer<typeof MatteHeadDocumentSchema>;

/**
 * The punch head track contract: version 1 with one entry per tracked
 * frame. Unlike punch's own schema this allows an empty list, because
 * an empty matte honestly tracks nobody and punch reports the unusable
 * track in its own words.
 */
export const HeadTrackDocumentSchema = z.strictObject({
  version: z.literal(1),
  frames: z.array(PunchHeadTrackFrameSchema),
});

/**
 * Parsed punch head track document.
 */
export type HeadTrackDocument = z.infer<typeof HeadTrackDocumentSchema>;

/**
 * Options for {@link limitHeadJumps}.
 */
export interface LimitHeadJumpsOptions {
  /** Largest allowed centre or top move between neighbouring frames, in pixels. */
  maxJumpPx: number;
  /** Frame numbers where a real cut allows a jump. */
  cutFrames: readonly number[];
}

/**
 * Limits how far the head centre and top may move between neighbouring
 * measured frames.
 *
 * A frame that measures far from the previous one without a cut is a
 * tracking jump (a hand, a passing object), and clamping it to the
 * limit keeps the camera from snapping. A declared cut is a real edit
 * point, so the first frame after it keeps its measured value. A null
 * row (no person) is left as measured; a row after nulls starts a new
 * run and is not clamped against stale data.
 *
 * @param rows - Measured rows in frame order.
 * @param options - Jump limit and the frames that are cuts.
 * @returns New rows with centre and top clamped; inputs stay untouched.
 */
export function limitHeadJumps(
  rows: readonly MatteHeadRow[],
  options: LimitHeadJumpsOptions,
): MatteHeadRow[] {
  const cuts = new Set(options.cutFrames);
  const limited: MatteHeadRow[] = [];
  let previous: MatteHeadRow | null = null;
  for (const [index, row] of rows.entries()) {
    if (row[0] === null || row[1] === null) {
      limited.push([...row] as MatteHeadRow);
      previous = null;
      continue;
    }
    if (previous?.[0] == null || previous[1] == null || cuts.has(index)) {
      limited.push([...row] as MatteHeadRow);
      previous = row;
      continue;
    }
    const clamp = (value: number, prior: number): number =>
      Math.min(prior + options.maxJumpPx, Math.max(prior - options.maxJumpPx, value));
    // Row order is [top_y, center_x, shoulder_w]; only the first two
    // are positions, so only those are clamped.
    const next: MatteHeadRow = [clamp(row[0], previous[0]), clamp(row[1], previous[1]), row[2]];
    limited.push(next);
    previous = next;
  }
  return limited;
}

/**
 * Options for {@link headTrackDocumentFromMatteHead}.
 */
export interface HeadTrackDocumentOptions extends LimitHeadJumpsOptions {
  /** Measured document from a head tool. */
  document: MatteHeadDocument;
}

/**
 * Converts a head document into the punch/camera head track: pixels
 * become frame shares of the picture size, and null rows (no person)
 * are omitted. Rows follow the producer's order,
 * `[top_y, center_x, shoulder_w]`, so the first value is the y share
 * and the second the x share.
 *
 * @param options - Measured document, jump limit and cut frames.
 * @returns The converted head track document.
 */
export function headTrackDocumentFromMatteHead(
  options: HeadTrackDocumentOptions,
): HeadTrackDocument {
  const rows = limitHeadJumps(options.document.frames, options);
  const frames = rows.flatMap(([topY, centerX], index) => {
    if (topY === null || centerX === null) {
      return [];
    }
    return [
      {
        frame: index,
        x_share: Math.min(1, Math.max(0, centerX / options.document.width)),
        y_share: Math.min(1, Math.max(0, topY / options.document.height)),
      },
    ];
  });
  return { version: 1, frames };
}

/**
 * Asserts the head JSON measured every input frame.
 *
 * @param options - Input path, probed input frame count and head rows.
 * @throws {CutroomError} CR-E3501 when the head track is short or long.
 */
export function assertHeadFrameCount(options: {
  inputPath: string;
  inputFrames: number;
  headFrames: number;
}): void {
  if (options.headFrames !== options.inputFrames) {
    throw new CutroomError(
      finding('CR-E3501', {
        message: `Head track frame count mismatch: ${options.inputPath} has ${String(options.inputFrames)} frames, head.json has ${String(options.headFrames)}.`,
        data: {
          inputPath: options.inputPath,
          expectedFrames: options.inputFrames,
          actualFrames: options.headFrames,
        },
      }),
    );
  }
}

/**
 * Runner seam for the head-track factory: the bridge runner the node
 * calls, replaceable in unit tests so no MediaPipe model loads.
 */
export type HeadTrackBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Probe seam for the head-track factory: the media probe that reads the
 * input frame count, replaceable in unit tests that wire placeholder
 * bytes instead of a real clip.
 */
export type HeadTrackProbe = typeof probeMedia;

/**
 * Options for {@link runHeadTrackOperation}.
 */
export interface HeadTrackRunOptions {
  /** Validated node params. */
  params: HeadTrackParams;
  /** The wired video, or the alpha matte for the `matte-head` engine. */
  input: Asset;
  /** Node temp folder; the bridge out folder is staged inside it. */
  tmpDir: string;
  /** Cancellation signal forwarded to the bridge runner. */
  signal: AbortSignal;
  /** Node logger bridge log lines are forwarded to. */
  log: Logger;
  /** Sink receiving every finding the tool reports. */
  findings: FindingSink;
  /** Runner to invoke. */
  runner: HeadTrackBridgeRunner;
}

/**
 * Builds the error for a head-track node that cannot run.
 *
 * @param message - One sentence naming what went wrong.
 * @param hint - What the user can change.
 * @param data - Structured detail for the finding, when there is any.
 * @returns A CutroomError carrying the registered bridge finding.
 */
function headTrackFailure(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutroomError {
  return new CutroomError(
    finding('CR-E2110', { message, hint, ...(data === undefined ? {} : { data }) }),
  );
}

/**
 * Runs the selected engine and returns its finished head JSON file path.
 *
 * The two engines share the request path but not the tool: MediaPipe runs
 * the headtrack tool on the video, while `matte-head` runs the matte
 * tool's `head` operation on the same port as an alpha matte, which keeps
 * the P4.08 behaviour and its calibration as a selectable engine.
 *
 * @param options - Params, input asset, folders and sinks.
 * @returns The head JSON path inside the tool's out folder.
 * @throws {CutroomError} The first error finding on tool failure, or
 *   `CR-E2110` when the response names no head output.
 */
export async function runHeadTrackOperation(options: HeadTrackRunOptions): Promise<string> {
  const mediapipe = options.params.engine === 'mediapipe-face';
  // The tool moves its finished output into its out_dir; stage that folder
  // inside tmpDir so the executor can publish the result.
  await mkdir(options.tmpDir, { recursive: true });
  const response = await options.runner({
    tool: mediapipe ? 'headtrack' : 'matte',
    operation: mediapipe ? 'track' : 'head',
    params: mediapipe
      ? {
          sample_every: options.params.sampleEvery,
          smoothing_window: options.params.smoothingWindow,
        }
      : {},
    inputs: { [mediapipe ? 'video' : 'alpha']: options.input.path },
    outDir: await privateBridgeOutDir(options.tmpDir),
    tmpDir: options.tmpDir,
    signal: options.signal,
    memoryMb: HEAD_TRACK_MEMORY_MB,
    timeoutMs: HEAD_TRACK_TIMEOUT_MS,
    onLog: (line) => {
      forwardBridgeLog(line, options.log);
    },
  });
  for (const toolFinding of response.findings) {
    options.findings.add(toolFinding);
  }
  if (!response.ok) {
    // The thrown error carries the tool's own detail, or its stderr tail.
    throwToolFailure(response.findings, mediapipe ? 'headtrack' : 'matte', response.stderrTail);
  }
  const headPath: string | undefined = response.outputs.head;
  if (headPath === undefined) {
    throw headTrackFailure(
      `The ${options.params.engine} engine returned no "head" output.`,
      'Fix the head-track tool wiring, then run the node again.',
    );
  }
  return headPath;
}

/**
 * Reads the tool's head JSON against the producer layout.
 *
 * @param headPath - Head JSON written by the tool.
 * @param engine - Engine that wrote it, named in the error.
 * @returns The parsed document.
 * @throws {CutroomError} `CR-E2110` when the file is unreadable or not a
 *   head document.
 */
async function readHeadDocument(headPath: string, engine: string): Promise<MatteHeadDocument> {
  try {
    return MatteHeadDocumentSchema.parse(JSON.parse(await readFile(headPath, 'utf8')));
  } catch (error) {
    throw headTrackFailure(
      `The ${engine} engine wrote a head track that is not a valid head document: ${headPath}.`,
      'Re-run the head-track node so the tool writes {fps, width, height, frames} with one [top_y, center_x, shoulder_w] row per frame.',
      { reason: 'invalid-head-document', headPath, detail: errorDetail(error) },
    );
  }
}

/**
 * Builds the `head-track` node kind with an injectable bridge runner.
 *
 * @param runner - Bridge runner to execute the selected engine.
 * @param probe - Media probe for the input frame count; the real one by default.
 * @returns The head-track node kind.
 */
export function createHeadTrackNode(
  runner: HeadTrackBridgeRunner = runBridgeNode,
  probe: HeadTrackProbe = probeMedia,
): NodeKind<HeadTrackParams, { video: 'video'; head: 'json' }> {
  return {
    kind: 'head-track',
    version: HEAD_TRACK_NODE_VERSION,
    params: HeadTrackParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video', head: 'json' },
    // Full-take analysis decodes one stream on the CPU, so it shares the
    // heavy lock and the 4K decoder slot with other media work. Neither
    // engine takes the GPU, so no executor GPU lock is requested (P4.08).
    resources: { heavy: true, memoryMb: HEAD_TRACK_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(context: NodeContext<HeadTrackParams>): Promise<{ video: Asset; head: Asset }> {
      const input: Asset | undefined = context.inputs.video;
      if (input === undefined) {
        throw headTrackFailure(
          'The head-track node needs a video input asset, but none was wired to its video port.',
          'Connect the base video (or the alpha matte for the matte-head engine) to the video port.',
        );
      }
      const inputProbe = await probe(input.path, { signal: context.signal });
      for (const item of inputProbe.findings) {
        context.findings.add(item);
      }
      const toolHeadPath = await runHeadTrackOperation({
        params: context.params,
        input,
        tmpDir: context.tmpDir,
        signal: context.signal,
        log: context.log,
        findings: context.findings,
        runner,
      });
      const measured = await readHeadDocument(toolHeadPath, context.params.engine);
      assertHeadFrameCount({
        inputPath: input.path,
        inputFrames: Number(inputProbe.durationFrames),
        headFrames: measured.frames.length,
      });
      const limited: MatteHeadDocument = {
        ...measured,
        frames: limitHeadJumps(measured.frames, {
          maxJumpPx: context.params.maxJumpPx,
          cutFrames: context.params.cutFrames,
        }),
      };
      // Write the limited track beside the tool output, through a temp
      // file so a killed run never leaves a half-written head JSON.
      const headPath = join(context.tmpDir, 'out', 'head.json');
      const tempPath = `${headPath}.tmp`;
      await mkdir(dirname(headPath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(limited)}\n`, 'utf8');
      await rename(tempPath, headPath);
      // The JSON is small, so the read for hashing is bounded by the track
      // length (a frame row is 3 numbers, never a decoded picture).
      const { sha256, bytes } = await hashFileSha256(headPath);
      const head: Asset = {
        key: sha256,
        type: 'json',
        path: headPath,
        sha256,
        bytes,
        producedBy: {
          node: 'head-track',
          kind: 'head-track',
          kindVersion: HEAD_TRACK_NODE_VERSION,
          inputs: [input.key],
        },
      };
      // Pass the wired video through untouched: the declared camera chain
      // still reads a video port, and the pass-through costs no work.
      return { video: input, head };
    },
  };
}

/**
 * The built-in `head-track` node kind, running the real bridge.
 */
export const headTrackNode: NodeKind<HeadTrackParams, { video: 'video'; head: 'json' }> =
  createHeadTrackNode();
