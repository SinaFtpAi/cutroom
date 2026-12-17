import { z } from 'zod';

import {
  IdSchema,
  PathSchema,
  PositiveIntSchema,
  SecondsPairSchema,
  SecondsSchema,
  VersionSchema,
} from './common.js';
import { StationListSchema } from './station.js';

export * from './preset-audio.js';
export * from './preset-render.js';
import {
  BedPresetSchema,
  MasterPresetSchema,
  ReviewPresetSchema,
  SoundPresetSchema,
  TranscribePresetSchema,
  VoicePresetSchema,
  YoutubePresetSchema,
} from './preset-audio.js';
import { NodesPresetSchema, RenderPresetSchema } from './preset-render.js';

/**
 * `creator:` identity block of a preset (architecture section 3.2).
 */
export const CreatorIdentitySchema = z
  .strictObject({
    id: IdSchema.describe(
      'Creator id, matching the creator folder name under the presets directory.',
    ),
    display_name: z
      .string()
      .trim()
      .min(1)
      .describe('Creator display name shown to viewers, in the creator language.')
      .optional(),
    handle: z
      .string()
      .trim()
      .min(1)
      .describe('Creator social handle without the leading at sign.')
      .optional(),
  })
  .describe('Identity of the creator this preset belongs to.');

/**
 * Inferred creator identity type.
 */
export type CreatorIdentity = z.infer<typeof CreatorIdentitySchema>;

/**
 * `format:` output size, frame rate and export profile of a preset.
 */
export const PresetFormatSchema = z
  .strictObject({
    width: PositiveIntSchema.describe('Output width in pixels.'),
    height: PositiveIntSchema.describe('Output height in pixels.'),
    fps: z
      .number()
      .positive()
      .describe('Output frame rate in frames per second (fps); may be fractional for NTSC rates.'),
    export: IdSchema.describe(
      'Export profile name of this preset, such as reel for a vertical reel.',
    ),
  })
  .describe('Output size in pixels, frame rate in fps, and export profile of a preset.');

/**
 * Inferred preset format type.
 */
export type PresetFormat = z.infer<typeof PresetFormatSchema>;

/**
 * `language:` display-language choices of a preset (constitution C8).
 */
export const PresetLanguageSchema = z
  .strictObject({
    ui: z
      .string()
      .trim()
      .min(1)
      .describe('Language code for user-visible text of this preset, such as fa for Persian.'),
    digits: z
      .enum(['persian', 'latin'])
      .describe('Digit system for numbers in captions and cards: persian digits or latin digits.'),
    latin_terms: z
      .string()
      .trim()
      .min(1)
      .describe(
        'How Latin terms inside other-language text are written, such as latin to keep them as-is.',
      ),
  })
  .describe('Display-language choices of a preset (constitution C8).');

/**
 * Inferred preset language type.
 */
export type PresetLanguage = z.infer<typeof PresetLanguageSchema>;

/**
 * `text:` user-visible text rules of a preset. P14.08 moves the dash ban
 * of constitution C8 behind this key: `ban_dashes` defaults on for a
 * Persian (`fa`) preset and off otherwise, so other languages may keep
 * their own dash style. The key stays optional in a layer because the
 * default depends on the resolved `language.ui`, which a layer may set
 * separately (ruling LA-1).
 */
export const TextPresetSchema = z
  .strictObject({
    ban_dashes: z
      .boolean()
      .describe(
        'Whether em and en dashes in user-visible text are findings; defaults on for fa and off otherwise.',
      )
      .optional(),
  })
  .describe('User-visible text rules, such as the dash ban.');

/**
 * Inferred preset text rules type.
 */
export type TextPreset = z.infer<typeof TextPresetSchema>;

/**
 * `cut:` silence-cut settings of a preset; ranges are `[min, max]` seconds.
 *
 * The base preset defaults of architecture section 3.2 are carried as
 * JSON Schema `default` annotations (via `.meta`) rather than parse-time
 * zod defaults, because a preset layer may set only the sections it
 * changes (ruling LA-1) and filling defaults while parsing would shadow
 * parent layers during the deep merge in task P1.06.
 * TODO(#P1.06|lane-a): re-check these annotations against
 * `presets/base/{reel,story}.yaml`; fix when those files land.
 */
export const CutPresetSchema = z
  .strictObject({
    gap_s: SecondsPairSchema.describe(
      'Silence gap range in seconds that is cut between sentences; shorter silences are kept.',
    ).meta({ default: [0.12, 0.18] }),
    chapter_gap_s: SecondsPairSchema.describe(
      'Silence gap range in seconds that is cut at chapter boundaries.',
    ).meta({ default: [0.3, 0.4] }),
    handle_in_s: SecondsSchema.describe('Seconds of audio kept before a kept segment starts.').meta(
      { default: 0.1 },
    ),
    handle_out_s: SecondsSchema.describe('Seconds of audio kept after a kept segment ends.').meta({
      default: 0.2,
    }),
    silence_db: z
      .number()
      .describe('Silence threshold in decibels (dB); audio below this level counts as silence.')
      .meta({ default: -40 }),
    silence_min_s: SecondsSchema.describe(
      'Minimum silence duration in seconds before it counts as a cuttable gap.',
    ).meta({ default: 0.12 }),
    join_fade_s: SecondsSchema.describe(
      'Fade duration in seconds at each join between kept segments.',
    ).meta({ default: 0.008 }),
    setup_atempo: z
      .number()
      .positive()
      .describe('Tempo multiplier for setup segments; 1.0 keeps the original speed.')
      .meta({ default: 1 }),
  })
  .describe('Silence-cut settings of a preset; all ranges are [min, max] seconds.');

/**
 * Inferred cut preset type.
 */
export type CutPreset = z.infer<typeof CutPresetSchema>;

/**
 * `camera:` layouts, drift and anchor of a preset. A layout value is still
 * an open record here: its keys (zoom, anchor offsets) are completed with
 * the camera work in P1.05 and the base presets, and freezing invented keys
 * now would only have to be broken later.
 */
export const CameraPresetSchema = z
  .strictObject({
    layouts: z
      .record(
        z.string(),
        z
          .record(z.string(), z.unknown())
          .describe('Settings of one camera layout, such as its zoom and anchor offsets.'),
      )
      .describe(
        'Camera layouts by id (for example F for full and S for second), each with its own settings.',
      ),
    drift: z
      .strictObject({
        rate: SecondsSchema.describe('Camera drift rate for the slow zoom move.'),
        cap: SecondsSchema.describe('Maximum camera drift, in the same unit as rate.'),
      })
      .describe('Slow camera drift (zoom move) applied within a shot.'),
    anchor: z.string().trim().min(1).describe('What the camera anchors on, such as head.'),
  })
  .describe('Camera layouts, drift and anchor of a preset.');

/**
 * Inferred camera preset type.
 */
export type CameraPreset = z.infer<typeof CameraPresetSchema>;

/**
 * Normalized skin rectangle inside the frame, as frame fractions, for the
 * preset `grade.skin_region` key: the face box the skin check measures
 * instead of its centre-box fallback. The corners must stay inside the
 * frame, exactly as the grade node's `skinRegion` param requires.
 *
 * Keep in step with `SkinRegionSchema` in
 * `packages/nodes/src/grade.ts`, which spells the same geometry, bounds
 * and inside-frame refine for the node param. The two copies stay
 * separate because `@cutwright/nodes` does not depend on
 * `@cutwright/schema` (review P4.05 finding 8); change the bounds or the
 * refine in both places or neither.
 */
export const GradeSkinRegionPresetSchema = z
  .strictObject({
    x: z
      .number()
      .min(0)
      .max(1)
      .describe('Left edge of the skin rectangle as a frame fraction, 0 to 1.'),
    y: z
      .number()
      .min(0)
      .max(1)
      .describe('Top edge of the skin rectangle as a frame fraction, 0 to 1.'),
    width: z
      .number()
      .gt(0)
      .max(1)
      .describe('Width of the skin rectangle as a frame fraction, 0 to 1.'),
    height: z
      .number()
      .gt(0)
      .max(1)
      .describe('Height of the skin rectangle as a frame fraction, 0 to 1.'),
  })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    error: 'skin_region must lie within the frame',
  })
  .describe('Normalized skin rectangle inside the frame, as frame fractions.');

/**
 * Inferred grade skin region preset type.
 */
export type GradeSkinRegionPreset = z.infer<typeof GradeSkinRegionPresetSchema>;

/**
 * `grade:` input colour space, optional LUT and look, and the skin check.
 * `lut` and `look` are explicitly nullable in section 3.2, not absent.
 *
 * The numeric look keys (`saturation`, `s_curve_gain`, `warm_skin`,
 * `exposure_stops`, `denoise`, `skin_luma_min`, `skin_luma_max`,
 * `skin_region`) are optional so existing preset layers that set only
 * the section 3.2 keys stay valid: a layer that omits one inherits the
 * grade node's default for it (neutral look, skin range 0.15 to 0.75,
 * centre-box skin region), and the compiler passes through only the
 * keys the resolved preset actually sets. `exposure_stops` applies
 * only to the HLG and Apple Log technical bases; Rec.709 input is
 * already display-referred, so it is ignored there.
 */
const GradePresetObjectSchema = z.strictObject({
  input: z
    .string()
    .trim()
    .min(1)
    .describe('Input colour space of the footage, such as auto to detect it.'),
  lut: z
    .union([PathSchema, z.null()])
    .describe(
      'Optional LUT file path, or null when no LUT is applied. A relative path resolves against the edit folder at compile time, like other edit paths; an absolute path passes through unchanged.',
    ),
  look: z
    .union([z.string().trim().min(1), z.null()])
    .describe('Optional named look to apply, or null for no look.'),
  skin_check: z
    .boolean()
    .describe('Whether to check that skin tones stay in the preset range after grading.'),
  saturation: z
    .number()
    .min(0)
    .max(3)
    .describe('Look saturation multiplier around Rec.709 luma; 1 is neutral.')
    .optional(),
  s_curve_gain: z
    .number()
    .min(0)
    .max(3)
    .describe('Look S-curve gain; 1 is neutral and higher gains deepen shadows and highlights.')
    .optional(),
  warm_skin: z
    .number()
    .min(0)
    .max(1)
    .describe('Warm midtone tint amount for skin, 0 to 1; 0 is off.')
    .optional(),
  exposure_stops: z
    .number()
    .min(-6)
    .max(6)
    .describe(
      'Linear-light exposure before the tone map; applies to HLG and Apple Log only, ignored for Rec.709 input.',
    )
    .optional(),
  denoise: z
    .enum(['auto', 'on', 'off'])
    .describe('Light 16-bit denoise before grading: auto (on for Apple Log only), on, or off.')
    .optional(),
  skin_luma_min: z
    .number()
    .min(0)
    .max(1)
    .describe('Lowest acceptable skin luma on the graded output, 0 to 1.')
    .optional(),
  skin_luma_max: z
    .number()
    .min(0)
    .max(1)
    .describe('Highest acceptable skin luma on the graded output, 0 to 1.')
    .optional(),
  skin_region: GradeSkinRegionPresetSchema.describe(
    'Normalized face rectangle the skin check measures, instead of the centre-box fallback.',
  ).optional(),
});

/**
 * Checks that a grade section's skin range is not inverted when it sets
 * both bounds. Shared by the full grade schema and its layer partial,
 * so a single preset layer is held to the same rule as the merged one.
 *
 * @param grade - Grade section keys a schema parsed.
 * @returns True when either bound is absent or min is at or below max.
 */
function gradeSkinRangeInOrder(grade: {
  skin_luma_min?: number | undefined;
  skin_luma_max?: number | undefined;
}): boolean {
  return (
    grade.skin_luma_min === undefined ||
    grade.skin_luma_max === undefined ||
    grade.skin_luma_min <= grade.skin_luma_max
  );
}

export const GradePresetSchema = GradePresetObjectSchema.refine(gradeSkinRangeInOrder, {
  error: 'skin_luma_min must not be above skin_luma_max',
}).describe('Colour input, optional LUT and look, and skin check of a preset.');

/**
 * Inferred grade preset type.
 */
export type GradePreset = z.infer<typeof GradePresetSchema>;

/**
 * Normalized blur rectangle inside the frame, as frame fractions, for
 * the preset `look.finish.blur_region` key: the region regional blur
 * softens. The corners must stay inside the frame, exactly as the
 * finish node's `blurRegion` param requires.
 *
 * Keep in step with `FinishRegionSchema` in
 * `packages/nodes/src/finish.ts`, which spells the same geometry,
 * bounds and inside-frame refine for the node param. The two copies
 * stay separate because `@cutwright/nodes` does not depend on
 * `@cutwright/schema` (review P4.05 finding 8); change the bounds or
 * the refine in both places or neither.
 */
export const FinishBlurRegionPresetSchema = z
  .strictObject({
    x: z
      .number()
      .min(0)
      .max(1)
      .describe('Left edge of the blur rectangle as a frame fraction, 0 to 1.'),
    y: z
      .number()
      .min(0)
      .max(1)
      .describe('Top edge of the blur rectangle as a frame fraction, 0 to 1.'),
    width: z
      .number()
      .gt(0)
      .max(1)
      .describe('Width of the blur rectangle as a frame fraction, 0 to 1.'),
    height: z
      .number()
      .gt(0)
      .max(1)
      .describe('Height of the blur rectangle as a frame fraction, 0 to 1.'),
  })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    error: 'blur_region must lie within the frame',
  })
  .describe('Normalized blur rectangle inside the frame, as frame fractions.');

/**
 * Inferred finish blur region preset type.
 */
export type FinishBlurRegionPreset = z.infer<typeof FinishBlurRegionPresetSchema>;

/**
 * `look.finish:` finishing treatments of a preset (task P6.11):
 * seeded film grain, vignette, regional blur, sharpen and halation on
 * the base video, after the grade and before the compositor.
 *
 * Every key is optional so preset layers that predate this section
 * stay valid: a layer that omits a key inherits the finish node's
 * default for it (every treatment off, grain seed fixed), and the
 * compiler passes through only the keys the resolved preset actually
 * sets. Strengths are 0 to 1 (0 is off). The look station changes
 * these keys per range; per-range values reach the node as separate
 * whole-file finish executions (one setting per execution, the same
 * shape as the grade node's per-shot exposure), so the keys stay
 * plain scalars here. `grain_seed` is capped two below ffmpeg's
 * signed 32-bit seed maximum because the node derives the chroma
 * seeds by adding 1 and 2 to it. The halation radius, blur sigma and
 * blur feather share a 150 px cap, mirrored by the finish node
 * params in `packages/nodes/src/finish.ts` (that package does not
 * depend on this one, so change the caps in both places or neither);
 * the cap keeps a schema-valid radius from passing ffmpeg's `gblur`
 * sigma ceiling of 1024 and failing inside ffmpeg.
 */
export const FinishPresetSchema = z
  .strictObject({
    grain_strength: z
      .number()
      .min(0)
      .max(1)
      .describe('Seeded film grain strength, 0 to 1; 0 is off.')
      .optional(),
    grain_seed: z
      .number()
      .int()
      .min(0)
      .max(2147483645)
      .describe('Seed of the deterministic grain pattern; the same seed gives the same grain.')
      .optional(),
    vignette_strength: z
      .number()
      .min(0)
      .max(1)
      .describe('Vignette darkening toward the corners, 0 to 1; 0 is off.')
      .optional(),
    sharpen_amount: z
      .number()
      .min(0)
      .max(1)
      .describe('Edge sharpening amount, 0 to 1; 0 is off.')
      .optional(),
    halation_strength: z
      .number()
      .min(0)
      .max(1)
      .describe('Highlight bloom (halation) strength, 0 to 1; 0 is off.')
      .optional(),
    halation_radius_px: z
      .number()
      .min(0)
      .max(150)
      .describe('Halation glow radius in pixels (px), 0 to 150; larger spreads the bloom further.')
      .optional(),
    blur_region: FinishBlurRegionPresetSchema.describe(
      'Normalized rectangle regional blur softens; absent means no regional blur.',
    ).optional(),
    blur_sigma_px: z
      .number()
      .positive()
      .max(150)
      .describe('Regional blur strength as a Gaussian sigma in pixels (px).')
      .optional(),
    blur_feather_px: z
      .number()
      .min(0)
      .max(150)
      .describe('Soft edge width of the blur rectangle in pixels (px), 0 to 150; 0 is a hard edge.')
      .optional(),
  })
  .describe('Finishing treatments applied to the base video after the grade.');

/**
 * Inferred finish preset type.
 */
export type FinishPreset = z.infer<typeof FinishPresetSchema>;

/**
 * `look:` look-station settings of a preset, holding the finishing
 * treatments. Only `finish` exists today; the section is a strict
 * object so a mistyped key fails lint instead of being ignored.
 */
export const LookPresetSchema = z
  .strictObject({
    finish: FinishPresetSchema.optional(),
  })
  .describe('Look settings of a preset, including the finishing treatments.');

/**
 * Inferred look preset type.
 */
export type LookPreset = z.infer<typeof LookPresetSchema>;

/**
 * `matte:` person-matte settings of a preset; sizes are pixels at the edge.
 */
export const MattePresetSchema = z
  .strictObject({
    enabled: z.boolean().describe('Whether the person matte is built for this preset.'),
    engine: IdSchema.describe('Person-matte engine name, such as mattehq.'),
    device: z
      .string()
      .trim()
      .min(1)
      .describe('Compute device for the matte engine, such as auto, cpu or cuda.'),
    erode_px: z
      .number()
      .nonnegative()
      .describe('Matte erosion in pixels (px) applied to the person mask edge.'),
    feather_px: z.number().nonnegative().describe('Matte feather soft-edge width in pixels (px).'),
  })
  .describe('Person-matte settings of a preset; sizes are pixels.');

/**
 * Inferred matte preset type.
 */
export type MattePreset = z.infer<typeof MattePresetSchema>;

/**
 * Caption highlight colours of a preset, keyed by the four band swatches.
 * Each swatch is optional because a caption style may leave one unused.
 */
export const CaptionHighlightsSchema = z
  .strictObject({
    bad: z.string().trim().min(1).describe('Colour for words highlighted as bad.').optional(),
    safe: z.string().trim().min(1).describe('Colour for words highlighted as safe.').optional(),
    blue: z.string().trim().min(1).describe('Colour for words highlighted in blue.').optional(),
    brand: z
      .string()
      .trim()
      .min(1)
      .describe('Colour for words highlighted in the brand colour.')
      .optional(),
  })
  .describe(
    'Caption highlight colour for each of the four band swatches (bad, safe, blue, brand).',
  );

/**
 * Inferred caption highlight colours type.
 */
export type CaptionHighlights = z.infer<typeof CaptionHighlightsSchema>;

/**
 * `captions:` caption engine and style settings of a preset. `words` is the
 * `[min, max]` words-per-group range; `position` stays an open record until
 * the caption styles freeze their geometry (P1.05 and P5).
 */
export const CaptionsPresetSchema = z
  .strictObject({
    engine: z
      .enum(['hyperframes', 'libass'])
      .describe('Caption rendering engine: hyperframes or libass.'),
    style: IdSchema.describe('Caption style name, such as band.'),
    font: z.string().trim().min(1).describe('Caption font family name, such as Vazirmatn.'),
    weight: PositiveIntSchema.describe('Caption font weight as a number, such as 800.'),
    words: z
      .tuple([
        PositiveIntSchema.describe('Minimum words per caption group.'),
        PositiveIntSchema.describe('Maximum words per caption group.'),
      ])
      .describe('Words per caption group as a [min, max] pair of word counts.'),
    position: z
      .record(z.string(), z.unknown())
      .describe(
        'Caption geometry of the style as open settings (for example its vertical position).',
      ),
    highlights: CaptionHighlightsSchema.describe(
      'Highlight colours by swatch name (bad, safe, blue, brand).',
    ).optional(),
  })
  .describe('Caption engine, style, font, grouping and highlight colours of a preset.');

/**
 * Inferred captions preset type.
 */
export type CaptionsPreset = z.infer<typeof CaptionsPresetSchema>;

/**
 * `graphics:` block globs, palette and safe-zone name of a preset.
 */
export const GraphicsPresetSchema = z
  .strictObject({
    blocks: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .describe('A graphics block glob or name available to this preset, such as series/*.'),
      )
      .describe('Graphics block globs or names available to this preset.'),
    palette: z
      .record(z.string(), z.unknown())
      .describe('Named colour tokens of this preset, passed to blocks as variables.'),
    safe_zone: IdSchema.describe(
      'Safe-zone name graphics must respect for this export, such as reel.',
    ),
  })
  .describe('Graphics block globs, palette and safe-zone name of a preset.');

/**
 * Inferred graphics preset type.
 */
export type GraphicsPreset = z.infer<typeof GraphicsPresetSchema>;

/**
 * Recursive-partial variants of the sections that nest objects
 * (`camera.drift`, `captions.highlights`, `sound.*`): built level by
 * level with `.partial()` and explicit descriptions, because
 * `z.deepPartial` rebuilds nested object schemas and drops the
 * description metadata the JSON Schema export requires on every
 * property. Flat sections use `z.deepPartial` directly in
 * {@link PresetSchema}.
 */
const PartialCameraDriftSchema = CameraPresetSchema.shape.drift
  .partial()
  .describe('Slow camera drift (zoom move) applied within a shot.');

const PartialCameraPresetSchema = CameraPresetSchema.extend({
  drift: PartialCameraDriftSchema,
})
  .partial()
  .describe('Camera layouts, drift and anchor of a preset.');

const PartialCaptionHighlightsSchema = CaptionHighlightsSchema.partial().describe(
  'Highlight colours by swatch name (bad, safe, blue, brand).',
);

const PartialCaptionsPresetSchema = CaptionsPresetSchema.extend({
  highlights: PartialCaptionHighlightsSchema,
})
  .partial()
  .describe('Caption engine, style, font, grouping and highlight colours of a preset.');

/**
 * Layer partial of the grade section, built by hand because the full
 * schema carries refines `z.deepPartial` cannot rebuild: every key is
 * optional, `skin_region` stays whole (its four edges only make sense
 * together and its inside-frame refine still applies), and the skin
 * range order check still holds when a layer sets both bounds.
 */
const PartialGradePresetSchema = GradePresetObjectSchema.partial()
  .refine(gradeSkinRangeInOrder, { error: 'skin_luma_min must not be above skin_luma_max' })
  .describe('Colour input, optional LUT and look, and skin check of a preset.');

const PartialSoundPresetSchema = SoundPresetSchema.extend({
  voice: VoicePresetSchema.partial().describe('Voice-cleaning choice for this preset.'),
  bed: BedPresetSchema.partial().describe('Music-bed placement under the voice.'),
  master: MasterPresetSchema.partial().describe('Loudness master for the final mix.'),
})
  .partial()
  .describe('Sound preset section grouping voice clean, bed and master.');

/**
 * Preset file `presets/<creator>/<kind>.yaml` (architecture section 3.2).
 *
 * Only `version` is required of a single layer file: a preset layer extends
 * a parent (`extends`) and may set only the sections it changes, with the
 * base preset supplying the rest during resolution. Sections are
 * recursive partials (R5b P1 major 8): a layer may override a single
 * nested field such as `sound.master.lufs`, and the full merged preset
 * is validated whole by the completeness schema at resolution time.
 * Keys a section presents must still be keys section 3.2 shows, and
 * values must still satisfy the section's own rules.
 */
export const PresetSchema = z
  .strictObject({
    version: VersionSchema.describe('Schema version of this preset file; only version 1 exists.'),
    extends: PathSchema.describe(
      'Parent preset to inherit from: a built-in base preset or another workspace preset.',
    ).optional(),
    creator: z
      .deepPartial(CreatorIdentitySchema)
      .describe('Creator identity for this preset.')
      .optional(),
    format: z
      .deepPartial(PresetFormatSchema)
      .describe('Output format (size in pixels, fps, export profile).')
      .optional(),
    language: z
      .deepPartial(PresetLanguageSchema)
      .describe('Display-language choices (digits, Latin terms).')
      .optional(),
    // Additive P14.08 key: older preset layers carry no `text` section
    // and resolve with the language-dependent dash default, so the key
    // stays optional here and in the completeness schema.
    text: TextPresetSchema.describe('User-visible text rules, such as the dash ban.').optional(),
    cut: z
      .deepPartial(CutPresetSchema)
      .describe('Silence-cut settings in seconds and decibels.')
      .optional(),
    camera: PartialCameraPresetSchema.describe('Camera layouts, drift and anchor.').optional(),
    grade: PartialGradePresetSchema.describe('Colour input, LUT, look and skin check.').optional(),
    look: LookPresetSchema.describe(
      'Look finishing treatments applied to the base video after the grade.',
    ).optional(),
    matte: z
      .deepPartial(MattePresetSchema)
      .describe('Person-matte settings; sizes in pixels.')
      .optional(),
    captions: PartialCaptionsPresetSchema.describe(
      'Caption engine, style and highlight colours.',
    ).optional(),
    graphics: z
      .deepPartial(GraphicsPresetSchema)
      .describe('Graphics blocks, palette and safe zone.')
      .optional(),
    sound: PartialSoundPresetSchema.describe(
      'Voice clean, music bed and loudness master.',
    ).optional(),
    transcribe: z
      .deepPartial(TranscribePresetSchema)
      .describe('Transcription engine and alignment.')
      .optional(),
    review: z
      .deepPartial(ReviewPresetSchema)
      .describe('Review stills and critic toggle.')
      .optional(),
    // Additive key of task P14.01 (minor schema version bump): older
    // presets carry no `youtube` section and resolve unchanged, so it
    // stays optional here and in the completeness schema.
    youtube: z
      .deepPartial(YoutubePresetSchema)
      .describe('YouTube publish settings: chapters and thumbnail.')
      .optional(),
    // Additive key of task P8.01 (minor schema version bump, architecture
    // section 3.2): older preset layers carry no `nodes` key and resolve
    // unchanged, so it stays optional here and in the completeness schema.
    nodes: NodesPresetSchema.optional(),
    // Additive key of task P8.08, same rule as `nodes` above: older
    // layers carry no `render` key and the resolver defaults apply.
    render: RenderPresetSchema.optional(),
    // Additive key of task P9.09, same rule as `nodes` above: older
    // layers carry no `stations` key and the format-kind default line
    // applies (`defaultStationNames` in station.ts).
    stations: StationListSchema.optional(),
  })
  .describe(
    'Preset file for one creator and kind (reel, story or youtube); a layer may set only the sections it changes.',
  );

/**
 * Inferred preset type, the value `resolvePreset` in core returns.
 */
export type Preset = z.infer<typeof PresetSchema>;
