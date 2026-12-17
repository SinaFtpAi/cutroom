import type { Frame, Rate } from '@cutwright/core';
import type { BlockManifest, CueEffect, Layer } from '@cutwright/schema';

import type { CueTimelineMarker, CueTimelineSegment, CueTimelineWord } from './cues.js';
import type { BlockSoundPlacement, MediaStoreIndex } from './media.js';
import type { CutwrightCameraFrame } from '../runtime/src/index.js';

/** Finding code for a generator input outside its allowed shape. */
export const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a composition or folder that does not exist. */
export const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a template, runtime, or staged file that cannot be read or written. */
export const FILE_IO_CODE = 'CR-E8004';
/** Finding code for an internal generator invariant that broke. */
export const INTERNAL_ERROR_CODE = 'CR-E0003';

/** Font file extensions a layer page can embed with `@font-face`. */
export const FONT_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.otf',
  '.ttf',
  '.woff',
  '.woff2',
]);

/**
 * Font weight words recognised at the end of a font file stem
 * (`Vazirmatn-ExtraBold.ttf`): the CSS weight the `@font-face` rule
 * declares for that file. Unrecognised suffixes keep the whole stem
 * as the family at weight 400, so an unusual file name still embeds.
 */
export const FONT_WEIGHT_BY_SUFFIX: Readonly<Record<string, number>> = {
  thin: 100,
  light: 300,
  regular: 400,
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
  extrabold: 800,
  black: 900,
  italic: 400,
  bolditalic: 700,
};

/**
 * One cue handed to the generator in frame space: the resolved
 * timing from the cues stage plus the block variables the cue
 * carries. Structurally compatible with the `ResolvedCue` of
 * `cues.ts`, without requiring its anchor bookkeeping.
 */
export interface LayerCueInput {
  /** Block manifest name, such as `series/counter`. */
  block: string;
  /** Graphics layer the cue renders on. */
  layer: Layer;
  /** First frame of the cue, inclusive. */
  startFrame: Frame;
  /** First frame after the cue, exclusive. */
  endFrame: Frame;
  /** Cue variable values carried natively on the block mount. */
  vars?: Readonly<Record<string, unknown>>;
  /** Position of this cue in the edit cue list (defaults to list order). */
  cueIndex?: number;
  /**
   * Registry component effects merged over this cue (task P5.13):
   * each mounts beside the cue block with a prefixed element id, so
   * two uses of one component never collide on the page.
   */
  effects?: readonly CueEffect[];
}

/**
 * Where one block's composition lives: its validated manifest and
 * the folder the manifest sits in. Discovery (`registry.ts`) hands
 * the generator this pair so the generator never re-reads manifests.
 */
export interface LayerBlockSource {
  /** Validated block manifest. */
  manifest: BlockManifest;
  /** Absolute block folder holding the composition. */
  directory: string;
}

/**
 * One font file a layer page embeds: the family and weight its
 * `@font-face` rule declares, and the file name staged under
 * `fonts/` beside the page.
 */
export interface LayerFont {
  /** Font family name as written in CSS, such as `Vazirmatn`. */
  family: string;
  /** CSS font weight (100 to 900) the file provides. */
  weight: number;
  /** Staged file name, such as `Vazirmatn-Bold.ttf`. */
  fileName: string;
}

/**
 * Options shared by {@link buildLayerData}, {@link buildLayerPage},
 * and {@link generateLayerPage}: the layer, its frame geometry
 * and rate, the frame-space timeline data blocks read, and the
 * block sources cues resolve against. Cues of other layers are
 * ignored (and their blocks never required), so one caller can pass
 * the whole edit cue list for every layer in turn.
 */
export interface BuildLayerPageOptions {
  /** Graphics layer this page renders. */
  layer: Layer;
  /** Output frame width in pixels. */
  width: number;
  /** Output frame height in pixels. */
  height: number;
  /** Rational timeline rate from the preset `format.fps`. */
  rate: Rate;
  /** Total timeline frames; the root composition duration. */
  totalFrames: number;
  /** Resolved cues in frame space (all layers; filtered here). */
  cues: readonly LayerCueInput[];
  /** Block sources by manifest name, from block discovery. */
  blocks: ReadonlyMap<string, LayerBlockSource>;
  /** Kept segments of the timeline, written to `data.js`. */
  segments?: readonly CueTimelineSegment[];
  /** Aligned words of the timeline, written to `data.js`. */
  words?: readonly CueTimelineWord[];
  /** Named time markers, written to `data.js`. */
  markers?: readonly CueTimelineMarker[];
  /** Per-frame camera states, written to `data.js`. */
  camera?: readonly CutwrightCameraFrame[];
  /** Preset colour tokens, written verbatim to `data.js`. */
  palette?: Readonly<Record<string, unknown>>;
  /** Caption groups for caption blocks, written verbatim to `data.js`. */
  captions?: unknown;
  /** Fonts the page declares (staged copies are the writer's job). */
  fonts?: readonly LayerFont[];
  /** Page template text; defaults to `templates/layer.html`. */
  templateText?: string;
  /**
   * Media store index resolving `media` variables to staged asset
   * paths (task P5.13). Required whenever a cue sets a media
   * variable; staged copies additionally need `mediaRoot`.
   */
  mediaStore?: MediaStoreIndex;
}

/**
 * The `data.js` document of one layer page: everything a block
 * script needs beyond its own variables, in plain JSON values.
 */
export interface LayerDataDocument {
  /** Graphics layer this data belongs to. */
  layer: Layer;
  /** Timeline geometry and duration of the page. */
  timeline: {
    /** Frames per second as a plain number at this edge. */
    fps: number;
    /** Output frame width in pixels. */
    width: number;
    /** Output frame height in pixels. */
    height: number;
    /** Total timeline frames. */
    frames: number;
    /** Total timeline duration in seconds. */
    durationSeconds: number;
  };
  /** Kept segments in frames. */
  segments: { id: string; startFrame: number; endFrame: number }[];
  /** Aligned words in frames. */
  words: { segmentId: string; text: string; startFrame: number; endFrame: number }[];
  /** Named markers in frames. */
  markers: { name: string; frame: number }[];
  /** Per-frame camera states. */
  camera: CutwrightCameraFrame[];
  /** Preset colour tokens, verbatim. */
  palette: Record<string, unknown>;
  /** Caption groups, verbatim (empty when the caller gave none). */
  captions: unknown;
  /** This layer's cues, in mount order. */
  cues: {
    /** Position of the cue in the edit cue list. */
    cueIndex: number;
    /** Block manifest name. */
    block: string;
    /** First frame of the cue, inclusive. */
    startFrame: number;
    /** First frame after the cue, exclusive. */
    endFrame: number;
    /** Frames the cue stays on screen. */
    durationFrames: number;
    /** Cue variable values carried on the mount. */
    vars: Record<string, unknown>;
  }[];
  /**
   * Block sound placements for the mix (task P5.13), in cue order.
   * Filled by the page builder, which reads the compositions;
   * {@link buildLayerData} alone reports none.
   */
  sounds: BlockSoundPlacement[];
  /**
   * Resolved cue effect facts (task P5.13), in mount order. Filled
   * by the page builder like `sounds`.
   */
  effects: GeneratedLayerEffect[];
}

/**
 * One cue effect as generated: the mount facts a render or review
 * step needs to find the effect sub-composition inside the staged
 * page. The element id carries the cue and effect indexes, so two
 * uses of one component never collide.
 */
export interface GeneratedLayerEffect {
  /** Component name as written in the cue effect. */
  component: string;
  /** Component block manifest name, such as `registry/camera-shake`. */
  blockName: string;
  /** Position of the cue in the edit cue list. */
  cueIndex: number;
  /** Position of this effect within the cue's effects list. */
  effectIndex: number;
  /** Unique prefixed element id of the effect mount on the page. */
  elementId: string;
  /** Composition source path from the page root. */
  compositionSrc: string;
  /** Composition id declared by the mounted component. */
  compositionId: string;
  /** First frame of the effect, inclusive. */
  startFrame: number;
  /** First frame after the effect, exclusive. */
  endFrame: number;
  /** Component variables carried on the effect mount. */
  vars: Record<string, unknown>;
}

/**
 * One cue mount as generated: the facts a render or review step
 * needs to find the sub-composition inside the staged page.
 */
export interface GeneratedLayerCue {
  /** Position of the cue in the edit cue list. */
  cueIndex: number;
  /** Block manifest name. */
  block: string;
  /** Composition source path from the page root. */
  compositionSrc: string;
  /** Composition id declared by the mounted composition. */
  compositionId: string;
  /** First frame of the cue, inclusive. */
  startFrame: number;
  /** First frame after the cue, exclusive. */
  endFrame: number;
  /** Mount start on the page timeline, in seconds. */
  startSeconds: number;
  /** Mount duration on the page timeline, in seconds. */
  durationSeconds: number;
}

/**
 * Options for {@link generateLayerPage}: the shared page options
 * plus where to stage the page and which runtime and fonts to copy.
 */
export interface GenerateLayerOptions extends BuildLayerPageOptions {
  /** Folder the layer page is staged into (created when missing). */
  stageDir: string;
  /** Runtime bundle text; defaults to the built `runtime/dist/index.js`. */
  runtimeText?: string;
  /** Runtime bundle file to copy; defaults to the built bundle path. */
  runtimePath?: string;
  /** Fonts folder to copy `@font-face` files from (wins over `fonts`). */
  fontsDir?: string;
  /** Copy each used block folder beside the page (default true). */
  copyBlocks?: boolean;
  /**
   * Media-store root holding the objects `mediaStore` indexes
   * (task P5.13); required to stage media assets beside the page.
   */
  mediaRoot?: string;
}

/**
 * What {@link generateLayerPage} staged: the page, data, and
 * runtime files, the fonts embedded, the mount facts, and the data
 * document written to `data.js`.
 */
export interface GeneratedLayer {
  /** Graphics layer that was generated. */
  layer: Layer;
  /** Folder the page was staged into. */
  stageDir: string;
  /** Absolute page file (`index.html`). */
  pageFile: string;
  /** Absolute data file (`data.js`). */
  dataFile: string;
  /** Absolute runtime file (`runtime.js`). */
  runtimeFile: string;
  /** Mount facts in page order. */
  cues: GeneratedLayerCue[];
  /** Fonts embedded in the page. */
  fonts: readonly LayerFont[];
  /** Data document serialised into `data.js`. */
  data: LayerDataDocument;
  /** Block sound placements for the mix, in cue order (task P5.13). */
  sounds: readonly BlockSoundPlacement[];
  /** Resolved cue effect facts in mount order (task P5.13). */
  effects: readonly GeneratedLayerEffect[];
}

/** One cue after layer filtering, index filling, and mount ordering. */
export interface NormalizedCue extends LayerCueInput {
  /** Cue position in the edit list, filled from list order when absent. */
  cueIndex: number;
  /** Cue variables as a plain record (empty when the cue set none). */
  vars: Record<string, unknown>;
}

/**
 * Builds one generator finding from its registered code.
 *
 * @param code - Registered finding code.
 * @param message - One sentence, what is wrong, naming the value.
 * @param hint - One sentence, the exact fix.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
