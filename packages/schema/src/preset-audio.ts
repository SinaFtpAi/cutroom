import { z } from 'zod';

import { IdSchema, PositiveIntSchema, SecondsSchema } from './common.js';

/**
 * `sound.voice:` voice-cleaning choice of a preset.
 */
export const VoicePresetSchema = z
  .strictObject({
    clean: IdSchema.describe('Voice-cleaning engine name, such as deepfilternet.'),
  })
  .describe('Voice-cleaning choice of a preset.');

/**
 * Inferred voice preset type.
 */
export type VoicePreset = z.infer<typeof VoicePresetSchema>;

/**
 * `sound.bed:` music-bed placement under the voice, in loudness units.
 */
export const BedPresetSchema = z
  .strictObject({
    under_voice_lu: z
      .number()
      .describe('Music bed loudness in loudness units (LU) below the voice.')
      .meta({ default: 13 }),
    highpass_hz: z
      .number()
      .nonnegative()
      .describe('High-pass filter cutoff for the music bed in hertz (Hz).')
      .meta({ default: 40 }),
  })
  .describe('Music-bed placement under the voice, in loudness units (LU).');

/**
 * Inferred bed preset type.
 */
export type BedPreset = z.infer<typeof BedPresetSchema>;

/**
 * `sound.master:` loudness master of a preset: integrated loudness in LUFS,
 * true peak in dBTP, and the limiter ceiling as a linear gain.
 */
export const MasterPresetSchema = z
  .strictObject({
    lufs: z
      .number()
      .describe('Integrated loudness master in LUFS (loudness units full scale).')
      .meta({ default: -14 }),
    true_peak: z
      .number()
      .describe('True-peak ceiling in decibels true peak (dBTP).')
      .meta({ default: -1.5 }),
    limiter: z
      .number()
      .positive()
      .describe('Limiter ceiling as a linear gain ratio at or below 1.0.')
      .meta({ default: 0.89 }),
  })
  .describe('Loudness master of a preset: integrated loudness in LUFS and true peak in dBTP.');

/**
 * Inferred master preset type.
 */
export type MasterPreset = z.infer<typeof MasterPresetSchema>;

/**
 * `sound:` preset section grouping voice clean, bed and master.
 */
export const SoundPresetSchema = z
  .strictObject({
    voice: VoicePresetSchema.describe('Voice-cleaning choice for this preset.'),
    bed: BedPresetSchema.describe('Music-bed placement under the voice.'),
    master: MasterPresetSchema.describe('Loudness master for the final mix.'),
  })
  .describe('Sound preset section grouping voice clean, music bed and loudness master.');

/**
 * Inferred sound preset type.
 */
export type SoundPreset = z.infer<typeof SoundPresetSchema>;

/**
 * `transcribe:` transcription engine of a preset. `model` is the cloud
 * engine variant noted for demo2 in section 3.2 and is absent locally.
 */
export const TranscribePresetSchema = z
  .strictObject({
    engine: z
      .enum(['local', 'gemini'])
      .describe('Transcription engine: local or the gemini cloud engine.'),
    align: z
      .boolean()
      .describe('Whether word-level alignment runs after transcription.')
      .optional(),
    model: z
      .string()
      .trim()
      .min(1)
      .describe('Cloud transcription model name; only used with the gemini engine.')
      .optional(),
  })
  .describe('Transcription engine of a preset.');

/**
 * Inferred transcribe preset type.
 */
export type TranscribePreset = z.infer<typeof TranscribePresetSchema>;

/**
 * `review:` stills to capture and the critic toggle of a preset. A stills
 * entry is a named set (`cuts`, `anchors`) or a seconds offset like `0.5s`.
 */
export const ReviewPresetSchema = z
  .strictObject({
    stills: z
      .array(
        z
          .union([
            z
              .string()
              .trim()
              .min(1)
              .describe(
                'A named still set, such as cuts or anchors, or a seconds offset like 0.5s.',
              ),
            SecondsSchema.describe('A still offset in seconds within the edit.'),
          ])
          .describe('A named still set or a time offset in seconds.'),
      )
      .describe(
        'Stills to capture for review: named sets such as cuts or anchors, or offsets in seconds.',
      ),
    critic: z.boolean().describe('Whether an automated critic reviews the cut.'),
  })
  .describe('Review stills to capture and the critic toggle of a preset.');

/**
 * Inferred review preset type.
 */
export type ReviewPreset = z.infer<typeof ReviewPresetSchema>;

/**
 * `youtube:` publish settings of a long-form preset (task P14.01,
 * feature F-140): whether chapters are written, and the thumbnail
 * size in pixels plus the output-timeline second its frame is taken
 * at. The section stays optional in {@link PresetSchema} and in the
 * completeness schema in core, so reel and story presets carry no
 * `youtube` key and resolve unchanged; only a YouTube preset sets it.
 * Thumbnail defaults spell the platform size (1280x720) the base
 * YouTube preset ships: a creator layer may override one key and the
 * deep merge fills the rest from the base.
 */
export const YoutubePresetSchema = z
  .strictObject({
    chapters_enabled: z
      .boolean()
      .describe('Whether chapter metadata is written for this preset.')
      .meta({ default: true }),
    thumbnail_width: PositiveIntSchema.describe(
      'Thumbnail width in pixels; 1280 is the platform thumbnail width.',
    ).meta({ default: 1280 }),
    thumbnail_height: PositiveIntSchema.describe(
      'Thumbnail height in pixels; 720 pairs with the 1280 width for 16:9.',
    ).meta({ default: 720 }),
    thumbnail_at_s: SecondsSchema.describe(
      'Output-timeline second whose frame becomes the thumbnail; 0 is the opening frame.',
    ).meta({ default: 0 }),
  })
  .describe('YouTube publish settings: chapter toggle and thumbnail size and time.');

/**
 * Inferred YouTube preset type.
 */
export type YoutubePreset = z.infer<typeof YoutubePresetSchema>;
