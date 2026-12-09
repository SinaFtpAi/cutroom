import { z } from 'zod';

import { IdSchema, PathSchema, SecondsPairSchema, SecondsSchema, VersionSchema } from './common.js';
import { CueAtSchema, CueSchema } from './cues.js';

/**
 * One footage source of an edit (architecture section 3.3 `sources:`).
 */
export const SourceSchema = z.strictObject({
  id: IdSchema,
  path: PathSchema,
});

/**
 * Inferred edit-source type.
 */
export type EditSource = z.infer<typeof SourceSchema>;

/**
 * `takes:` choice of an edit: `auto` matches the transcript to the script,
 * or an explicit list of take assignments replaces the auto match.
 */
export const TakesSchema = z.strictObject({
  from: z.union([z.literal('auto'), z.array(z.record(z.string(), z.unknown()))]),
});

/**
 * Inferred takes type.
 */
export type Takes = z.infer<typeof TakesSchema>;

/**
 * One camera shot inside a segment: when it starts in source seconds, its
 * layout (`F` full or `S` second, matching the preset camera layouts) and
 * its zoom, each optional when the shot changes only one of them.
 */
export const ShotSchema = z.strictObject({
  at: SecondsSchema,
  layout: z.enum(['F', 'S']).optional(),
  zoom: z.number().positive().optional(),
});

/**
 * Inferred shot type.
 */
export type Shot = z.infer<typeof ShotSchema>;

/**
 * The expected source-time span of a segment, as recorded in section 3.3
 * `expect:` so a later cut can be proofed against the hand-made one.
 */
export const SegmentExpectSchema = z.strictObject({
  in: SecondsSchema,
  out: SecondsSchema,
});

/**
 * Inferred segment-expectation type.
 */
export type SegmentExpect = z.infer<typeof SegmentExpectSchema>;

/**
 * One inline segment of an edit: source times in seconds at the edge, the
 * setup flag, edge skips, the expected span, and its camera shots.
 */
export const SegmentSchema = z.strictObject({
  id: IdSchema,
  source: IdSchema,
  in: SecondsSchema,
  out: SecondsSchema,
  setup: z.boolean().optional(),
  skip_before_s: SecondsSchema.optional(),
  skip_after_s: SecondsSchema.optional(),
  atempo: z.number().positive().optional(),
  expect: SegmentExpectSchema.optional(),
  shots: z.array(ShotSchema).optional(),
});

/**
 * Inferred segment type.
 */
export type Segment = z.infer<typeof SegmentSchema>;

/**
 * One named time marker of an edit, in source seconds (section 3.3
 * `markers:`), addressable from a cue anchor by its `name`.
 */
export const MarkerSchema = z.strictObject({
  name: IdSchema,
  at: SecondsSchema,
});

/**
 * Inferred marker type.
 */
export type Marker = z.infer<typeof MarkerSchema>;

/**
 * One caption override group for a segment: how many words it takes, the
 * replacement text, and optional group options such as word highlights.
 * The highlight map keys highlighted words and values name preset swatches.
 */
export const CaptionOverrideGroupSchema = z.union([
  z.tuple([z.number().int().nonnegative(), z.string()]),
  z.tuple([
    z.number().int().nonnegative(),
    z.string(),
    z.strictObject({
      highlight: z.record(z.string(), z.string()),
    }),
  ]),
]);

/**
 * Inferred caption-override group type.
 */
export type CaptionOverrideGroup = z.infer<typeof CaptionOverrideGroupSchema>;

/**
 * Caption overrides of an edit (section 3.3 `captions.overrides:`), keyed
 * by segment id, each value a list of replacement caption groups.
 */
export const CaptionsOverridesSchema = z.record(z.string(), z.array(CaptionOverrideGroupSchema));

/**
 * Inferred caption-overrides type.
 */
export type CaptionsOverrides = z.infer<typeof CaptionsOverridesSchema>;

/**
 * `captions:` block of an edit: per-segment overrides of generated groups.
 */
export const EditCaptionsSchema = z.strictObject({
  overrides: CaptionsOverridesSchema,
});

/**
 * Inferred edit-captions type.
 */
export type EditCaptions = z.infer<typeof EditCaptionsSchema>;

/**
 * The music bed of an edit: a path and the source section to play, in
 * seconds, as a `[from, to]` pair when the section is picked.
 */
export const EditBedSchema = z.strictObject({
  path: PathSchema,
  section: SecondsPairSchema.optional(),
});

/**
 * Inferred edit-bed type.
 */
export type EditBed = z.infer<typeof EditBedSchema>;

/**
 * One sound effect of an edit, anchored like a cue, with its gain in
 * decibels relative to the mix.
 */
export const SfxCueSchema = z.strictObject({
  at: CueAtSchema,
  sound: z.string().trim().min(1),
  gain_db: z.number(),
});

/**
 * Inferred sound-effect cue type.
 */
export type SfxCue = z.infer<typeof SfxCueSchema>;

/**
 * `sound:` block of an edit: the music bed and the anchored effects.
 */
export const EditSoundSchema = z.strictObject({
  bed: EditBedSchema.optional(),
  sfx: z.array(SfxCueSchema).optional(),
});

/**
 * Inferred edit-sound type.
 */
export type EditSound = z.infer<typeof EditSoundSchema>;

/**
 * One export entry of an edit: a preset export name such as `reel`, or an
 * object naming a workspace export preset such as `{preset: feed45}`.
 */
export const EditExportItemSchema = z.union([
  z.string().trim().min(1),
  z.strictObject({ preset: IdSchema }),
]);

/**
 * Inferred edit-export-entry type.
 */
export type EditExportItem = z.infer<typeof EditExportItemSchema>;

/**
 * Edit spec `edit.yaml` (architecture section 3.3).
 *
 * Times are seconds at this edge; the spec compiler converts them to
 * frames once (constitution C3). `script` is optional because stories may
 * omit it, `segments` may be an inline list or a relative path to a
 * segments file, and `overrides` is a deep-merge patch over the preset.
 */
export const EditSchema = z.strictObject({
  version: VersionSchema,
  kind: z.enum(['reel', 'story']),
  preset: PathSchema,
  title: z.string().trim().min(1),
  sources: z.array(SourceSchema),
  script: PathSchema.optional(),
  takes: TakesSchema.optional(),
  choices: PathSchema.optional(),
  segments: z.union([z.array(SegmentSchema), PathSchema]).optional(),
  markers: z.array(MarkerSchema).optional(),
  captions: EditCaptionsSchema.optional(),
  cues: z.array(CueSchema).optional(),
  sound: EditSoundSchema.optional(),
  export: z.array(EditExportItemSchema).optional(),
  overrides: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Inferred edit type.
 */
export type Edit = z.infer<typeof EditSchema>;
