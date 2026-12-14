import { z } from 'zod';

import { IdSchema, LayerSchema, SecondsSchema, VersionSchema } from './common.js';

/**
 * One typed variable of a graphics block (architecture section 3.4).
 *
 * `default` stays `unknown` because its type follows `type` (a number for
 * `number`, a listed value for `enum`); `values` is the allowed list of an
 * `enum` variable. A variable the manifest does not name is an error at
 * cue-validation time, not something this schema can know. A `media`
 * variable takes a media-store hash (task P5.13) and is resolved to a
 * root-relative asset path when the layer page is generated.
 */
export const BlockVariableSchema = z
  .strictObject({
    id: IdSchema.describe('Variable id as written in cue vars, such as from or to.'),
    type: z
      .enum(['string', 'number', 'boolean', 'enum', 'color', 'media'])
      .describe(
        'Variable type: string, number, boolean, enum (values list), color, or media (a media-store hash).',
      ),
    default: z
      .unknown()
      .describe(
        'Default value used when a cue does not set this variable; follows the variable type.',
      )
      .optional(),
    description: z.string().describe('Human-readable description of this variable.').optional(),
    values: z
      .array(z.string().describe('One allowed enum value name.'))
      .describe('Allowed values for an enum variable, such as the highlight swatch names.')
      .optional(),
  })
  .describe('One typed variable of a graphics block.');

/**
 * Inferred block-variable type.
 */
export type BlockVariable = z.infer<typeof BlockVariableSchema>;

/**
 * Duration rule of a block: a minimum on-screen time in seconds, and a
 * default duration that is either seconds or `until_segment_end`.
 */
export const BlockDurationSchema = z
  .strictObject({
    min_s: SecondsSchema.describe('Minimum on-screen time in seconds.'),
    default: z
      .union([
        SecondsSchema.describe('Default on-screen duration in seconds.'),
        z
          .literal('until_segment_end')
          .describe('Default duration: show until the anchored segment ends.'),
      ])
      .describe('Default duration in seconds, or until_segment_end.'),
  })
  .describe('Duration rule of a block: a minimum time in seconds and a default duration.');

/**
 * Inferred block-duration type.
 */
export type BlockDuration = z.infer<typeof BlockDurationSchema>;

/**
 * One `<audio>` element of a block composition, listed in the manifest
 * (architecture section 3.4, task P5.13): the mix places it at the
 * cue's frame with `gain_db`, never dropping it. `gain_db` defaults to
 * 0 dB (unity) at placement time when a manifest omits it.
 */
export const BlockSoundSchema = z
  .strictObject({
    id: IdSchema.describe('Audio element id in the composition, such as whoosh.'),
    gain_db: z
      .number()
      .describe('Gain of this sound in decibels (dB) relative to the mix.')
      .optional(),
  })
  .describe(
    'One <audio> element of a block: its composition id and optional mix gain in decibels.',
  );

/**
 * Inferred block-sound type.
 */
export type BlockSound = z.infer<typeof BlockSoundSchema>;

/**
 * Block manifest `blocks/<group>/<name>/block.yaml` (architecture section
 * 3.4). `safe_zone` is true when the block must respect the export safe
 * zone, or names the zone it respects, as preset graphics blocks do.
 */
export const BlockManifestSchema = z
  .strictObject({
    version: VersionSchema.describe(
      'Schema version of this block manifest; only version 1 exists.',
    ),
    name: z.string().trim().min(1).describe('Block manifest name, such as series/counter.'),
    description: z
      .string()
      .describe('What this block does, in one or two sentences for cue writers.'),
    layer: z
      .array(LayerSchema.describe('A graphics layer this block may render on.'))
      .min(1)
      .describe('Graphics layers this block may be placed on.'),
    duration: BlockDurationSchema.describe('Minimum and default on-screen durations in seconds.'),
    variables: z
      .array(BlockVariableSchema.describe('One typed variable of this block.'))
      .describe('Typed variables a cue may set for this block.'),
    safe_zone: z
      .union([z.boolean(), IdSchema])
      .describe(
        'Whether this block must respect the export safe zone (true), or the safe-zone name it respects.',
      )
      .optional(),
    sounds: z
      .array(BlockSoundSchema.describe('One <audio> element of this block.'))
      .describe('The block composition audio elements, placed in the mix at the cue time.')
      .optional(),
    composition: z
      .string()
      .trim()
      .min(1)
      .describe('HyperFrames composition file name inside the block folder.'),
  })
  .describe(
    'Block manifest (block.yaml) declaring a graphics block, its layers, duration and variables.',
  );

/**
 * Inferred block-manifest type.
 */
export type BlockManifest = z.infer<typeof BlockManifestSchema>;
