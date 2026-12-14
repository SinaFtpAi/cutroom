import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

import { X264_PRESET_NAMES, executeProfileEncode } from './encode.js';
import type { X264PresetName } from './encode.js';

/**
 * The `base` node kind at its profile size (task P8.08): the base
 * picture the matte and camera steps read, sized by the render
 * profile. Draft sizes the base at proxy scale (the derived 720p
 * size, never upscaled) so matte, camera and reframe previews run
 * on the small picture; final sizes it at the explicit preset
 * pair. Either way the frame count equals the timeline frames,
 * because sizes change in the profiles, never timing.
 *
 * The camera-row warp that renders the base from camera rows is
 * task P4.07's work and lands on top of this sizing step; until it
 * lands this kind encodes its wired picture at the profile size
 * with dense keyframes (a one-second GOP, the master encode habit
 * of `packages/media/src/encode.ts`) so downstream steps can scrub
 * it like a master. The encode itself is the shared profile encode
 * in `packages/nodes/src/encode.ts`.
 */

/**
 * Memory cap for one base encode, in megabytes. Mirrors the
 * compiler's planned `base` entry in `packages/core/src/compile.ts`
 * (1024 MB); the encode decodes one stream at its profile size.
 */
export const BASE_MEMORY_MB = 1024;

/**
 * Version of the `base` node kind; bumped when its output can
 * change, and part of every cache key and produced asset provenance.
 */
const BASE_NODE_VERSION = '1' as const;

/**
 * x264 CRF of a final base encode: the media master preset's
 * near-lossless quality (`packages/media/src/encode.ts`), because
 * matte and camera steps read this picture before the delivery
 * encode. A draft base uses the draft CRF of the profile encode.
 */
const BASE_FINAL_CRF = 12;

/**
 * x264 CRF of a draft base encode: the profile draft CRF, legible
 * at proxy scale for previews (see `packages/nodes/src/encode.ts`).
 */
const BASE_DRAFT_CRF = 23;

/**
 * Params of the `base` node kind: the render profile, the target
 * size as an explicit pair (the preset size for `final`), and the
 * x264 encode preset. Unset sizes derive from the input picture
 * and unset presets from the profile defaults (draft `veryfast`,
 * final `medium`, the ffmpeg default the master preset uses). The
 * size pair is refused half-given, since one side alone would
 * stretch the base picture.
 */
export const BaseParamsSchema = z
  .strictObject({
    profile: z
      .enum(['draft', 'final'])
      .default('final')
      .describe('Render profile: draft at proxy scale, or final at the preset size.'),
    width: z.number().int().positive().optional().describe('Target width in pixels.'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    encodePreset: z
      .enum(X264_PRESET_NAMES)
      .optional()
      .describe('x264 encode preset overriding the profile default.'),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error: 'Profile target size needs both width and height, or neither; pass both or omit both.',
    path: ['width'],
  });

/**
 * Parsed params of the `base` node kind.
 */
export type BaseParams = z.infer<typeof BaseParamsSchema>;

/**
 * Creates the `base` node kind.
 *
 * @returns The `base` node kind.
 */
export function createBaseNode(): NodeKind<BaseParams, { video: 'video' }> {
  return {
    kind: 'base',
    version: BASE_NODE_VERSION,
    params: BaseParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    // One decode of the wired picture at its profile size (C9): it
    // holds the heavy slot while it encodes, and one 4K decoder
    // while the source decodes. The compiler's planned entry
    // budgets this kind at the same 1024 MB.
    resources: { heavy: true, memoryMb: BASE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<BaseParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw new CutroomError(
          finding('CR-E2001', {
            message: 'The base node has no video input.',
            hint: 'Connect a video asset to the video input of the base node.',
            data: { reason: 'missing-input', input: 'video' },
          }),
        );
      }
      const isDraft = ctx.params.profile === 'draft';
      // The final default preset stays `medium` (the master
      // preset's implicit ffmpeg default) rather than the delivery
      // `slow`: the base is an intermediate other steps read, and
      // its CRF, not its preset, carries the quality.
      const encodePreset: X264PresetName =
        ctx.params.encodePreset ?? (isDraft ? 'veryfast' : 'medium');
      const asset = await executeProfileEncode({
        source: video,
        profile: ctx.params.profile,
        width: ctx.params.width,
        height: ctx.params.height,
        encodePreset,
        crf: isDraft ? BASE_DRAFT_CRF : BASE_FINAL_CRF,
        denseKeyframes: true,
        memoryMb: BASE_MEMORY_MB,
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        findings: ctx.findings,
        log: ctx.log,
        kind: 'base',
        kindVersion: BASE_NODE_VERSION,
        outputName: 'base.mp4',
      });
      return { video: asset };
    },
  };
}

/**
 * The `base` node kind: the shared instance planners register.
 */
export const baseNode: NodeKind<BaseParams, { video: 'video' }> = createBaseNode();
