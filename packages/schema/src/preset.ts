import { z } from 'zod';

import {
  IdSchema,
  PathSchema,
  PositiveIntSchema,
  SecondsPairSchema,
  SecondsSchema,
  VersionSchema,
} from './common.js';

/**
 * `creator:` identity block of a preset (architecture section 3.2).
 */
export const CreatorIdentitySchema = z.strictObject({
  id: IdSchema,
  display_name: z.string().trim().min(1).optional(),
  handle: z.string().trim().min(1).optional(),
});

/**
 * Inferred creator identity type.
 */
export type CreatorIdentity = z.infer<typeof CreatorIdentitySchema>;

/**
 * `format:` output size, frame rate and export profile of a preset.
 */
export const PresetFormatSchema = z.strictObject({
  width: PositiveIntSchema,
  height: PositiveIntSchema,
  fps: z.number().positive(),
  export: IdSchema,
});

/**
 * Inferred preset format type.
 */
export type PresetFormat = z.infer<typeof PresetFormatSchema>;

/**
 * `language:` display-language choices of a preset (constitution C8).
 */
export const PresetLanguageSchema = z.strictObject({
  ui: z.string().trim().min(1),
  digits: z.enum(['persian', 'latin']),
  latin_terms: z.string().trim().min(1),
});

/**
 * Inferred preset language type.
 */
export type PresetLanguage = z.infer<typeof PresetLanguageSchema>;

/**
 * `cut:` silence-cut settings of a preset; ranges are `[min, max]` seconds.
 */
export const CutPresetSchema = z.strictObject({
  gap_s: SecondsPairSchema,
  chapter_gap_s: SecondsPairSchema,
  handle_in_s: SecondsSchema,
  handle_out_s: SecondsSchema,
  silence_db: z.number(),
  silence_min_s: SecondsSchema,
  join_fade_s: SecondsSchema,
  setup_atempo: z.number().positive(),
});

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
export const CameraPresetSchema = z.strictObject({
  layouts: z.record(z.string(), z.record(z.string(), z.unknown())),
  drift: z.strictObject({ rate: SecondsSchema, cap: SecondsSchema }),
  anchor: z.string().trim().min(1),
});

/**
 * Inferred camera preset type.
 */
export type CameraPreset = z.infer<typeof CameraPresetSchema>;

/**
 * `grade:` input colour space, optional LUT and look, and the skin check.
 * `lut` and `look` are explicitly nullable in section 3.2, not absent.
 */
export const GradePresetSchema = z.strictObject({
  input: z.string().trim().min(1),
  lut: z.union([PathSchema, z.null()]),
  look: z.union([z.string().trim().min(1), z.null()]),
  skin_check: z.boolean(),
});

/**
 * Inferred grade preset type.
 */
export type GradePreset = z.infer<typeof GradePresetSchema>;

/**
 * `matte:` person-matte settings of a preset; sizes are pixels at the edge.
 */
export const MattePresetSchema = z.strictObject({
  enabled: z.boolean(),
  engine: IdSchema,
  device: z.string().trim().min(1),
  erode_px: z.number().nonnegative(),
  feather_px: z.number().nonnegative(),
});

/**
 * Inferred matte preset type.
 */
export type MattePreset = z.infer<typeof MattePresetSchema>;

/**
 * Caption highlight colours of a preset, keyed by the four band swatches.
 * Each swatch is optional because a caption style may leave one unused.
 */
export const CaptionHighlightsSchema = z.strictObject({
  bad: z.string().trim().min(1).optional(),
  safe: z.string().trim().min(1).optional(),
  blue: z.string().trim().min(1).optional(),
  brand: z.string().trim().min(1).optional(),
});

/**
 * Inferred caption highlight colours type.
 */
export type CaptionHighlights = z.infer<typeof CaptionHighlightsSchema>;

/**
 * `captions:` caption engine and style settings of a preset. `words` is the
 * `[min, max]` words-per-group range; `position` stays an open record until
 * the caption styles freeze their geometry (P1.05 and P5).
 */
export const CaptionsPresetSchema = z.strictObject({
  engine: z.enum(['hyperframes', 'libass']),
  style: IdSchema,
  font: z.string().trim().min(1),
  weight: PositiveIntSchema,
  words: z.tuple([PositiveIntSchema, PositiveIntSchema]),
  position: z.record(z.string(), z.unknown()),
  highlights: CaptionHighlightsSchema.optional(),
});

/**
 * Inferred captions preset type.
 */
export type CaptionsPreset = z.infer<typeof CaptionsPresetSchema>;

/**
 * `graphics:` block globs, palette and safe-zone name of a preset.
 */
export const GraphicsPresetSchema = z.strictObject({
  blocks: z.array(z.string().trim().min(1)),
  palette: z.record(z.string(), z.unknown()),
  safe_zone: IdSchema,
});

/**
 * Inferred graphics preset type.
 */
export type GraphicsPreset = z.infer<typeof GraphicsPresetSchema>;

/**
 * `sound.voice:` voice-cleaning choice of a preset.
 */
export const VoicePresetSchema = z.strictObject({
  clean: IdSchema,
});

/**
 * Inferred voice preset type.
 */
export type VoicePreset = z.infer<typeof VoicePresetSchema>;

/**
 * `sound.bed:` music-bed placement under the voice, in loudness units.
 */
export const BedPresetSchema = z.strictObject({
  under_voice_lu: z.number(),
  highpass_hz: z.number().nonnegative(),
});

/**
 * Inferred bed preset type.
 */
export type BedPreset = z.infer<typeof BedPresetSchema>;

/**
 * `sound.master:` loudness master of a preset: integrated loudness in LUFS,
 * true peak in dBTP, and the limiter ceiling as a linear gain.
 */
export const MasterPresetSchema = z.strictObject({
  lufs: z.number(),
  true_peak: z.number(),
  limiter: z.number().positive(),
});

/**
 * Inferred master preset type.
 */
export type MasterPreset = z.infer<typeof MasterPresetSchema>;

/**
 * `sound:` preset section grouping voice clean, bed and master.
 */
export const SoundPresetSchema = z.strictObject({
  voice: VoicePresetSchema,
  bed: BedPresetSchema,
  master: MasterPresetSchema,
});

/**
 * Inferred sound preset type.
 */
export type SoundPreset = z.infer<typeof SoundPresetSchema>;

/**
 * `transcribe:` transcription engine of a preset. `model` is the cloud
 * engine variant noted for siavash in section 3.2 and is absent locally.
 */
export const TranscribePresetSchema = z.strictObject({
  engine: z.enum(['local', 'gemini']),
  align: z.boolean().optional(),
  model: z.string().trim().min(1).optional(),
});

/**
 * Inferred transcribe preset type.
 */
export type TranscribePreset = z.infer<typeof TranscribePresetSchema>;

/**
 * `review:` stills to capture and the critic toggle of a preset. A stills
 * entry is a named set (`cuts`, `anchors`) or a seconds offset like `0.5s`.
 */
export const ReviewPresetSchema = z.strictObject({
  stills: z.array(z.union([z.string().trim().min(1), SecondsSchema])),
  critic: z.boolean(),
});

/**
 * Inferred review preset type.
 */
export type ReviewPreset = z.infer<typeof ReviewPresetSchema>;

/**
 * Preset file `presets/<creator>/<kind>.yaml` (architecture section 3.2).
 *
 * Only `version` is required of a single layer file: a preset layer extends
 * a parent (`extends`) and may set only the sections it changes, with the
 * base preset supplying the rest during resolution. Sections that are
 * present must still have exactly the keys section 3.2 shows.
 */
export const PresetSchema = z.strictObject({
  version: VersionSchema,
  extends: PathSchema.optional(),
  creator: CreatorIdentitySchema.optional(),
  format: PresetFormatSchema.optional(),
  language: PresetLanguageSchema.optional(),
  cut: CutPresetSchema.optional(),
  camera: CameraPresetSchema.optional(),
  grade: GradePresetSchema.optional(),
  matte: MattePresetSchema.optional(),
  captions: CaptionsPresetSchema.optional(),
  graphics: GraphicsPresetSchema.optional(),
  sound: SoundPresetSchema.optional(),
  transcribe: TranscribePresetSchema.optional(),
  review: ReviewPresetSchema.optional(),
});

/**
 * Inferred preset type, the value `resolvePreset` in core returns.
 */
export type Preset = z.infer<typeof PresetSchema>;
