import { z } from 'zod';

import { IdSchema, PathSchema, SecondsPairSchema, SecondsSchema, VersionSchema } from './common.js';
import { CueAtSchema, CueSchema } from './cues.js';

// Cue effects (task P5.13) live on the cue schema in `cues.ts`; they are
// re-exported here because an edit author meets them inside the edit
// `cues:` list, so this module stays the one place that read finds.
export { CueEffectSchema } from './cues.js';
export type { CueEffect } from './cues.js';

/**
 * One footage source of an edit (architecture section 3.3 `sources:`).
 */
export const SourceSchema = z
  .strictObject({
    id: IdSchema.describe('Source id referenced by segments, such as A.'),
    path: PathSchema.describe('Footage file path, relative to the edit file.'),
  })
  .describe('One footage source of an edit: an id and its file path.');

/**
 * Inferred edit-source type.
 */
export type EditSource = z.infer<typeof SourceSchema>;

/**
 * One asset source record of an edit (task P6.10, feature F-59): a
 * non-footage asset the edit uses (music, an SFX file, b-roll, an
 * image, a font, a registry item) plus where it came from. The record
 * fields are optional at this schema boundary on purpose: an
 * incomplete record must still parse so export QA can fail it with a
 * finding that names the missing field instead of a bare schema error.
 * A record fetched with `cutwright sound fetch` carries all of them.
 */
export const AssetSourceSchema = z
  .strictObject({
    path: PathSchema.describe(
      'Asset file path or library name as the edit uses it, such as sound/sfx/click-soft.mp3.',
    ),
    kind: z
      .enum(['music', 'sfx', 'b-roll', 'image', 'font', 'registry', 'other'])
      .describe('Asset kind: music, sfx, b-roll, image, font, registry item or other.'),
    url: z
      .string()
      .trim()
      .min(1)
      .describe('Page the asset was downloaded from; omit only for own work.')
      .optional(),
    author: z
      .string()
      .trim()
      .min(1)
      .describe('Creator credited for the asset; omit only for own work.')
      .optional(),
    licence: z
      .string()
      .trim()
      .min(1)
      .describe('Licence code or spelled-out licence, such as cc0, CC BY 4.0 or own.')
      .optional(),
    credit: z
      .string()
      .trim()
      .min(1)
      .describe('Credit line written to credits.txt, exactly as the author asks for it.')
      .optional(),
    licence_url: z
      .string()
      .trim()
      .min(1)
      .describe('Licence text URL for the asset licence, when the source gives one.')
      .optional(),
  })
  .describe(
    'Source record of one non-footage asset: its path, kind, source page, author, licence and credit line.',
  );

/**
 * Inferred asset-source-record type.
 */
export type AssetSource = z.infer<typeof AssetSourceSchema>;

/**
 * `takes:` choice of an edit: `auto` matches the transcript to the script,
 * or an explicit list of take assignments replaces the auto match.
 */
export const TakesSchema = z
  .strictObject({
    from: z
      .union([
        z.literal('auto').describe('Match the transcript to the script automatically.'),
        z
          .array(z.record(z.string(), z.unknown()))
          .describe('Explicit take assignments, one record per script line.'),
      ])
      .describe('Take choice: auto matching, or an explicit list of take assignments.'),
  })
  .describe('Take choice of an edit: auto transcript-to-script matching, or explicit assignments.');

/**
 * Inferred takes type.
 */
export type Takes = z.infer<typeof TakesSchema>;

/**
 * One camera shot inside a segment: when it starts in source seconds, its
 * layout (`F` full or `S` second, matching the preset camera layouts) and
 * its zoom, each optional when the shot changes only one of them.
 */
export const ShotSchema = z
  .strictObject({
    at: SecondsSchema.describe('Source time in seconds when this shot starts.'),
    layout: z
      .enum(['F', 'S'])
      .describe('Camera layout from the preset layouts: F (full) or S (second).')
      .optional(),
    zoom: z.number().positive().describe('Zoom ratio of this shot; 1.0 means no zoom.').optional(),
  })
  .describe('One camera shot inside a segment, starting at a source time in seconds.');

/**
 * Inferred shot type.
 */
export type Shot = z.infer<typeof ShotSchema>;

/**
 * The expected source-time span of a segment, as recorded in section 3.3
 * `expect:` so a later cut can be proofed against the hand-made one.
 */
export const SegmentExpectSchema = z
  .strictObject({
    in: SecondsSchema.describe('Expected segment start in source seconds.'),
    out: SecondsSchema.describe('Expected segment end in source seconds.'),
  })
  .describe('Expected source-time span of a segment, in seconds (in and out).');

/**
 * Inferred segment-expectation type.
 */
export type SegmentExpect = z.infer<typeof SegmentExpectSchema>;

/**
 * One inline segment of an edit: source times in seconds at the edge, the
 * setup flag, edge skips, the expected span, and its camera shots.
 */
export const SegmentSchema = z
  .strictObject({
    id: IdSchema.describe('Segment id, such as L01; referenced by cues, captions and markers.'),
    source: IdSchema.describe('Id of the footage source this segment is cut from.'),
    in: SecondsSchema.describe('Segment start in source seconds.'),
    out: SecondsSchema.describe('Segment end in source seconds.'),
    setup: z
      .boolean()
      .describe(
        'Whether this is a setup segment (for example a screen recording before the talking part).',
      )
      .optional(),
    skip_before_s: SecondsSchema.describe(
      'Seconds skipped at the start of the segment.',
    ).optional(),
    skip_after_s: SecondsSchema.describe('Seconds skipped at the end of the segment.').optional(),
    atempo: z
      .number()
      .positive()
      .describe('Tempo multiplier for this segment; 1.0 keeps the original speed.')
      .optional(),
    expect: SegmentExpectSchema.describe(
      'Expected source-time span in seconds, for proofing the cut.',
    ).optional(),
    shots: z
      .array(ShotSchema.describe('One camera shot within this segment.'))
      .describe('Camera shots inside this segment, in source-time order.')
      .optional(),
  })
  .describe('One inline segment of an edit; all times are source seconds at the edge.');

/**
 * Inferred segment type.
 */
export type Segment = z.infer<typeof SegmentSchema>;

/**
 * An external segments file (`edit/segments.yaml`): the same segment
 * list `edit.yaml` may inline, held in its own file (architecture
 * section 3.3). The CLI lint and the agent output check both validate
 * a segments file against this one schema, so a file either consumer
 * accepts is accepted by the other.
 */
export const SegmentsFileSchema = z
  .array(SegmentSchema.describe('One segment: source times in seconds.'))
  .describe('External segments file: a list of segments, as edit.yaml may inline.');

/**
 * One named time marker of an edit, in source seconds (section 3.3
 * `markers:`), addressable from a cue anchor by its `name`.
 */
export const MarkerSchema = z
  .strictObject({
    name: IdSchema.describe('Marker name referenced by cue anchors, such as intro.'),
    at: SecondsSchema.describe('Marker position in source seconds.'),
  })
  .describe('One named time marker of an edit, at a source time in seconds.');

/**
 * Inferred marker type.
 */
export type Marker = z.infer<typeof MarkerSchema>;

/**
 * One caption override group for a segment: how many words it takes, the
 * replacement text, and optional group options such as word highlights.
 * The highlight map keys highlighted words and values name preset swatches.
 */
export const CaptionOverrideGroupSchema = z
  .union([
    z.tuple([
      z.number().int().nonnegative().describe('How many words this caption group takes.'),
      z.string().describe('Replacement caption text for this group.'),
    ]),
    z.tuple([
      z.number().int().nonnegative().describe('How many words this caption group takes.'),
      z.string().describe('Replacement caption text for this group.'),
      z
        .strictObject({
          highlight: z
            .record(z.string(), z.string())
            .describe(
              'Highlighted words mapped to preset highlight swatch names (bad, safe, blue, brand).',
            ),
        })
        .describe('Group options; highlight maps words to preset swatch names.'),
    ]),
  ])
  .describe(
    'One caption override group: word count, replacement text, and optional word highlights by swatch name.',
  );

/**
 * Inferred caption-override group type.
 */
export type CaptionOverrideGroup = z.infer<typeof CaptionOverrideGroupSchema>;

/**
 * Caption overrides of an edit (section 3.3 `captions.overrides:`), keyed
 * by segment id, each value a list of replacement caption groups.
 */
export const CaptionsOverridesSchema = z
  .record(
    z.string(),
    z
      .array(CaptionOverrideGroupSchema.describe('One replacement caption group for a segment.'))
      .describe('Replacement caption groups for one segment, in order.'),
  )
  .describe('Caption overrides keyed by segment id, each a list of replacement caption groups.');

/**
 * Inferred caption-overrides type.
 */
export type CaptionsOverrides = z.infer<typeof CaptionsOverridesSchema>;

/**
 * `captions:` block of an edit: per-segment overrides of generated groups.
 */
export const EditCaptionsSchema = z
  .strictObject({
    overrides: CaptionsOverridesSchema.describe(
      'Per-segment caption group overrides, keyed by segment id.',
    ),
  })
  .describe('Caption overrides of an edit: per-segment replacements of generated caption groups.');

/**
 * Inferred edit-captions type.
 */
export type EditCaptions = z.infer<typeof EditCaptionsSchema>;

/**
 * The music bed of an edit: a path and the source section to play, in
 * seconds, as a `[from, to]` pair when the section is picked.
 */
export const EditBedSchema = z
  .strictObject({
    path: PathSchema.describe('Music bed audio file path, relative to the edit file.'),
    section: SecondsPairSchema.describe(
      'Section of the bed to play as a [from, to] pair in seconds.',
    ).optional(),
  })
  .describe('Music bed of an edit: a file path and the section to play, in seconds.');

/**
 * Inferred edit-bed type.
 */
export type EditBed = z.infer<typeof EditBedSchema>;

/**
 * One sound effect of an edit, anchored like a cue, with its gain in
 * decibels relative to the mix.
 */
export const SfxCueSchema = z
  .strictObject({
    at: CueAtSchema.describe('Anchor where this sound effect lands.'),
    sound: z.string().trim().min(1).describe('Sound effect name or path, such as click-soft.'),
    gain_db: z.number().describe('Gain of this effect in decibels (dB) relative to the mix.'),
  })
  .describe('One sound effect of an edit, anchored like a cue, with its gain in decibels.');

/**
 * Inferred sound-effect cue type.
 */
export type SfxCue = z.infer<typeof SfxCueSchema>;

/**
 * `sound:` block of an edit: the music bed and the anchored effects.
 */
export const EditSoundSchema = z
  .strictObject({
    bed: EditBedSchema.describe('Music bed of this edit.').optional(),
    sfx: z
      .array(SfxCueSchema.describe('One anchored sound effect.'))
      .describe('Anchored sound effects of this edit.')
      .optional(),
  })
  .describe('Sound block of an edit: the music bed and the anchored sound effects.');

/**
 * Inferred edit-sound type.
 */
export type EditSound = z.infer<typeof EditSoundSchema>;

/**
 * A still-image card composited over the picture for a window of the
 * timeline (task P6.09 fix round, finding 3): the card file path plus
 * its placement. Times are output-timeline seconds at this edge (the
 * compiler converts them to frames once, constitution C3); geometry
 * is output pixels. The node needs both a window and a position the
 * card fits in, so the compiler refuses a window ending at or before
 * its start.
 */
export const EditOverlaySchema = z
  .strictObject({
    card: PathSchema.describe(
      'Card image file path, relative to the edit file, composited over the picture.',
    ),
    start_s: SecondsSchema.describe(
      'First output-timeline second the card shows; defaults to 0.',
    ).optional(),
    end_s: SecondsSchema.describe(
      'First output-timeline second after the card stops showing; defaults to the timeline end.',
    ).optional(),
    x: z.number().int().nonnegative().describe('Card left edge in output pixels.').optional(),
    y: z.number().int().nonnegative().describe('Card top edge in output pixels.').optional(),
    width: z.number().int().positive().describe('Card width in output pixels.').optional(),
    height: z.number().int().positive().describe('Card height in output pixels.').optional(),
  })
  .describe(
    'One still-image overlay card: a card file over the picture between two output-timeline seconds.',
  );

/**
 * Inferred edit-overlay type.
 */
export type EditOverlay = z.infer<typeof EditOverlaySchema>;

/**
 * One YouTube chapter of an edit (task P14.01, feature F-140): a
 * title and its start time on the output timeline in seconds at this
 * edge. Chapters sit on the rough cut and land in the export
 * metadata; the first chapter must start at 0 and starts must
 * strictly increase, which the `chapters` list schema below enforces
 * for the whole edit so a bad list fails lint before any render.
 */
export const ChapterSchema = z
  .strictObject({
    title: z
      .string()
      .trim()
      .min(1)
      .describe('Chapter title shown on the rough cut and in the export metadata.'),
    at: SecondsSchema.describe(
      'Chapter start in seconds on the output timeline; the first chapter starts at 0.',
    ),
  })
  .describe('One YouTube chapter: a title and its output-timeline start in seconds.');

/**
 * Inferred chapter type.
 */
export type Chapter = z.infer<typeof ChapterSchema>;

/**
 * Checks that a chapter list starts at 0 and strictly increases, the
 * two rules YouTube itself imposes on chapter timestamps. Shared by
 * the edit schema only: the chapters node re-checks the same rules in
 * frames against the probed duration, because the edit schema cannot
 * know the finished video length.
 *
 * @param chapters - Chapter list a schema parsed.
 * @returns True when the list is non-empty, starts at 0 and increases.
 */
function chaptersStartAtZeroAndIncrease(chapters: readonly Chapter[]): boolean {
  if (chapters.length === 0) {
    return false;
  }
  let previousAt = -1;
  for (const chapter of chapters) {
    if (chapter.at <= previousAt) {
      return false;
    }
    previousAt = chapter.at;
  }
  return chapters[0]?.at === 0;
}

/**
 * One export entry of an edit: a preset export name such as `reel`, or an
 * object naming a workspace export preset such as `{preset: feed45}`.
 */
export const EditExportItemSchema = z
  .union([
    z.string().trim().min(1).describe('An export profile name, such as reel.'),
    z
      .strictObject({
        preset: IdSchema.describe('Workspace export preset name, such as feed45.'),
      })
      .describe('An export by workspace preset name.'),
  ])
  .describe('One export entry: an export profile name, or an object naming an export preset.');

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
export const EditSchema = z
  .strictObject({
    version: VersionSchema.describe('Schema version of this edit file; only version 1 exists.'),
    kind: z
      .enum(['reel', 'story', 'youtube'])
      .describe(
        'Edit kind: reel, story or youtube (long-form 16:9 with chapters and a thumbnail).',
      ),
    preset: PathSchema.describe('Preset path for this edit, such as demo/reel.'),
    title: z.string().trim().min(1).describe('Human-readable title of this edit.'),
    sources: z
      .array(SourceSchema.describe('One footage source: id and file path.'))
      .describe('Footage sources this edit cuts from.'),
    asset_sources: z
      .array(AssetSourceSchema.describe('One asset source record: path, kind, licence and credit.'))
      .describe(
        'Source records for every non-footage asset this edit uses (music, SFX, b-roll, images, fonts, registry items); export QA fails an asset with no record or a licence the preset does not allow.',
      )
      .optional(),
    script: PathSchema.describe(
      'Numbered-lines script file for takes matching; stories may omit it.',
    ).optional(),
    takes: TakesSchema.describe('Take choice: auto matching or explicit assignments.').optional(),
    choices: PathSchema.describe('Choices file written by the picks gate.').optional(),
    segments: z
      .union([
        z
          .array(SegmentSchema.describe('One segment: source times in seconds.'))
          .describe('Inline segment list; all times are source seconds.'),
        PathSchema.describe('Path to a segments file, relative to the edit file.'),
      ])
      .describe('Segments as an inline list, or a path to a segments file.')
      .optional(),
    markers: z
      .array(MarkerSchema.describe('One named marker at a source time in seconds.'))
      .describe('Optional named time markers in source seconds.')
      .optional(),
    captions: EditCaptionsSchema.describe('Per-segment caption overrides.').optional(),
    cues: z
      .array(CueSchema.describe('One graphics cue: block, anchor and layer.'))
      .describe('Graphics cues placed by this edit.')
      .optional(),
    sound: EditSoundSchema.describe('Music bed and anchored sound effects.').optional(),
    overlay: EditOverlaySchema.describe(
      'Still-image card composited over the picture for part of the timeline.',
    ).optional(),
    chapters: z
      .array(ChapterSchema.describe('One YouTube chapter: title and output-timeline start.'))
      .min(1)
      .refine(chaptersStartAtZeroAndIncrease, {
        error: 'chapters must start at 0 and their at values must strictly increase',
      })
      .describe(
        'Chapters are only allowed on YouTube edits. Starts are output-timeline seconds, beginning at 0 and strictly increasing.',
      )
      .optional(),
    export: z
      .array(EditExportItemSchema.describe('One export entry: a profile name or an export preset.'))
      .describe('Exports to make from this edit, such as reel.')
      .optional(),
    overrides: z
      .record(z.string(), z.unknown())
      .describe('Deep-merged overrides over the resolved preset, keyed like preset sections.')
      .optional(),
  })
  .superRefine((edit, context) => {
    if (edit.chapters !== undefined && edit.kind !== 'youtube') {
      context.addIssue({
        code: 'custom',
        path: ['chapters'],
        message: 'Chapters are only allowed when kind is youtube.',
      });
    }
  })
  .describe(
    'Edit spec (edit.yaml); times are source seconds at the edge and the compiler converts them to frames once.',
  )
  // Zod does not translate the cross-field refinement into JSON Schema.
  .meta({ dependentSchemas: { chapters: { properties: { kind: { const: 'youtube' } } } } });

/**
 * Inferred edit type.
 */
export type Edit = z.infer<typeof EditSchema>;
