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
    word: z
      .string()
      .trim()
      .min(1)
      .describe('Spoken word the cue lands on; needs segment to look the word up in.')
      .optional(),
    segment: IdSchema.describe('Segment id the cue lands in or on.').optional(),
    occurrence: z
      .number()
      .int()
      .nonnegative()
      .describe('Zero-based occurrence when the anchored word repeats in the segment.')
      .optional(),
    segmentEnd: z
      .boolean()
      .describe('Whether a segment anchor means the segment end instead of its start.')
      .optional(),
    frame: z
      .number()
      .int()
      .nonnegative()
      .describe('Absolute timeline frame the cue lands on.')
      .optional(),
    seconds: SecondsSchema.describe(
      'Absolute timeline time in seconds the cue lands on.',
    ).optional(),
    marker: IdSchema.describe('Name of a marker from the edit markers list.').optional(),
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
  )
  .describe(
    'Where a cue lands: exactly one anchor kind (a word in a segment, a segment, a frame, seconds, or a marker).',
  );

/**
 * Inferred cue-anchor type.
 */
export type CueAt = z.infer<typeof CueAtSchema>;

/**
 * One registry component applied to a cue as an effect (task P5.13):
 * camera moves, text effects, and textures installed by
 * `cutroom blocks add` under `compositions/components/`, carried on
 * the cue so the composition generator can merge them into the cue
 * scene with prefixed ids. `vars` are validated against the
 * component manifest exactly like block variables.
 */
export const CueEffectSchema = z
  .strictObject({
    component: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Registry component name applied as an effect, such as camera-shake or registry/camera-shake.',
      ),
    vars: z
      .record(z.string(), z.unknown())
      .describe('Component variable values; each key must be a variable of the component manifest.')
      .optional(),
  })
  .describe('One registry component applied to a cue as an effect, with its variables.');

/**
 * Inferred cue-effect type.
 */
export type CueEffect = z.infer<typeof CueEffectSchema>;

/**
 * One graphics cue placed by an edit (architecture section 3.3 `cues:`):
 * a block manifest name, its anchor, its layer, and block variables.
 */
export const CueSchema = z
  .strictObject({
    block: z
      .string()
      .trim()
      .min(1)
      .describe('Graphics block manifest name placed by this cue, such as series/counter.'),
    at: CueAtSchema.describe('Anchor where this cue lands.'),
    layer: LayerSchema.describe('Graphics layer this cue renders on.'),
    vars: z
      .record(z.string(), z.unknown())
      .describe('Block variable values; each key must be a variable of the block manifest.')
      .optional(),
    enabled: z
      .boolean()
      .describe('Whether this cue renders; false excludes it from the compiled cues.')
      .optional(),
    effects: z
      .array(CueEffectSchema.describe('One registry component applied to this cue as an effect.'))
      .describe('Registry components merged into this cue scene as effects.')
      .optional(),
  })
  .describe('One graphics cue placed by an edit: block, anchor, layer and block variables.');

/**
 * Inferred cue type.
 */
export type Cue = z.infer<typeof CueSchema>;

/**
 * A standalone cue list file, the `cues` target of `cutroom schema cues`.
 */
export const CuesSchema = z
  .array(CueSchema.describe('One graphics cue: block, anchor, layer and variables.'))
  .describe('A standalone list of graphics cues.');

/**
 * Inferred cue-list type.
 */
export type Cues = z.infer<typeof CuesSchema>;
