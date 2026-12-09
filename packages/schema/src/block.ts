import { z } from 'zod';

import { IdSchema, LayerSchema, SecondsSchema, VersionSchema } from './common.js';

/**
 * One typed variable of a graphics block (architecture section 3.4).
 *
 * `default` stays `unknown` because its type follows `type` (a number for
 * `number`, a listed value for `enum`); `values` is the allowed list of an
 * `enum` variable. A variable the manifest does not name is an error at
 * cue-validation time, not something this schema can know.
 */
export const BlockVariableSchema = z.strictObject({
  id: IdSchema,
  type: z.enum(['string', 'number', 'boolean', 'enum', 'color']),
  default: z.unknown().optional(),
  description: z.string().optional(),
  values: z.array(z.string()).optional(),
});

/**
 * Inferred block-variable type.
 */
export type BlockVariable = z.infer<typeof BlockVariableSchema>;

/**
 * Duration rule of a block: a minimum on-screen time in seconds, and a
 * default duration that is either seconds or `until_segment_end`.
 */
export const BlockDurationSchema = z.strictObject({
  min_s: SecondsSchema,
  default: z.union([SecondsSchema, z.literal('until_segment_end')]),
});

/**
 * Inferred block-duration type.
 */
export type BlockDuration = z.infer<typeof BlockDurationSchema>;

/**
 * Block manifest `blocks/<group>/<name>/block.yaml` (architecture section
 * 3.4). `safe_zone` is true when the block must respect the export safe
 * zone, or names the zone it respects, as preset graphics blocks do.
 */
export const BlockManifestSchema = z.strictObject({
  version: VersionSchema,
  name: z.string().trim().min(1),
  description: z.string(),
  layer: z.array(LayerSchema).min(1),
  duration: BlockDurationSchema,
  variables: z.array(BlockVariableSchema),
  safe_zone: z.union([z.boolean(), IdSchema]).optional(),
  composition: z.string().trim().min(1),
});

/**
 * Inferred block-manifest type.
 */
export type BlockManifest = z.infer<typeof BlockManifestSchema>;
