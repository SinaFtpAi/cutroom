import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { MatteHeadDocumentSchema } from './head-track.js';
import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { tempSiblingPath } from './internal/media-helpers.js';

import {
  CameraTakesDocumentSchema,
  CameraTimelineDocumentSchema,
  executionEyeTable,
  readJsonDocument,
} from './camera-inputs.js';
import { planCameraRows, takeIdForSegment } from './camera-plan.js';
import type {
  CameraHeadOffset,
  CameraLayout,
  CameraParams,
  CameraSegmentInput,
} from './camera-types.js';
import {
  CAMERA_MEMORY_MB,
  CAMERA_NODE_VERSION,
  CameraParamsSchema,
  cameraFailure,
} from './camera-types.js';

/**
 * Creates the `camera` node kind.
 *
 * The timeline input is the tighten node's `timeline.json` (segments
 * with `f0`/`f1`/`src_in` and shots in reel frames); shot source
 * seconds are re-derived from those frames so the planner owns the
 * shot-start computation in one place. The `headTrack` input is the
 * matte head document (`{fps, width, height, frames}` in alpha
 * pixels, the P4.08 matte producer shape) because camera rows need
 * the shoulder width the share track drops. The optional `takes`
 * input is the matte takes index mapping each take to its head
 * rows; without it, head rows are read by reel frame (identity
 * mapping), for head tracks already cut onto the reel timeline.
 *
 * @returns The camera node kind.
 */
export function createCameraNode(): NodeKind<CameraParams, { camera: 'json' }> {
  return {
    kind: 'camera',
    version: CAMERA_NODE_VERSION,
    params: CameraParamsSchema,
    inputs: { timeline: 'timeline', headTrack: 'json' },
    optionalInputs: { takes: 'json' },
    outputs: { camera: 'json' },
    // Two JSON documents in, one out: no decode, no GPU, no lock.
    resources: { memoryMb: CAMERA_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<CameraParams>): Promise<{ camera: Asset }> {
      // The planner anchors on the measured head only, so any other
      // anchor named here must refuse by name instead of silently
      // head-anchoring (the compile.ts punch-anchor refusal).
      if (ctx.params.anchor !== 'head') {
        throw cameraFailure(
          `Camera anchor "${ctx.params.anchor}" is not supported; this node anchors on the head only.`,
          'Set the camera anchor to head, or remove it so the head default applies.',
          { anchor: ctx.params.anchor, reason: 'anchor-not-head' },
        );
      }
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw processFailure(
          'The camera node has no timeline input.',
          'Connect the tighten timeline asset to the timeline input of the camera node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const headInput = ctx.inputs.headTrack;
      if (headInput === undefined) {
        throw processFailure(
          'The camera node has no head track input.',
          'Connect a matte head document json asset to the headTrack input of the camera node.',
          { reason: 'missing-input', input: 'headTrack' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const fpsFloat = rate.num / rate.den;
      const timelineResult = CameraTimelineDocumentSchema.safeParse(
        await readJsonDocument(timelineInput.path, 'timeline'),
      );
      if (!timelineResult.success) {
        throw cameraFailure(
          `Timeline file does not match the tighten timeline shape: ${timelineInput.path}.`,
          'Wire the timeline.json asset the tighten node wrote, then run again.',
          { path: timelineInput.path, reason: 'timeline-invalid' },
        );
      }
      const timeline = timelineResult.data;
      if (
        timeline.rate !== undefined &&
        timeline.rate.num * rate.den !== rate.num * timeline.rate.den
      ) {
        throw cameraFailure(
          `Timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the camera rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the tighten node measured at the run frame rate, or set the run rate to the timeline rate.',
          {
            reason: 'timeline-rate-mismatch',
            timelineRate: timeline.rate,
            expectedRate: rate,
          },
        );
      }
      const headResult = MatteHeadDocumentSchema.safeParse(
        await readJsonDocument(headInput.path, 'head track'),
      );
      if (!headResult.success) {
        throw cameraFailure(
          `Head track file does not match the matte head document shape: ${headInput.path}.`,
          'Wire the head.json document the matte tool wrote (fps, width, height, frames), then run again.',
          { path: headInput.path, reason: 'head-track-invalid' },
        );
      }
      const head = headResult.data;
      if (Math.abs(head.fps - fpsFloat) > 0.01) {
        throw cameraFailure(
          `Head track rate ${String(head.fps)} fps does not match the camera rate ${String(fpsFloat)} fps.`,
          'Re-run the matte head track at the timeline frame rate.',
          { headFps: head.fps, expectedFps: fpsFloat, reason: 'head-rate-mismatch' },
        );
      }
      // Head rows are measured in alpha pixels, so the head document
      // size must be the source size times the alpha scale: a size
      // from another scale would silently mis-scale every row by
      // that ratio. Half a pixel of slack allows the alpha producer
      // to round an odd scaled size to a whole pixel.
      const expectedHeadWidth = ctx.params.sourceWidth * ctx.params.alphaScale;
      const expectedHeadHeight = ctx.params.sourceHeight * ctx.params.alphaScale;
      if (
        Math.abs(head.width - expectedHeadWidth) > 0.5 ||
        Math.abs(head.height - expectedHeadHeight) > 0.5
      ) {
        throw cameraFailure(
          `Head track size ${String(head.width)}x${String(head.height)} does not match the expected ${String(expectedHeadWidth)}x${String(expectedHeadHeight)} (source ${String(ctx.params.sourceWidth)}x${String(ctx.params.sourceHeight)} at alpha scale ${String(ctx.params.alphaScale)}).`,
          'Re-run the matte head track at the alpha scale the camera params declare, or fix the source size and alpha scale.',
          {
            headWidth: head.width,
            headHeight: head.height,
            expectedHeadWidth,
            expectedHeadHeight,
            reason: 'head-size-mismatch',
          },
        );
      }
      let takesById:
        ReadonlyMap<string, { src0: number; frame0: number; frames: number }> | undefined;
      const takesInput = ctx.inputs.takes;
      if (takesInput !== undefined) {
        const takesResult = CameraTakesDocumentSchema.safeParse(
          await readJsonDocument(takesInput.path, 'takes index'),
        );
        if (!takesResult.success) {
          throw cameraFailure(
            `Takes index file does not match the matte takes shape: ${takesInput.path}.`,
            'Wire the takes.json index the matte tool wrote, then run again.',
            { path: takesInput.path, reason: 'takes-invalid' },
          );
        }
        takesById = new Map(
          takesResult.data.takes.map((take) => [
            take.id,
            { src0: take.src0, frame0: take.frame0, frames: take.frames },
          ]),
        );
      }

      const defaultLayout = ctx.params.defaultLayout;
      const segments: CameraSegmentInput[] = timeline.segments.map((segment) => {
        let headOffset: CameraHeadOffset;
        if (takesById === undefined) {
          // Identity mapping: head rows already sit on reel frames.
          headOffset = {
            src0Seconds: segment.src_in,
            frame0: segment.f0,
            frames: segment.f1 - segment.f0,
          };
        } else {
          const take = takesById.get(takeIdForSegment(segment.id));
          if (take === undefined) {
            throw cameraFailure(
              `Takes index has no take for segment "${segment.id}".`,
              'Wire the takes index that covers every segment take, or omit it to read head rows by reel frame.',
              { segment: segment.id, reason: 'take-missing' },
            );
          }
          headOffset = {
            src0Seconds: take.src0,
            frame0: take.frame0,
            frames: take.frames,
          };
        }
        // A partial shot inherits the previous shot's layout and
        // zoom within this segment (the architecture section 3.3
        // zoom-only second shot keeps layout S), resolved in shot
        // order; the params defaults fill only the first shot. An
        // unknown layout string passes through untouched so the
        // planner refuses it by name instead of framing it as F.
        let previousLayout: CameraLayout | undefined;
        let previousZoom: number | undefined;
        const shots: CameraSegmentInput['shots'][number][] = segment.shots.map((shot) => {
          const layout = (shot.layout ?? previousLayout ?? defaultLayout) as CameraLayout;
          const zoom = shot.zoom ?? previousZoom ?? ctx.params.defaultZoom;
          previousLayout = layout;
          previousZoom = zoom;
          return {
            srcSeconds: segment.src_in + (shot.f0 - segment.f0) / fpsFloat,
            layout,
            zoom,
            ...(shot.zoom_end == null ? {} : { zoomEnd: shot.zoom_end }),
          };
        });
        return {
          id: segment.id,
          f0: segment.f0,
          f1: segment.f1,
          srcInSeconds: segment.src_in,
          shots,
          headOffset,
        };
      });

      const document = planCameraRows({
        rate,
        sourceWidth: ctx.params.sourceWidth,
        sourceHeight: ctx.params.sourceHeight,
        outputWidth: ctx.params.outputWidth,
        outputHeight: ctx.params.outputHeight,
        alphaScale: ctx.params.alphaScale,
        driftRate: ctx.params.drift.rate,
        driftCap: ctx.params.drift.cap,
        eyeOffset1080: ctx.params.eyeOffset1080,
        eyeX: ctx.params.eyeX,
        eyeF: executionEyeTable(ctx.params, 'F'),
        eyeS: executionEyeTable(ctx.params, 'S'),
        segments,
        headFrames: head.frames,
      });

      const outputPath = join(ctx.tmpDir, 'out', 'camera.json');
      const tempPath = tempSiblingPath(outputPath);
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(document)}\n`, 'utf8');
      await rename(tempPath, outputPath);
      const camera = await stampJsonAsset({
        outputPath,
        assetType: 'json',
        node: 'camera',
        kind: 'camera',
        kindVersion: CAMERA_NODE_VERSION,
        inputs: [
          timelineInput.key,
          headInput.key,
          ...(takesInput === undefined ? [] : [takesInput.key]),
        ],
        outputName: 'camera',
        toolName: 'camera',
      });
      ctx.log.info(
        `Camera: ${String(document.rows.length)} rows from ${String(document.frames)} frames (sha ${camera.sha256.slice(0, 12)}).`,
      );
      return { camera };
    },
  };
}

/**
 * The `camera` node kind with the real inputs.
 */
export const cameraNode: NodeKind<CameraParams, { camera: 'json' }> = createCameraNode();
