import { z } from 'zod';

import { IdSchema, LayerSchema, SecondsSchema } from './common.js';

/**
 * Where a cue lands (architecture section 3.3 `at:`, feature F-44).
 *
 * Exactly one of the anchor kinds the plan names is accepted: a spoken word
 * in a segment (with an optional zero-based `occurrence` when the word
 * repeats), a segment start or, with `segmentEnd: true`, its end, an
 * absolute timeline `frame`, an absolute `seconds` time, or a named
 * `marker` from the edit's markers list. `occurrence` belongs only to the
 * word anchor and `segmentEnd` only to the segment anchor; mixing anchor
 * kinds, naming a word with no segment to look it up in, or giving only a
 * modifier is rejected, because the anchor would be ambiguous.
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
    (anchor) => {
      const hasWord = anchor.word !== undefined;
      const hasSegment = anchor.segment !== undefined;
      const wordAnchor = hasWord && hasSegment;
      const segmentAnchor = hasSegment && !hasWord;
      const anchorGroups = [
        wordAnchor,
        segmentAnchor,
        anchor.frame !== undefined,
        anchor.seconds !== undefined,
        anchor.marker !== undefined,
      ];
      const exactlyOneGroup = anchorGroups.filter((present) => present).length === 1;
      // A stray word beside another anchor still has no segment to look it up in.
      const wordHasSegment = !hasWord || hasSegment;
      const occurrenceBelongsToWord = anchor.occurrence === undefined || hasWord;
      const segmentEndBelongsToSegment = anchor.segmentEnd === undefined || segmentAnchor;
      return (
        exactlyOneGroup && wordHasSegment && occurrenceBelongsToWord && segmentEndBelongsToSegment
      );
    },
    {
      error:
        'A cue anchor needs exactly one of a word in a segment, a segment, a frame, a marker or a time.',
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
