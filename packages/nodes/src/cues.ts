import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { resolveCues } from '@cutwright/graphics';
import type { CueResolutionContext } from '@cutwright/graphics';
import { BlockManifestSchema, CueSchema, IdSchema } from '@cutwright/schema';
import { z } from 'zod';

import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';

/**
 * The `cues` node kind (task P5.03, architecture section 5): a pure
 * TypeScript node, no bridge process, that resolves the edit cues
 * against the frame-space timeline and block manifests and stamps
 * `cues.json` as the `cues` asset the composition generator consumes.
 *
 * The split follows what compile time can know (constitution C3):
 * the compiler converts cue anchors and markers to frames and
 * supplies the rate, palette, and safe-zone name in params, but it
 * cannot know the aligned words or the timeline-frame segments (the
 * cut mapping is computed by earlier nodes) and it reads no files,
 * so it cannot supply block manifests either. Segments and words
 * therefore arrive in the `captions` input asset document; params
 * may still carry them (direct node use, tests) and win when both
 * are present. Manifests arrive in params from pipeline wiring; a
 * compiled plan run before that wiring lands fails at this node
 * with a no-manifests process failure instead of resolving (or
 * misreporting every cue) against invented manifests.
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
const CUES_NODE_VERSION = '3' as const;

/**
 * One exact frame count at the params boundary: a whole frame at or
 * after 0, as JSON numbers arrive, before {@link toFrame} brands it.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/** One kept segment in frame space, shared by params and the captions asset. */
const CuesSegmentSchema = z
  .strictObject({
    id: IdSchema.describe('Segment id cues anchor to, such as L04.'),
    startFrame: FrameCountSchema.describe('First frame of the segment, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the segment, exclusive.'),
  })
  .describe('One kept segment in frame space.');

/** One aligned word in frame space, shared by params and the captions asset. */
const CuesWordSchema = z
  .strictObject({
    segmentId: IdSchema.describe('Segment the word was spoken in, such as L04.'),
    text: z.string().min(1).describe('Word text exactly as spoken.'),
    startFrame: FrameCountSchema.describe('First frame of the word, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the word, exclusive.'),
  })
  .describe('One aligned word in frame space.');

/**
 * The timeline fields the node reads from its `captions` input asset
 * when params omit them: the compiler cannot know aligned words or
 * timeline-frame segments at compile time, so the asset produced by
 * the captions chain carries them. Other asset keys (the caption
 * groups themselves) are ignored here.
 */
const CuesTimelineAssetSchema = z.object({
  segments: z
    .array(CuesSegmentSchema)
    .describe('Kept segments of the timeline in frames, in timeline order.')
    .optional(),
  words: z
    .array(CuesWordSchema)
    .describe('Aligned words of the timeline in frames, in timeline order.')
    .optional(),
});

/**
 * Params of the `cues` node kind. `cues` and `markers` are the
 * compiled, frame-space edit values the compiler emits; `rate`,
 * `palette`, and `safeZone` ride along from the preset. `segments`,
 * `words`, and `manifests` are the resolution inputs compile time
 * cannot supply (see the module note): segments and words fall back
 * to the captions asset document, and cues present with no
 * manifests supplied fail at this node (see `missing-manifests`).
 * Because the node reuses the edit {@link CueSchema}, its contract
 * is the edit contract: compiled cues arrive in frames, but a
 * direct caller may still give a `seconds` anchor, which the
 * resolver converts once at this node's rate (params `rate`, else
 * the context rate). Segments, words, and markers are frame space.
 */
export const CuesParamsSchema = z.strictObject({
  // The schema module's CueSchema, reused verbatim so a future schema
  // change cannot drift the node params from the edit cue shape.
  cues: z.array(CueSchema).describe('Graphics cues placed by this edit, in edit order.'),
  segments: z
    .array(CuesSegmentSchema)
    .describe('Kept segments of the timeline in frames, in timeline order.')
    .optional(),
  words: z
    .array(CuesWordSchema)
    .describe('Aligned words of the timeline in frames, in timeline order.')
    .optional(),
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
    .describe('Block manifests by name; a cue naming none of them fails resolution.')
    .optional(),
  rate: z
    .strictObject({
      num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
      den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
    })
    .describe('Rational timeline rate the frames were converted at.')
    .optional(),
  palette: z
    .record(z.string(), z.unknown())
    .describe('Named colour tokens of the preset, written to cues.json for downstream stages.')
    .optional(),
  safeZone: z
    .string()
    .trim()
    .min(1)
    .describe('Safe-zone name from the preset graphics, such as reel, written to cues.json.')
    .optional(),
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
      // Compile time cannot know the aligned words or timeline-frame
      // segments, so params that omit them read the timeline from the
      // captions asset document instead (see the module note).
      let assetSegments: z.infer<typeof CuesTimelineAssetSchema>['segments'];
      let assetWords: z.infer<typeof CuesTimelineAssetSchema>['words'];
      if (ctx.params.segments === undefined || ctx.params.words === undefined) {
        let assetText: string;
        try {
          assetText = await readFile(captions.path, { encoding: 'utf8', signal: ctx.signal });
        } catch (error) {
          throw processFailure(
            'The captions input of the cues node could not be read.',
            'Check that the captions asset exists and is readable, then run the node again.',
            {
              reason: 'unreadable-captions',
              path: captions.path,
              detail: error instanceof Error ? error.message : 'Unknown error.',
            },
            error,
          );
        }
        let assetDocument: unknown;
        try {
          assetDocument = JSON.parse(assetText) as unknown;
        } catch (error) {
          throw processFailure(
            'The captions input of the cues node is not valid JSON.',
            'Regenerate the captions asset, or fix its JSON, then run the node again.',
            { reason: 'invalid-captions-json', path: captions.path },
            error,
          );
        }
        const parsedAsset = CuesTimelineAssetSchema.safeParse(assetDocument);
        if (!parsedAsset.success) {
          throw processFailure(
            'The captions input of the cues node carries no usable timeline.',
            'Supply segments and words in the captions asset, or in the cues node params.',
            { reason: 'invalid-captions-timeline', path: captions.path },
          );
        }
        assetSegments = parsedAsset.data.segments;
        assetWords = parsedAsset.data.words;
      }
      const segments = ctx.params.segments ?? assetSegments;
      const words = ctx.params.words ?? assetWords;
      if (segments === undefined || words === undefined) {
        throw processFailure(
          'The cues node has no timeline to resolve against.',
          'Supply segments and words in the captions asset, or in the cues node params.',
          { reason: 'missing-timeline', input: 'captions' },
        );
      }
      const rate = ctx.params.rate ?? ctx.rate;
      const context: CueResolutionContext = {
        segments: segments.map((segment) => ({
          id: segment.id,
          startFrame: toFrame(segment.startFrame),
          endFrame: toFrame(segment.endFrame),
        })),
        words: words.map((word) => ({
          segmentId: word.segmentId,
          text: word.text,
          startFrame: toFrame(word.startFrame),
          endFrame: toFrame(word.endFrame),
        })),
        markers: ctx.params.markers.map((marker) => ({
          name: marker.name,
          frame: toFrame(marker.frame),
        })),
        rate: { num: rate.num, den: rate.den },
      };
      const manifests = ctx.params.manifests ?? [];
      // No manifests is a wiring failure, not an unknown-block
      // failure: every compiled plan today carries no manifests, so
      // reporting each cue as an unknown block (with a `blocks list`
      // hint) would misname a missing wiring step as a bad cue.
      if (ctx.params.cues.length > 0 && manifests.length === 0) {
        throw processFailure(
          'The cues node has cues to resolve but no manifests were supplied.',
          'Supply the block manifests in the cues node params so the cues can be validated and timed.',
          {
            reason: 'missing-manifests',
            cueCount: ctx.params.cues.length,
          },
        );
      }
      const manifestsByName = new Map<string, (typeof manifests)[number]>();
      for (const manifest of manifests) {
        manifestsByName.set(manifest.name, manifest);
      }
      const { resolved, findings } = resolveCues(ctx.params.cues, manifestsByName, context);
      for (const resolutionFinding of findings) {
        ctx.findings.add(resolutionFinding);
      }
      const firstError = findings.find((item) => item.severity === 'error');
      if (firstError !== undefined) {
        throw new CutwrightError(firstError);
      }
      const document = {
        rate: { num: rate.num, den: rate.den },
        // Palette and safe zone are part of the output document (not
        // just cache-key inputs): downstream stages read them from
        // cues.json instead of re-deriving the preset graphics.
        ...(ctx.params.palette === undefined ? {} : { palette: ctx.params.palette }),
        ...(ctx.params.safeZone === undefined ? {} : { safeZone: ctx.params.safeZone }),
        cues: resolved.map((cue) => ({
          block: cue.block,
          layer: cue.layer,
          startFrame: cue.startFrame,
          endFrame: cue.endFrame,
          durationFrames: cue.durationFrames,
          vars: cue.vars,
          // Resolved effects ride in cues.json (task P5.13, fix
          // round finding 2) so compose-layers mounts them; without
          // them a compiled run would silently drop every effect.
          ...(cue.effects === undefined ? {} : { effects: cue.effects }),
          anchor: cue.anchor,
          cueIndex: cue.cueIndex,
        })),
      };
      const outputPath = join(ctx.tmpDir, 'cues.json');
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, {
          encoding: 'utf8',
          signal: ctx.signal,
        });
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
