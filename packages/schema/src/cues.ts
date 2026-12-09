import { z } from 'zod';

import { IdSchema, LayerSchema, SecondsSchema } from './common.js';

/**
 * Where a cue lands (architecture section 3.3 `at:`, feature F-44).
 *
 * Exactly the anchor kinds the plan names are accepted: a spoken word in a
 * segment (with an optional zero-based `occurrence` when the word repeats),
 * a segment start or, with `segmentEnd: true`, its end, an absolute
 * timeline `frame`, an absolute `seconds` time, or a named `marker` from
 * the edit's markers list. An empty anchor is meaningless and is rejected,
 * as is a word with no segment to look it up in.
 */
export const CueAtSchema = z
  .strictObject({
    word: z.string().trim().min(1).optional(),
    segment: IdSchema.optional(),
    occurrence: z.number().int().nonnegative().optional(),
    segmentEnd: z.boolean().optional(),
    frame: z.number().int().nonnegative().optional(),
    seconds: SecondsSchema.optional(),
    marker: IdSchema.optional(),
  })
  .refine(
    (anchor) =>
      Object.keys(anchor).length > 0 && (anchor.word === undefined || anchor.segment !== undefined),
    {
      error: 'A cue anchor needs a word in a segment, a segment, a frame, a marker or a time.',
    },
  );

/**
 * Inferred cue-anchor type.
 */
export type CueAt = z.infer<typeof CueAtSchema>;

/**
 * One graphics cue placed by an edit (architecture section 3.3 `cues:`):
 * a block manifest name, its anchor, its layer, and block variables.
 */
export const CueSchema = z.strictObject({
  block: z.string().trim().min(1),
  at: CueAtSchema,
  layer: LayerSchema,
  vars: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Inferred cue type.
 */
export type Cue = z.infer<typeof CueSchema>;

/**
 * A standalone cue list file, the `cues` target of `cutroom schema cues`.
 */
export const CuesSchema = z.array(CueSchema);

/**
 * Inferred cue-list type.
 */
export type Cues = z.infer<typeof CuesSchema>;
