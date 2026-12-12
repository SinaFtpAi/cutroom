import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, toFrame } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { resolveCues } from '@cutroom/graphics';
import type { CueResolutionContext } from '@cutroom/graphics';
import { BlockManifestSchema, CueAtSchema, IdSchema, LayerSchema } from '@cutroom/schema';
import { z } from 'zod';

import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';

/**
 * The `cues` node kind (task P5.03, architecture section 5): a pure
 * TypeScript node, no bridge process, that resolves the edit cues
 * against the frame-space timeline and block manifests carried in
 * its params (the compiler already converts cue anchors and markers
 * to frames in params, constitution C3) and stamps `cues.json` as
 * the `cues` asset the composition generator consumes.
 *
 * The declared graph input is the `captions` asset; its bytes are
 * not read because the compiled params already carry the converted
 * words and segments resolution needs. Requiring the input keeps
 * graph provenance and the cache key honest until a later task
 * moves the timeline into the asset itself.
 */

/**
 * Memory cap for one cues run, in megabytes. Resolution is
 * in-memory frame arithmetic over one edit's cue list, so the
 * compiler's provisional 512 MB declaration for this kind stands.
 */
export const CUES_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const CUES_NODE_VERSION = '1' as const;

/**
 * One exact frame count at the params boundary: a whole frame at or
 * after 0, as JSON numbers arrive, before {@link toFrame} brands it.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * Params of the `cues` node kind: the edit cues, the frame-space
 * timeline they resolve against, the block manifests they validate
 * against, and the timeline rate. Every time is frames here;
 * seconds-to-frames conversion happened once in the compiler.
 */
export const CuesParamsSchema = z.strictObject({
  cues: z
    .array(
      z
        .strictObject({
          block: z.string().trim().min(1).describe('Block manifest name this cue places.'),
          at: CueAtSchema.describe('Anchor where this cue lands.'),
          layer: LayerSchema.describe('Graphics layer this cue renders on.'),
          vars: z
            .record(z.string(), z.unknown())
            .describe('Block variable values set by this cue.')
            .optional(),
        })
        .describe('One graphics cue: block, anchor, layer and variables.'),
    )
    .describe('Graphics cues placed by this edit, in edit order.'),
  segments: z
    .array(
      z
        .strictObject({
          id: IdSchema.describe('Segment id cues anchor to, such as L04.'),
          startFrame: FrameCountSchema.describe('First frame of the segment, inclusive.'),
          endFrame: FrameCountSchema.describe('First frame after the segment, exclusive.'),
        })
        .describe('One kept segment in frame space.'),
    )
    .describe('Kept segments of the timeline in frames, in timeline order.'),
  words: z
    .array(
      z
        .strictObject({
          segmentId: IdSchema.describe('Segment the word was spoken in, such as L04.'),
          text: z.string().min(1).describe('Word text exactly as spoken.'),
          startFrame: FrameCountSchema.describe('First frame of the word, inclusive.'),
          endFrame: FrameCountSchema.describe('First frame after the word, exclusive.'),
        })
        .describe('One aligned word in frame space.'),
    )
    .describe('Aligned words of the timeline in frames, in timeline order.'),
  markers: z
    .array(
      z
        .strictObject({
          name: IdSchema.describe('Marker name cues anchor to, such as punch.'),
          frame: FrameCountSchema.describe('Frame the marker sits on.'),
        })
        .describe('One named time marker in frames.'),
    )
    .describe('Named time markers of the timeline in frames.'),
  manifests: z
    .array(BlockManifestSchema.describe('One block manifest cues validate against.'))
    .describe('Block manifests by name; a cue naming none of them fails resolution.'),
  rate: z
    .strictObject({
      num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
      den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
    })
    .describe('Rational timeline rate the frames were converted at.'),
});
export type CuesParams = z.infer<typeof CuesParamsSchema>;

/**
 * Creates the `cues` node kind: it resolves the params cues through
 * the graphics resolver, forwards every resolution finding to the
 * context sink (all problems at once, constitution C4), throws the
 * first error when any cue failed, and otherwise writes `cues.json`
 * under `tmpDir` and stamps it as the `cues` asset. Resolution is
 * deterministic: the same params always produce the same bytes.
 *
 * @returns The `cues` node kind.
 */
export function createCuesNode(): NodeKind<CuesParams, { cues: 'cues' }> {
  return {
    kind: 'cues',
    version: CUES_NODE_VERSION,
    params: CuesParamsSchema,
    inputs: { captions: 'captions' },
    outputs: { cues: 'cues' },
    resources: {
      memoryMb: CUES_MEMORY_MB,
    },
    deterministic: true,
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this
     * one `execute` method, which must check its input, brand the
     * params frames, resolve, report findings, and stamp the asset
     * in one dispatch (the same shape as the bridge nodes);
     * splitting it would only move the wiring into helpers that
     * still need the whole context.
     */
    async execute(ctx: NodeContext<CuesParams>): Promise<Record<'cues', Asset>> {
      const captions = ctx.inputs.captions;
      if (captions === undefined) {
        throw processFailure(
          'The cues node has no captions input.',
          'Connect a captions asset to the captions input of the cues node.',
          { reason: 'missing-input', input: 'captions' },
        );
      }
      const context: CueResolutionContext = {
        segments: ctx.params.segments.map((segment) => ({
          id: segment.id,
          startFrame: toFrame(segment.startFrame),
          endFrame: toFrame(segment.endFrame),
        })),
        words: ctx.params.words.map((word) => ({
          segmentId: word.segmentId,
          text: word.text,
          startFrame: toFrame(word.startFrame),
          endFrame: toFrame(word.endFrame),
        })),
        markers: ctx.params.markers.map((marker) => ({
          name: marker.name,
          frame: toFrame(marker.frame),
        })),
        rate: { num: ctx.params.rate.num, den: ctx.params.rate.den },
      };
      const manifestsByName = new Map<string, (typeof ctx.params.manifests)[number]>();
      for (const manifest of ctx.params.manifests) {
        manifestsByName.set(manifest.name, manifest);
      }
      const { resolved, findings } = resolveCues(ctx.params.cues, manifestsByName, context);
      for (const resolutionFinding of findings) {
        ctx.findings.add(resolutionFinding);
      }
      const firstError = findings.find((item) => item.severity === 'error');
      if (firstError !== undefined) {
        throw new CutroomError(firstError);
      }
      const document = {
        rate: { num: ctx.params.rate.num, den: ctx.params.rate.den },
        cues: resolved.map((cue) => ({
          block: cue.block,
          layer: cue.layer,
          startFrame: cue.startFrame,
          endFrame: cue.endFrame,
          durationFrames: cue.durationFrames,
          vars: cue.vars,
          anchor: cue.anchor,
          cueIndex: cue.cueIndex,
        })),
      };
      const outputPath = join(ctx.tmpDir, 'cues.json');
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
      } catch (error) {
        throw processFailure(
          'The cues output file could not be written.',
          'Check that the cues node temporary folder exists and is writable.',
          {
            reason: 'unwritable-output',
            path: outputPath,
            detail: error instanceof Error ? error.message : 'Unknown error.',
          },
          error,
        );
      }
      return {
        cues: await stampJsonAsset({
          outputPath,
          assetType: 'cues',
          node: 'cues',
          kind: 'cues',
          kindVersion: CUES_NODE_VERSION,
          inputs: [captions.key],
          outputName: 'cues',
          toolName: 'cues',
        }),
      };
    },
  };
}

/**
 * The shared `cues` node kind, ready to register.
 */
export const cuesNode: NodeKind<CuesParams, { cues: 'cues' }> = createCuesNode();
