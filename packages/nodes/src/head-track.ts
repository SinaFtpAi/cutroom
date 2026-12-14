import { mkdir } from 'node:fs/promises';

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
import { z } from 'zod';

import {
  forwardBridgeLog,
  privateBridgeOutDir,
  throwToolFailure,
} from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `head-track` node kind (tasks P4.08a and P8.09): the per-frame head
 * JSON that framing and reframe read, without a matte in the common case.
 *
 * `engine: mediapipe-face` (the default) runs the headtrack bridge tool on
 * the 480p proxy: MediaPipe Face Landmarker in video mode every second
 * frame, interpolated and smoothed, in the existing head JSON shape.
 * `engine: matte-head` keeps the matte-based measurement as a second
 * engine: the wired video is then the alpha matte, exactly as the P4.08a
 * graph wired it, and the matte tool's `head` operation measures it.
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
 * of every cache key and of each produced asset's provenance.
 */
const HEAD_TRACK_NODE_VERSION = '1' as const;

/**
 * Params of the `head-track` node kind, validated at the boundary before
 * execution and mirrored by the headtrack tool's pydantic request model
 * where the fields cross the bridge.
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
});

/**
 * Parsed params of the `head-track` node kind.
 */
export type HeadTrackParams = z.infer<typeof HeadTrackParamsSchema>;

/**
 * Runner seam for the head-track factory: the bridge runner the node
 * calls, replaceable in unit tests so no MediaPipe model loads.
 */
export type HeadTrackBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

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
 * @returns A CutroomError carrying the registered bridge finding.
 */
function headTrackFailure(message: string, hint: string): CutroomError {
  return new CutroomError(finding('CR-E2110', { message, hint }));
}

/**
 * Runs the selected engine and returns its finished head JSON file path.
 *
 * The two engines share the request path but not the tool: MediaPipe runs
 * the new headtrack tool on the video, while `matte-head` runs the matte
 * tool's `head` operation on the same port as an alpha matte, which keeps
 * the P4.08a behaviour and its calibration as a selectable engine.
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
 * Builds the `head-track` node kind with an injectable bridge runner.
 *
 * @param runner - Bridge runner to execute the selected engine.
 * @returns The head-track node kind.
 */
export function createHeadTrackNode(
  runner: HeadTrackBridgeRunner = runBridgeNode,
): NodeKind<HeadTrackParams, { video: 'video'; head: 'json' }> {
  return {
    kind: 'head-track',
    version: HEAD_TRACK_NODE_VERSION,
    params: HeadTrackParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video', head: 'json' },
    resources: { memoryMb: HEAD_TRACK_MEMORY_MB },
    deterministic: true,
    async execute(
      context: NodeContext<HeadTrackParams>,
    ): Promise<{ video: Asset; head: Asset }> {
      const input: Asset | undefined = context.inputs.video;
      if (input === undefined) {
        throw headTrackFailure(
          'The head-track node needs a video input asset, but none was wired to its video port.',
          'Connect the base video (or the alpha matte for the matte-head engine) to the video port.',
        );
      }
      const headPath = await runHeadTrackOperation({
        params: context.params,
        input,
        tmpDir: context.tmpDir,
        signal: context.signal,
        log: context.log,
        findings: context.findings,
        runner,
      });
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
