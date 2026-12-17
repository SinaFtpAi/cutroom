/**
 * The layer composition generator (task P5.04, architecture section
 * 5 `compose-layers`): for one graphics layer (`back`, `front`,
 * `wall`, `full`) it generates one HyperFrames composition page
 * holding every cue of that layer as a mounted sub-composition, the
 * built Cutwright runtime (`runtime.js`, from
 * `packages/graphics/runtime/dist`), the generated `data.js`
 * (timeline, words, camera, captions, palette, markers, resolved
 * cues), and `@font-face` rules plus copies for the fonts under
 * `assets/fonts`. Cue variables reach each block only through
 * HyperFrames native bindings (task P5.14): the mount built by
 * `generator.ts` carries them in `data-variable-values`, and
 * `window.__CUTWRIGHT__` installed by the runtime template script
 * carries timing data only.
 *
 * Pages are written under a caller-provided stage folder (a run
 * writes `.cutwright/runs/<id>/stage/<layer>/`); this module owns the
 * page shape and the staged copies, never the run layout. Block
 * composition sources are resolved inside their block folders and
 * copied beside the page (`blocks/<block name>/...`), so a generated
 * stage folder is a self-contained HyperFrames project a later
 * render node can open at its `index.html`.
 *
 * Finding codes reuse the registry: unknown cue blocks use the
 * registered cue code for unknown blocks (`CR-E6110`, from
 * `cues.ts`), invalid generator inputs use `CR-E1104`, missing
 * compositions and font folders use `CR-E8002`, and unreadable
 * template, runtime, or staged files use `CR-E8004`.
 *
 * D-49 split: shared types and codes live in `generate-types.ts`,
 * data document building in `generate-data.ts`, file staging in
 * `generate-files.ts`, font discovery in `generate-fonts.ts`, mount
 * construction in `generate-mounts.ts`, page generation in
 * `generate-page.ts`, and project bundling in `generate-bundle.ts`.
 * This file re-exports the public surface unchanged.
 */

export type {
  BuildLayerPageOptions,
  GenerateLayerOptions,
  GeneratedLayer,
  GeneratedLayerCue,
  GeneratedLayerEffect,
  LayerBlockSource,
  LayerCueInput,
  LayerDataDocument,
  LayerFont,
} from './generate-types.js';
export { buildLayerData, layerDataText, runtimeBundlePath } from './generate-data.js';
export { discoverLayerFonts } from './generate-fonts.js';
export { buildLayerPage, generateLayerPage } from './generate-page.js';
export { listFolderFiles } from './generate-files.js';
export { bundleLayerProject, materializeLayerProject } from './generate-bundle.js';
