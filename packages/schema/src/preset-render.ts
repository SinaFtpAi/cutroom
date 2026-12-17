import { z } from 'zod';

import { IdSchema, PositiveIntSchema } from './common.js';

/**
 * `nodes.<kind>.device:` compute device an engine choice asks for. `auto`
 * means the engine registry decides for this host (a passing bench result
 * when one exists, otherwise the registry default device, task P8.01).
 */
export const EngineDeviceChoiceSchema = z
  .enum(['auto', 'cpu', 'cuda', 'openvino'])
  .describe(
    'Compute device for a node engine: auto (registry decides for this host), cpu, cuda, or openvino.',
  );

/**
 * Inferred engine device choice type.
 */
export type EngineDeviceChoice = z.infer<typeof EngineDeviceChoiceSchema>;

/**
 * `nodes.<kind>:` engine choice of one node kind (task P8.01, architecture
 * sections 3.2 and 15). Every field is optional because a preset layer may
 * set only the device, or only one engine parameter: the deep merge in
 * core fills the rest from the parent layer. Extra keys beyond `engine`
 * and `device` are that engine's own parameters (for example
 * `keyframe_every` on the matte engine), so the object stays loose rather
 * than strict: new engines bring new parameter names without a schema
 * change here, and the engine lint checks the names that matter.
 */
export const NodeEnginePresetSchema = z
  .looseObject({
    engine: IdSchema.describe(
      'Engine name for this node kind from the engine registry, such as taraneh or mattehq.',
    ).optional(),
    device: EngineDeviceChoiceSchema.describe(
      'Compute device for the chosen engine: auto, cpu, cuda, or openvino.',
    ).optional(),
  })
  .describe(
    'Engine choice for one node kind: an engine name, a device, and that engine own parameters.',
  );

/**
 * Inferred per-node engine preset type.
 */
export type NodeEnginePreset = z.infer<typeof NodeEnginePresetSchema>;

/**
 * `nodes:` per-node-kind engine choices of a preset, keyed by node kind
 * (architecture section 5). Deep-merged like every other preset key:
 * a creator layer may override one node's device and keep the base
 * preset's engine and engine parameters.
 */
export const NodesPresetSchema = z
  .record(z.string(), NodeEnginePresetSchema)
  .describe(
    'Per-node engine choices keyed by node kind, each with an engine, a device, and engine parameters.',
  );

/**
 * Inferred nodes preset type.
 */
export type NodesPreset = z.infer<typeof NodesPresetSchema>;

/**
 * x264 encode preset names a render profile may name (task P8.08,
 * architecture section 3.2 `render` example): the ffmpeg `-preset`
 * values, fastest first. Keep in step with `X264_PRESET_NAMES` in
 * `packages/render/src/profile.ts` and `packages/nodes/src/encode.ts`,
 * which spell the same list for the resolver and the node params
 * (those packages do not import this schema); change the list in all
 * three places or neither.
 */
export const X264PresetNameSchema = z
  .enum([
    'ultrafast',
    'superfast',
    'veryfast',
    'faster',
    'fast',
    'medium',
    'slow',
    'slower',
    'veryslow',
  ])
  .describe('x264 encode preset speed and quality tradeoff, such as veryfast for draft renders.');

/**
 * Inferred x264 preset name type.
 */
export type X264PresetName = z.infer<typeof X264PresetNameSchema>;

/**
 * `render.draft:` draft render profile settings of a preset (task
 * P8.08): the draft height in pixels (720 when unset, never upscaled
 * past the preset format) and the x264 encode preset (veryfast when
 * unset). Every key is optional because a preset layer may set only
 * one of them; the profile resolver in
 * `packages/render/src/profile.ts` fills the rest from the defaults.
 */
export const DraftRenderPresetSchema = z
  .strictObject({
    height: PositiveIntSchema.describe(
      'Draft render height in pixels; the draft picture never grows past the preset format height.',
    ).optional(),
    encode: X264PresetNameSchema.describe(
      'x264 encode preset for draft renders, such as veryfast.',
    ).optional(),
  })
  .describe('Draft render profile settings: height in pixels and the x264 encode preset.');

/**
 * Inferred draft render preset type.
 */
export type DraftRenderPreset = z.infer<typeof DraftRenderPresetSchema>;

/**
 * `render.final:` final render profile settings of a preset (task
 * P8.08): only the x264 encode preset, because the final picture
 * always keeps the preset format size. The preset is slow when unset
 * (architecture section 3.2 example).
 */
export const FinalRenderPresetSchema = z
  .strictObject({
    encode: X264PresetNameSchema.describe(
      'x264 encode preset for final renders, such as slow.',
    ).optional(),
  })
  .describe('Final render profile settings: the x264 encode preset.');

/**
 * Inferred final render preset type.
 */
export type FinalRenderPreset = z.infer<typeof FinalRenderPresetSchema>;

/**
 * `render:` draft and final render profile settings of a preset
 * (task P8.08, additive key of architecture section 3.2 like `nodes`:
 * older preset layers carry no `render` key and resolve unchanged, so
 * it stays optional here and in the completeness schema). Both
 * profiles share the preset frame timing; they differ only in
 * picture size, encode preset and whether night-quality engines may
 * run, so a draft preview shows the final cut at proxy scale.
 */
export const RenderPresetSchema = z
  .strictObject({
    draft: DraftRenderPresetSchema.optional(),
    final: FinalRenderPresetSchema.optional(),
  })
  .describe('Draft and final render profile settings of a preset.');

/**
 * Inferred render preset type.
 */
export type RenderPreset = z.infer<typeof RenderPresetSchema>;
