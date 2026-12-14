import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { CutroomError, finding } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { processFailure, stampJsonAsset, throwToolFailure } from './internal/bridge-helpers.js';
import { PunchHeadTrackFrameSchema } from './punch.js';

/**
 * The `head-track` node kind (task P4.08): turns the matte alpha into
 * the head track the punch and camera nodes read. The `matte` bridge
 * tool measures, frame by frame, the top of the head, the head centre
 * and the shoulder width in pixels; this node compares the measured
 * frame count with the alpha (`CR-E3501` on a mismatch), limits any
 * jump between neighbouring frames to 40 px unless the jump sits on a
 * declared cut, and writes the punch contract: version 1 with one
 * `{frame, x_share, y_share}` entry per tracked frame.
 *
 * The pixel-to-share conversion lives here, not in punch, because the
 * matte tool measures pixels while the punch/camera contracts are
 * resolution independent; converting once at the producer keeps every
 * consumer free of the alpha's size.
 */

/**
 * Version of this node kind; bumped when its output can change.
 */
const HEAD_TRACK_NODE_VERSION = '2' as const;

/**
 * Bridge timeout in milliseconds for a CPU tool
 * that decodes gray frames: generous, but bounded against a hang.
 */
const HEAD_TRACK_TIMEOUT_MS = 60 * 60_000;

/**
 * Default maximum head-centre jump between neighbouring frames, in
 * pixels. 40 px is the task's smoothness bar: a bigger move without a
 * cut is a measurement jump, not a move of the person.
 */
export const HEAD_TRACK_MAX_JUMP_PX = 40;

/**
 * Params of the `head-track` node kind. `anchor` is the camera anchor
 * the compiler passes (`head` by default); it is recorded in the log
 * only because the measurement is the same for every anchor, while
 * `cutFrames` names the timeline cuts where a real jump may occur.
 */
export const HeadTrackParamsSchema = z.strictObject({
  anchor: z.string().trim().min(1).default('head'),
  maxJumpPx: z.number().positive().default(HEAD_TRACK_MAX_JUMP_PX),
  cutFrames: z.array(z.number().int().nonnegative()).default([]),
});

/**
 * Parsed params of the `head-track` node kind.
 */
export type HeadTrackParams = z.infer<typeof HeadTrackParamsSchema>;

/**
 * One measured row from the matte tool: top of the head y, head centre
 * x and shoulder width in pixels, or three nulls when no person is in
 * the frame. The order is the producer's (`matte/head.py`, `as_list`):
 * `[top_y, center_x, shoulder_w]`, confirmed by the matte tool's own
 * contract test.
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
 * The `head.json` document the matte tool writes: rate, picture size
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
 * The head track document this node writes and punch reads: version 1
 * with one entry per tracked frame. Unlike punch's own schema this
 * allows an empty list, because an empty matte honestly tracks nobody
 * and punch reports the unusable track in its own words.
 */
export const HeadTrackDocumentSchema = z.strictObject({
  version: z.literal(1),
  frames: z.array(PunchHeadTrackFrameSchema),
});

/**
 * Parsed head track document written by this node.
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
  /** Measured document from the matte tool. */
  document: MatteHeadDocument;
}

/**
 * Converts a matte head document into the punch/camera head track:
 * pixels become frame shares of the picture size, and null rows (no
 * person) are omitted. Rows follow the producer's order,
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
 * Asserts the head JSON measured every alpha frame.
 *
 * @param options - Alpha path, probed alpha frame count and head rows.
 * @returns Never; throws CR-E3501 when the counts disagree.
 * @throws {CutroomError} CR-E3501 when the head track is short or long.
 */
export function assertHeadFrameCount(options: {
  alphaPath: string;
  alphaFrames: number;
  headFrames: number;
}): void {
  if (options.headFrames !== options.alphaFrames) {
    throw new CutroomError(
      finding('CR-E3501', {
        message: `Head track frame count mismatch: the alpha has ${String(options.alphaFrames)} frames, head.json has ${String(options.headFrames)}.`,
        hint: 'Re-run the matte so its alpha and head.json come from the same retimed clip.',
        data: {
          alphaPath: options.alphaPath,
          expectedFrames: options.alphaFrames,
          actualFrames: options.headFrames,
        },
      }),
    );
  }
}

/**
 * Creates the `head-track` node kind around one bridge runner.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `head-track` node kind.
 */
export function createHeadTrackNode(
  runner: BridgeRunner = runBridgeNode,
): NodeKind<HeadTrackParams, { headTrack: 'json' }> {
  return {
    kind: 'head-track',
    version: HEAD_TRACK_NODE_VERSION,
    params: HeadTrackParamsSchema,
    // The alpha is a matte asset, not a video: the matte port keeps the
    // picture and its mask apart in the graph.
    inputs: { alpha: 'matte' },
    outputs: { headTrack: 'json' },
    // Full-take grayscale analysis decodes one stream on the CPU and
    // shares the heavy lock and 4K decoder slot with other media work.
    resources: { heavy: true, memoryMb: 1024, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<HeadTrackParams>): Promise<{ headTrack: Asset }> {
      const alpha = ctx.inputs.alpha;
      if (alpha === undefined) {
        throw processFailure(
          'The head-track node has no alpha input.',
          'Connect the matte node alpha output to the alpha input of the head-track node.',
          { reason: 'missing-input', input: 'alpha' },
        );
      }
      const probe = await probeMedia(alpha.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const response = await runner({
        tool: 'matte',
        operation: 'head',
        params: {},
        inputs: { alpha: alpha.path },
        outDir: join(ctx.tmpDir, 'bridge-out'),
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        memoryMb: 1024,
        timeoutMs: HEAD_TRACK_TIMEOUT_MS,
        onLog: (line) => {
          ctx.log.info(line.msg);
        },
      });
      for (const item of response.findings) {
        ctx.findings.add(item);
      }
      if (!response.ok) {
        throwToolFailure(response.findings, 'matte', response.stderrTail);
      }
      const headPath = response.outputs.head;
      if (headPath === undefined) {
        throw processFailure(
          'The matte tool did not return a head track.',
          'Check the matte tool log and that the alpha is a readable matte.',
          { reason: 'head-output-missing', alphaPath: alpha.path },
        );
      }
      let measured: MatteHeadDocument;
      try {
        measured = MatteHeadDocumentSchema.parse(JSON.parse(await readFile(headPath, 'utf8')));
      } catch (error) {
        throw processFailure(
          `The head track from ${headPath} is not a valid matte head document.`,
          'Re-run the matte head operation so it writes a valid head.json.',
          { reason: 'invalid-head-document', headPath },
          error,
        );
      }
      assertHeadFrameCount({
        alphaPath: alpha.path,
        alphaFrames: Number(probe.durationFrames),
        headFrames: measured.frames.length,
      });
      const document = headTrackDocumentFromMatteHead({
        document: measured,
        maxJumpPx: ctx.params.maxJumpPx,
        cutFrames: ctx.params.cutFrames,
      });
      const outputPath = join(ctx.tmpDir, 'out', 'head-track.json');
      const tempPath = join(ctx.tmpDir, 'out', 'head-track.json.tmp');
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(document)}\n`, 'utf8');
      await rename(tempPath, outputPath);
      const headTrack = await stampJsonAsset({
        outputPath,
        assetType: 'json',
        node: 'head-track',
        kind: 'head-track',
        kindVersion: HEAD_TRACK_NODE_VERSION,
        inputs: [alpha.key],
        outputName: 'headTrack',
        toolName: 'head-track',
      });
      ctx.log.info(
        `Head track: ${String(document.frames.length)} tracked frames from ${String(measured.frames.length)} (anchor ${ctx.params.anchor}, sha ${headTrack.sha256.slice(0, 12)}).`,
      );
      return { headTrack };
    },
  };
}

/**
 * The `head-track` node kind with the real bridge runner.
 */
export const headTrackNode: NodeKind<HeadTrackParams, { headTrack: 'json' }> =
  createHeadTrackNode();
