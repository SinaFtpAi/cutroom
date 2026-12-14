import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutroomError, canonicalJson, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Finding, Frame, Rate } from '@cutroom/core';
import type { BlockManifest, Cue, CueEffect, Layer } from '@cutroom/schema';

import type { CueTimelineMarker, CueTimelineSegment, CueTimelineWord } from './cues.js';
import { CUE_UNKNOWN_BLOCK_CODE } from './cues.js';
import { resolveCueEffects } from './effects.js';
import type { ResolvedCueEffect } from './effects.js';
import { buildBlockMount, compositionIdOf } from './generator.js';
import { parseBlockName } from './manifest.js';
import {
  copyMediaAssets,
  extractCompositionAudio,
  findRemoteFontReferences,
  placeBlockSounds,
  resolveMediaVariables,
  validateBlockSounds,
} from './media.js';
import type { BlockSoundPlacement, MediaStoreIndex, ResolvedMediaAsset } from './media.js';
import type { CutroomCameraFrame } from '../runtime/src/index.js';

/**
 * The layer composition generator (task P5.04, architecture section
 * 5 `compose-layers`): for one graphics layer (`back`, `front`,
 * `wall`, `full`) it generates one HyperFrames composition page
 * holding every cue of that layer as a mounted sub-composition, the
 * built Cutroom runtime (`runtime.js`, from
 * `packages/graphics/runtime/dist`), the generated `data.js`
 * (timeline, words, camera, captions, palette, markers, resolved
 * cues), and `@font-face` rules plus copies for the fonts under
 * `assets/fonts`. Cue variables reach each block only through
 * HyperFrames native bindings (task P5.14): the mount built by
 * `generator.ts` carries them in `data-variable-values`, and
 * `window.__CUTROOM__` installed by the runtime template script
 * carries timing data only.
 *
 * Pages are written under a caller-provided stage folder (a run
 * writes `.cutroom/runs/<id>/stage/<layer>/`); this module owns the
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
 * File-size reason (quality section 1): page building, data
 * serialisation, font discovery, and stage writing stay together
 * because they share the validated layer options, the finding
 * codes, and the mount facts one generation reports; splitting
 * them would thread the same validated cue list through several
 * modules for one cohesive generation lifecycle.
 */

/** Finding code for a generator input outside its allowed shape. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a composition or folder that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a template, runtime, or staged file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for an internal generator invariant that broke. */
const INTERNAL_ERROR_CODE = 'CR-E0003';

/** Font file extensions a layer page can embed with `@font-face`. */
const FONT_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['.otf', '.ttf', '.woff', '.woff2']);

/**
 * Font weight words recognised at the end of a font file stem
 * (`Vazirmatn-ExtraBold.ttf`): the CSS weight the `@font-face` rule
 * declares for that file. Unrecognised suffixes keep the whole stem
 * as the family at weight 400, so an unusual file name still embeds.
 */
const FONT_WEIGHT_BY_SUFFIX: Readonly<Record<string, number>> = {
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
  camera?: readonly CutroomCameraFrame[];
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
  camera: CutroomCameraFrame[];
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
interface NormalizedCue extends LayerCueInput {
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
function generatorFinding(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  return finding(code, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
}

/**
 * Builds the invalid-input error for one generator boundary value.
 *
 * @param message - What is wrong, naming the value.
 * @param hint - The exact fix.
 * @param data - Machine-readable detail for tooling.
 * @returns The error to throw.
 */
function invalidValueError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(generatorFinding(INVALID_VALUE_CODE, message, hint, data));
}

/**
 * Absolute path of the built runtime bundle the generator copies
 * into each layer page (`packages/graphics/runtime/dist/index.js`,
 * produced by `pnpm --filter @cutroom/graphics run build:runtime`).
 *
 * @returns The bundle path as this module resolves it.
 */
export function runtimeBundlePath(): string {
  return fileURLToPath(new URL('../runtime/dist/index.js', import.meta.url));
}

/**
 * Validates the page geometry every builder shares: positive whole
 * width, height, and frame total, and a positive whole-number rate.
 * These values cross from preset data at the node boundary, so a
 * bad one is reported here with its exact fix instead of producing
 * a page HyperFrames would refuse.
 *
 * @param options - Page options to validate.
 * @throws {CutroomError} `CR-E1104` naming the offending value.
 */
function validateLayerGeometry(options: BuildLayerPageOptions): void {
  const checks: readonly { label: string; value: number; hint: string }[] = [
    {
      label: 'width',
      value: options.width,
      hint: 'Set the page width to a positive whole pixel count from the preset format.',
    },
    {
      label: 'height',
      value: options.height,
      hint: 'Set the page height to a positive whole pixel count from the preset format.',
    },
    {
      label: 'totalFrames',
      value: options.totalFrames,
      hint: 'Set the timeline frame total to a positive whole frame count.',
    },
    {
      label: 'rate.num',
      value: options.rate.num,
      hint: 'Set the timeline rate numerator to a positive whole number (30 at 30 fps).',
    },
    {
      label: 'rate.den',
      value: options.rate.den,
      hint: 'Set the timeline rate denominator to a positive whole number (1 at 30 fps).',
    },
  ];
  for (const check of checks) {
    if (!Number.isInteger(check.value) || check.value <= 0) {
      throw invalidValueError(
        `Layer page ${check.label} ${String(check.value)} is not a positive whole number.`,
        check.hint,
        { field: check.label, value: check.value, layer: options.layer },
      );
    }
  }
}

/**
 * Selects one layer's cues, fills missing cue indexes from list
 * order, validates each selected cue's frames, and sorts the
 * result into mount order (start frame, then end frame, then cue
 * index, then block name) so generation never depends on the
 * caller's cue order. A cue ending past the timeline total is
 * kept: HyperFrames cuts composition overrun at the root duration,
 * and cue QA owns the fit rules.
 *
 * @param options - Page options holding the full cue list.
 * @returns The layer's cues in mount order.
 * @throws {CutroomError} `CR-E1104` for a fractional frame or a cue
 *   that would stay on screen for zero or fewer frames.
 */
function layerCuesOf(options: BuildLayerPageOptions): NormalizedCue[] {
  const normalized: NormalizedCue[] = [];
  options.cues.forEach((cue, listIndex) => {
    if (cue.layer !== options.layer) {
      return;
    }
    const cueIndex = cue.cueIndex ?? listIndex;
    if (!Number.isInteger(cue.startFrame) || !Number.isInteger(cue.endFrame)) {
      throw invalidValueError(
        `Cue ${String(cueIndex)} of block '${cue.block}' has fractional frames ${String(cue.startFrame)} to ${String(cue.endFrame)}.`,
        'Resolve cue frames to whole frames before generating the layer page.',
        { block: cue.block, cueIndex, startFrame: cue.startFrame, endFrame: cue.endFrame },
      );
    }
    if (cue.endFrame <= cue.startFrame) {
      throw invalidValueError(
        `Cue ${String(cueIndex)} of block '${cue.block}' would last ${String(cue.endFrame - cue.startFrame)} frames.`,
        'Anchor the cue so it stays on screen for at least one frame.',
        { block: cue.block, cueIndex, startFrame: cue.startFrame, endFrame: cue.endFrame },
      );
    }
    normalized.push({ ...cue, cueIndex, vars: { ...(cue.vars ?? {}) } });
  });
  normalized.sort((left, right) => {
    if (left.startFrame !== right.startFrame) {
      return left.startFrame - right.startFrame;
    }
    if (left.endFrame !== right.endFrame) {
      return left.endFrame - right.endFrame;
    }
    if (left.cueIndex !== right.cueIndex) {
      return left.cueIndex - right.cueIndex;
    }
    return left.block < right.block ? -1 : left.block > right.block ? 1 : 0;
  });
  return normalized;
}

/**
 * Builds the `data.js` document for one layer page from the shared
 * options: timeline geometry at the page rate, frame-space
 * segments, words, markers, and camera, the preset palette and
 * caption groups verbatim, and this layer's cues in mount order.
 *
 * @param options - Page options (geometry validated here).
 * @returns The data document {@link layerDataText} serialises.
 * @throws {CutroomError} `CR-E1104` for invalid geometry or cues.
 */
export function buildLayerData(options: BuildLayerPageOptions): LayerDataDocument {
  validateLayerGeometry(options);
  const cues = layerCuesOf(options);
  return {
    layer: options.layer,
    timeline: {
      fps: options.rate.num / options.rate.den,
      width: options.width,
      height: options.height,
      frames: options.totalFrames,
      durationSeconds: frameToSeconds(toFrame(options.totalFrames), options.rate),
    },
    segments: (options.segments ?? []).map((segment) => ({
      id: segment.id,
      startFrame: segment.startFrame,
      endFrame: segment.endFrame,
    })),
    words: (options.words ?? []).map((word) => ({
      segmentId: word.segmentId,
      text: word.text,
      startFrame: word.startFrame,
      endFrame: word.endFrame,
    })),
    markers: (options.markers ?? []).map((marker) => ({
      name: marker.name,
      frame: marker.frame,
    })),
    camera: (options.camera ?? []).map((cameraFrame) => ({ ...cameraFrame })),
    palette: { ...(options.palette ?? {}) },
    captions: options.captions ?? [],
    cues: cues.map((cue) => {
      // Media variables resolve to staged asset paths here too (task
      // P5.13), purely from the manifest and the store index, so the
      // data file and the mount carry the same values. A block the
      // caller did not supply keeps its raw values: the page builder
      // owns the unknown-block finding for missing sources.
      const source = options.blocks.get(cue.block);
      let cueVars = cue.vars;
      if (source?.manifest.variables.some((variable) => variable.type === 'media')) {
        const resolved = resolveMediaVariables(
          source.manifest,
          cue.vars,
          options.mediaStore,
          cue.cueIndex,
        );
        const firstFinding = resolved.findings[0];
        if (firstFinding !== undefined) {
          throw new CutroomError(firstFinding);
        }
        cueVars = resolved.values;
      }
      return {
        cueIndex: cue.cueIndex,
        block: cue.block,
        startFrame: cue.startFrame,
        endFrame: cue.endFrame,
        durationFrames: cue.endFrame - cue.startFrame,
        vars: cueVars,
      };
    }),
    // Sounds and effects need composition texts, which only the page
    // builder reads; the generator fills both before serialising.
    sounds: [],
    effects: [],
  };
}

/**
 * Serialises one layer data document as its `data.js` text: a
 * do-not-edit header plus the canonical JSON assignment (sorted
 * keys, so the same inputs always produce the same bytes).
 *
 * @param data - Data document from {@link buildLayerData}.
 * @returns The `data.js` file text, ending with a newline.
 */
export function layerDataText(data: LayerDataDocument): string {
  return (
    '// Generated by Cutroom for one graphics layer. Do not edit by hand; regenerate the layer page instead.\n' +
    `window.CUTROOM_LAYER_DATA = ${canonicalJson(data)};\n`
  );
}

/**
 * Escapes one value for a CSS double-quoted string.
 *
 * @param value - Family or file name as written.
 * @returns The value safe inside the quotes.
 */
function escapeCssString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * Names the CSS `format()` word for one font file name.
 *
 * @param fileName - Font file name.
 * @returns The format word, such as `truetype` or `woff2`.
 */
function fontFormatOf(fileName: string): string {
  const extension = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
  switch (extension) {
    case '.woff2': {
      return 'woff2';
    }
    case '.woff': {
      return 'woff';
    }
    case '.otf': {
      return 'opentype';
    }
    default: {
      return 'truetype';
    }
  }
}

/**
 * Builds the `@font-face` CSS lines for the given fonts, in list
 * order, one rule per file so every weight resolves by name.
 *
 * @param fonts - Fonts the page embeds.
 * @returns The CSS text (empty when no fonts), each line ending in a newline.
 */
function fontFaceCss(fonts: readonly LayerFont[]): string {
  return fonts
    .map(
      (font) =>
        `  @font-face { font-family: "${escapeCssString(font.family)}"; src: url("fonts/${escapeCssString(font.fileName)}") format("${fontFormatOf(font.fileName)}"); font-weight: ${String(font.weight)}; }\n`,
    )
    .join('');
}

/**
 * Derives the family and weight of one font file from its stem:
 * `Vazirmatn-ExtraBold.ttf` is family `Vazirmatn` at weight 800.
 * A stem whose last dash segment is no known weight word keeps the
 * whole stem as its family at weight 400.
 *
 * @param fileName - Font file name.
 * @returns The family and CSS weight.
 */
function fontFamilyAndWeightOf(fileName: string): { family: string; weight: number } {
  const stem = fileName.slice(0, fileName.lastIndexOf('.'));
  const lastDash = stem.lastIndexOf('-');
  if (lastDash > 0) {
    const suffix = stem.slice(lastDash + 1).toLowerCase();
    const weight = FONT_WEIGHT_BY_SUFFIX[suffix];
    if (weight !== undefined) {
      return { family: stem.slice(0, lastDash), weight };
    }
  }
  return { family: stem, weight: 400 };
}

/**
 * Lists the embeddable font files of one fonts folder (`assets/fonts`
 * in a workspace), sorted by file name, with the family and weight
 * each file name declares. Non-font files are ignored.
 *
 * @param fontsDir - Absolute folder holding font files.
 * @returns The fonts, sorted by file name.
 * @throws {CutroomError} `CR-E8002` when the folder is missing or not a folder.
 */
export function discoverLayerFonts(fontsDir: string): LayerFont[] {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(fontsDir);
  } catch {
    throw new CutroomError(
      generatorFinding(
        PATH_NOT_FOUND_CODE,
        `Fonts folder ${fontsDir} was not found.`,
        'Point the generator at the workspace assets/fonts folder (cutroom doctor names the pinned font location), or omit the fonts folder.',
        { path: fontsDir },
      ),
    );
  }
  if (!stats.isDirectory()) {
    throw new CutroomError(
      generatorFinding(
        PATH_NOT_FOUND_CODE,
        `Fonts path ${fontsDir} is not a folder.`,
        'Point the generator at a folder holding font files, such as the workspace assets/fonts folder.',
        { path: fontsDir },
      ),
    );
  }
  let entries: string[];
  try {
    // Fonts are copied flat by file name, so only the folder's own
    // files count: a font inside a subfolder would be listed by its
    // bare name and then fail to copy from the top of the folder.
    entries = listFolderFiles(fontsDir, { recursive: false }).map((filePath) => basename(filePath));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Fonts folder ${fontsDir} could not be read: ${detail}`,
        'Check that the fonts folder exists and is readable, then run the command again.',
        { path: fontsDir },
      ),
      { cause: error },
    );
  }
  return entries
    .filter((entry) => FONT_FILE_EXTENSIONS.has(entry.slice(entry.lastIndexOf('.')).toLowerCase()))
    .sort()
    .map((fileName) => ({ ...fontFamilyAndWeightOf(fileName), fileName }));
}

/**
 * Resolves one block's composition inside its block folder: the
 * manifest path segments, the staged source path from the page
 * root, and the composition id the host mount must carry. The
 * segments are POSIX-style so the staged path is identical on
 * every platform; `..` segments and escapes are refused, mirroring
 * the manifest lint rule. Block cues and component effects share
 * this resolver, so both mount through one containment rule.
 *
 * @param blockName - Block manifest name being mounted.
 * @param cueIndex - Cue position for messages.
 * @param source - Block source from discovery.
 * @returns The composition segments, source path, file, id, and text.
 * @throws {CutroomError} `CR-E1104` for an unusable block name or an escaping composition; `CR-E8002` when the composition file is missing.
 */
function compositionOfCue(
  blockName: string,
  cueIndex: number,
  source: LayerBlockSource,
): {
  segments: string[];
  compositionSrc: string;
  file: string;
  compositionId: string;
  text: string;
} {
  const parsed = parseBlockName(blockName);
  if (parsed === undefined) {
    throw invalidValueError(
      `Cue ${String(cueIndex)} names block '${blockName}', which is not a usable block name.`,
      'Use <name> or <group>/<name> with lowercase words joined by dashes, for example series/counter.',
      { block: blockName, cueIndex },
    );
  }
  const segments = source.manifest.composition
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  if (
    segments.length === 0 ||
    segments.includes('..') ||
    source.manifest.composition.includes('\\')
  ) {
    throw invalidValueError(
      `Composition '${source.manifest.composition}' for block '${blockName}' does not stay inside its block folder.`,
      'Name a composition file inside the block folder, without .. or an absolute path.',
      { block: blockName, cueIndex, composition: source.manifest.composition },
    );
  }
  const file = resolve(source.directory, ...segments);
  const relativeToBlock = relative(resolve(source.directory), file);
  if (
    relativeToBlock === '' ||
    relativeToBlock === '..' ||
    relativeToBlock.startsWith(`..${sep}`) ||
    relativeToBlock.startsWith(sep)
  ) {
    throw invalidValueError(
      `Composition '${source.manifest.composition}' for block '${blockName}' resolves outside its block folder.`,
      `Point composition at a file inside ${source.directory}, without a .. path.`,
      { block: blockName, cueIndex, composition: source.manifest.composition },
    );
  }
  if (!existsSync(file)) {
    throw new CutroomError(
      generatorFinding(
        PATH_NOT_FOUND_CODE,
        `Composition '${source.manifest.composition}' for block '${blockName}' was not found.`,
        `Create ${file}, or fix the composition key in the manifest of '${blockName}'.`,
        { block: blockName, cueIndex, path: file },
      ),
    );
  }
  let compositionText: string;
  try {
    compositionText = readFileSync(file, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Composition ${file} for block '${blockName}' could not be read: ${detail}`,
        'Check that the composition file exists and is readable, then run the command again.',
        { block: blockName, path: file },
      ),
      { cause: error },
    );
  }
  const fileStem = (segments.at(-1) ?? 'block').replace(/\.html$/i, '');
  const fallbackId =
    fileStem.replace(/[^A-Za-z0-9_-]+/g, '') || (parsed.segments.at(-1) ?? 'block');
  return {
    segments,
    compositionSrc: ['blocks', ...parsed.segments, ...segments].join('/'),
    file,
    compositionId: compositionIdOf(compositionText) ?? fallbackId,
    text: compositionText,
  };
}

/**
 * Injects the stable element id and track kind into one mount built
 * by the shared builder, which predates layer pages (task P5.14) and
 * owns no element ids. The replace is guarded so a builder format
 * change fails loudly here instead of silently dropping the id.
 *
 * @param mount - Mount markup from `buildBlockMount`.
 * @param elementId - Unique element id for this mount.
 * @param trackKind - Track kind word, such as `graphics` or `effect`.
 * @param subject - What the mount belongs to, for messages.
 * @returns The mount markup with its id injected.
 * @throws {CutroomError} `CR-E0003` when the builder format changed.
 */
function mountWithElementId(
  mount: string,
  elementId: string,
  trackKind: string,
  subject: string,
): string {
  const markup = mount.replace(
    '<div class="clip"',
    `<div id="${elementId}" data-track-kind="${trackKind}" class="clip"`,
  );
  if (markup === mount) {
    throw new CutroomError(
      generatorFinding(
        INTERNAL_ERROR_CODE,
        `${subject} did not accept its layer element id.`,
        'This is an internal Cutroom error; rerun with --debug and report what you ran.',
        { elementId },
      ),
    );
  }
  return markup;
}

/**
 * Builds one effect mount for a resolved cue effect: the component
 * composition mounted natively over the cue timing, carrying the
 * effect's unique prefixed element id so two uses of one component
 * never collide on the page. Media-typed effect variables resolve
 * to staged asset paths exactly like cue media variables (task
 * P5.13, fix round finding 6), so a mount never carries a bare
 * store hash a browser cannot open.
 *
 * @param effect - Resolved effect from `resolveCueEffects`.
 * @param trackPosition - Mount order on this page.
 * @param rate - Timeline rate the seconds convert at.
 * @param manifest - Component manifest declaring the effect variables.
 * @param mediaStore - Store index for media variables, when wired.
 * @returns The mount markup (one line), its fact record, and media assets to stage.
 * @throws {CutroomError} The first media resolution finding.
 */
function mountForEffect(
  effect: ResolvedCueEffect,
  trackPosition: number,
  rate: Rate,
  manifest: BlockManifest,
  mediaStore: MediaStoreIndex | undefined,
): { markup: string; fact: GeneratedLayerEffect; mediaAssets: ResolvedMediaAsset[] } {
  const resolvedMedia = resolveMediaVariables(manifest, effect.vars, mediaStore, effect.cueIndex);
  const firstFinding = resolvedMedia.findings[0];
  if (firstFinding !== undefined) {
    throw new CutroomError(firstFinding);
  }
  const startSeconds = frameToSeconds(toFrame(effect.startFrame), rate);
  const durationSeconds = frameToSeconds(toFrame(effect.endFrame - effect.startFrame), rate);
  const mount = buildBlockMount({
    compositionSrc: effect.compositionSrc,
    compositionId: effect.compositionId,
    startSeconds,
    durationSeconds,
    variables: resolvedMedia.values,
    trackIndex: trackPosition,
  });
  const markup = mountWithElementId(
    mount,
    effect.elementId,
    'effect',
    `Effect mount for cue ${String(effect.cueIndex)}`,
  );
  return {
    markup,
    mediaAssets: resolvedMedia.assets,
    fact: {
      component: effect.component,
      blockName: effect.blockName,
      cueIndex: effect.cueIndex,
      effectIndex: effect.effectIndex,
      elementId: effect.elementId,
      compositionSrc: effect.compositionSrc,
      compositionId: effect.compositionId,
      startFrame: effect.startFrame,
      endFrame: effect.endFrame,
      vars: resolvedMedia.values,
    },
  };
}

/**
 * Builds the mount markup and fact record for one cue: the
 * HyperFrames-native mount from `generator.ts` (cue variables in
 * `data-variable-values`, timing converted from frames to seconds
 * at the timeline rate), carrying the stable element id and track
 * kind HyperFrames lint and Studio editing expect. Media variables
 * resolve to staged asset paths here (task P5.13), so the mount
 * never carries a bare store hash a browser cannot open.
 *
 * @param cue - Normalized cue to mount.
 * @param source - Block source the cue resolves to.
 * @param trackPosition - Zero-based mount order on this page.
 * @param rate - Timeline rate the seconds convert at.
 * @param mediaStore - Store index for media variables, when wired.
 * @returns The mount markup, its fact record, composition text, and media assets.
 * @throws {CutroomError} The first media resolution finding.
 */
function mountForCue(
  cue: NormalizedCue,
  source: LayerBlockSource,
  trackPosition: number,
  rate: Rate,
  mediaStore: MediaStoreIndex | undefined,
): {
  markup: string;
  fact: GeneratedLayerCue;
  compositionText: string;
  mediaAssets: ResolvedMediaAsset[];
} {
  const composition = compositionOfCue(cue.block, cue.cueIndex, source);
  const resolvedMedia = resolveMediaVariables(source.manifest, cue.vars, mediaStore, cue.cueIndex);
  const firstFinding = resolvedMedia.findings[0];
  if (firstFinding !== undefined) {
    throw new CutroomError(firstFinding);
  }
  const startSeconds = frameToSeconds(cue.startFrame, rate);
  const durationSeconds = frameToSeconds(toFrame(cue.endFrame - cue.startFrame), rate);
  const mount = buildBlockMount({
    compositionSrc: composition.compositionSrc,
    compositionId: composition.compositionId,
    startSeconds,
    durationSeconds,
    variables: resolvedMedia.values,
    trackIndex: trackPosition,
  });
  const elementId = `cue-${String(cue.cueIndex)}-${composition.compositionId}`.replace(
    /[^A-Za-z0-9_-]+/g,
    '-',
  );
  const markup = mountWithElementId(
    mount,
    elementId,
    'graphics',
    `Block mount for cue ${String(cue.cueIndex)}`,
  );
  return {
    markup,
    compositionText: composition.text,
    mediaAssets: resolvedMedia.assets,
    fact: {
      cueIndex: cue.cueIndex,
      block: cue.block,
      compositionSrc: composition.compositionSrc,
      compositionId: composition.compositionId,
      startFrame: cue.startFrame,
      endFrame: cue.endFrame,
      startSeconds,
      durationSeconds,
    },
  };
}

/**
 * Reads the default layer template (`templates/layer.html` beside
 * this package's sources).
 *
 * @returns The template text.
 * @throws {CutroomError} `CR-E8004` when the template cannot be read.
 */
function defaultTemplateText(): string {
  const templateFile = fileURLToPath(new URL('../templates/layer.html', import.meta.url));
  try {
    return readFileSync(templateFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer page template ${templateFile} could not be read: ${detail}`,
        'Check that the Cutroom checkout is complete, then run the command again.',
        { path: templateFile },
      ),
      { cause: error },
    );
  }
}

/**
 * Refuses generation when one composition text still fetches a
 * remote font (task P5.13, fix round finding 4): the sync generator
 * owns no `hyperframes-localize-fonts` runner, so a page that would
 * fetch from the network fails here instead of staging untouched.
 * Callers localise fonts into the workspace first (see
 * `localizeStageFonts` in `media.ts`) or copy the font locally.
 *
 * @param compositionText - Composition source text to scan.
 * @param blockName - Block the text belongs to, for the message.
 * @param compositionFile - Composition path the finding points at.
 * @throws {CutroomError} `CR-E1104` naming the first remote reference.
 */
function refuseRemoteFonts(
  compositionText: string,
  blockName: string,
  compositionFile: string,
): void {
  const firstReference = findRemoteFontReferences(compositionText)[0];
  if (firstReference === undefined) {
    return;
  }
  throw new CutroomError(
    finding(INVALID_VALUE_CODE, {
      message: `Composition '${compositionFile}' of block '${blockName}' fetches a remote font ('${firstReference.url}' at line ${String(firstReference.line)}), which makes generation depend on the network.`,
      hint: `Copy the font into the workspace fonts folder and reference it by a relative path, or localise the composition fonts before generating block '${blockName}'.`,
      location: { file: compositionFile, line: firstReference.line },
      data: { block: blockName, url: firstReference.url, line: firstReference.line },
    }),
  );
}

/**
 * Builds one layer page and its mount facts: cues filtered to the
 * layer and ordered, each mounted natively with its block, timing,
 * and variables, fonts declared, and the runtime install script
 * the template carries. Mounts are inserted last so cue variable
 * text can never be mistaken for a template token.
 *
 * @param options - Page options (geometry and cues validated here).
 * @returns The page text and the mount facts in page order.
 * @throws {CutroomError} `CR-E6110` when a cue's block has no source; `CR-E1104` for invalid geometry, cues, or compositions; `CR-E8002` for a missing composition.
 */
function buildLayerPageWithFacts(options: BuildLayerPageOptions): {
  page: string;
  cues: GeneratedLayerCue[];
  sounds: BlockSoundPlacement[];
  effects: GeneratedLayerEffect[];
  mediaAssets: ResolvedMediaAsset[];
} {
  validateLayerGeometry(options);
  const cues = layerCuesOf(options);
  const facts: GeneratedLayerCue[] = [];
  const mountLines: string[] = [];
  const manifestsByName = new Map<string, BlockManifest>(
    [...options.blocks.entries()].map(([name, source]) => [name, source.manifest]),
  );
  const audioByBlock = new Map<string, ReturnType<typeof extractCompositionAudio>>();
  const mediaAssets: ResolvedMediaAsset[] = [];
  const effectFacts: GeneratedLayerEffect[] = [];
  let nextTrackPosition = 0;
  cues.forEach((cue) => {
    const source = options.blocks.get(cue.block);
    if (source === undefined) {
      throw new CutroomError(
        generatorFinding(
          CUE_UNKNOWN_BLOCK_CODE,
          `Cue ${String(cue.cueIndex)} on layer '${options.layer}' names unknown block '${cue.block}'.`,
          `Add block '${cue.block}' to a blocks folder the generator scans (cutroom blocks list names every block it finds), or fix the cue block name.`,
          { block: cue.block, cueIndex: cue.cueIndex, layer: options.layer },
        ),
      );
    }
    const mount = mountForCue(cue, source, nextTrackPosition, options.rate, options.mediaStore);
    nextTrackPosition += 1;
    facts.push(mount.fact);
    mountLines.push(`  ${mount.markup}\n`);
    mediaAssets.push(...mount.mediaAssets);
    // Block sounds validate against the read composition text here
    // (task P5.13, fix round finding 5), exactly as block lint does:
    // an element missing from manifest `sounds`, a duplicate id, or
    // a listed sound with no element fails generation instead of
    // being silently dropped or first-wins in placement.
    const cueCompositionFile = join(
      source.directory,
      ...source.manifest.composition
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.'),
    );
    const soundFindings = validateBlockSounds(source.manifest, mount.compositionText, {
      manifestFile: join(source.directory, 'block.yaml'),
      compositionFile: cueCompositionFile,
    });
    const firstSoundFinding = soundFindings[0];
    if (firstSoundFinding !== undefined) {
      throw new CutroomError(firstSoundFinding);
    }
    refuseRemoteFonts(mount.compositionText, cue.block, cueCompositionFile);
    if (!audioByBlock.has(cue.block)) {
      audioByBlock.set(cue.block, extractCompositionAudio(mount.compositionText));
    }
    // Registry component effects (task P5.13) mount beside their cue
    // block over the cue timing, each with its prefixed element id.
    if (cue.effects !== undefined && cue.effects.length > 0) {
      const syntheticCue: Cue = {
        block: cue.block,
        at: { frame: cue.startFrame },
        layer: cue.layer,
        vars: cue.vars,
        effects: [...cue.effects],
      };
      const componentTexts = new Map<string, string>();
      for (const effectInput of cue.effects) {
        const componentSource =
          options.blocks.get(effectInput.component) ??
          options.blocks.get(`registry/${effectInput.component.replace(/^registry\//, '')}`);
        if (componentSource !== undefined) {
          const componentComposition = compositionOfCue(
            componentSource.manifest.name,
            cue.cueIndex,
            componentSource,
          );
          componentTexts.set(componentSource.manifest.name, componentComposition.text);
        }
      }
      const resolvedEffects = resolveCueEffects({
        cue: syntheticCue,
        cueIndex: cue.cueIndex,
        startFrame: cue.startFrame,
        endFrame: cue.endFrame,
        manifests: manifestsByName,
        componentTexts,
      });
      const firstFinding = resolvedEffects.findings[0];
      if (firstFinding !== undefined) {
        throw new CutroomError(firstFinding);
      }
      for (const effect of resolvedEffects.effects) {
        const effectManifest = manifestsByName.get(effect.blockName);
        if (effectManifest === undefined) {
          throw new CutroomError(
            generatorFinding(
              CUE_UNKNOWN_BLOCK_CODE,
              `Cue ${String(cue.cueIndex)} effect '${effect.component}' names unknown component block '${effect.blockName}'.`,
              `Add block '${effect.blockName}' to a blocks folder the generator scans (cutroom blocks list names every block it finds).`,
              { block: effect.blockName, component: effect.component, cueIndex: cue.cueIndex },
            ),
          );
        }
        const effectComponentText = componentTexts.get(effect.blockName) ?? '';
        const effectSource = options.blocks.get(effect.blockName);
        const effectCompositionFile =
          effectSource === undefined
            ? effect.blockName
            : join(
                effectSource.directory,
                ...effectManifest.composition
                  .split('/')
                  .filter((segment) => segment !== '' && segment !== '.'),
              );
        refuseRemoteFonts(effectComponentText, effect.blockName, effectCompositionFile);
        const effectMount = mountForEffect(
          effect,
          nextTrackPosition,
          options.rate,
          effectManifest,
          options.mediaStore,
        );
        nextTrackPosition += 1;
        mediaAssets.push(...effectMount.mediaAssets);
        effectFacts.push(effectMount.fact);
        mountLines.push(`  ${effectMount.markup}\n`);
      }
    }
  });
  // Block sounds place at their cue frames for the mix (task P5.13);
  // an unplaceable sound fails generation instead of being dropped.
  const placedSounds = placeBlockSounds(
    cues.map((cue) => ({
      block: cue.block,
      startFrame: cue.startFrame,
      cueIndex: cue.cueIndex,
    })),
    manifestsByName,
    audioByBlock,
    options.rate,
  );
  const firstSoundFinding = placedSounds.findings[0];
  if (firstSoundFinding !== undefined) {
    throw new CutroomError(firstSoundFinding);
  }
  const template = options.templateText ?? defaultTemplateText();
  const durationSeconds = frameToSeconds(toFrame(options.totalFrames), options.rate);
  const replacements: readonly (readonly [string, string])[] = [
    ['{{LAYER}}', options.layer],
    ['{{WIDTH}}', String(options.width)],
    ['{{HEIGHT}}', String(options.height)],
    ['{{DURATION_SECONDS}}', String(durationSeconds)],
    ['{{FONT_FACES}}', fontFaceCss(options.fonts ?? [])],
    ['{{MOUNTS}}', mountLines.join('')],
  ];
  let page = template;
  for (const [token, value] of replacements) {
    if (!page.includes(token)) {
      throw new CutroomError(
        generatorFinding(
          INTERNAL_ERROR_CODE,
          `Layer page template is missing its ${token} token.`,
          'This is an internal Cutroom error; rerun with --debug and report what you ran.',
          { token },
        ),
      );
    }
    page = page.replaceAll(token, value);
  }
  // The assembled page itself (template, font faces, mounts) must
  // not fetch a remote font either (fix round finding 4).
  refuseRemoteFonts(page, options.layer, 'index.html');
  return { page, cues: facts, sounds: placedSounds.placements, effects: effectFacts, mediaAssets };
}

/**
 * Builds the HyperFrames page text for one graphics layer (see the
 * module note): root composition at the full timeline duration,
 * one native mount per layer cue, font faces, and the runtime and
 * data scripts in load order.
 *
 * @param options - Page options.
 * @returns The page HTML text, ending with a newline.
 * @throws {CutroomError} See {@link buildLayerPageWithFacts}.
 */
export function buildLayerPage(options: BuildLayerPageOptions): string {
  return buildLayerPageWithFacts(options).page;
}

/**
 * Reads the runtime bundle text to copy into a layer page: the
 * caller's text when given, else the file at `runtimePath` or the
 * built bundle default.
 *
 * @param options - Generation options carrying the runtime choice.
 * @returns The runtime bundle text.
 * @throws {CutroomError} `CR-E8004` naming the build command when the bundle cannot be read.
 */
function runtimeTextOf(options: GenerateLayerOptions): string {
  if (options.runtimeText !== undefined) {
    return options.runtimeText;
  }
  const runtimeFile = options.runtimePath ?? runtimeBundlePath();
  try {
    return readFileSync(runtimeFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Cutroom runtime bundle ${runtimeFile} could not be read: ${detail}`,
        'Run pnpm --filter @cutroom/graphics run build:runtime in the Cutroom checkout, then run the command again.',
        { path: runtimeFile },
      ),
      { cause: error },
    );
  }
}

/**
 * Writes one staged file through a temp path renamed into place, so
 * an interrupted generation never leaves a half-written page under
 * its final name (constitution C4).
 *
 * @param filePath - Absolute destination path.
 * @param text - File content.
 */
function writeStagedFile(filePath: string, text: string): void {
  atomicWriteCounter += 1;
  const tempPath = `${filePath}.tmp-${String(process.pid)}-${String(atomicWriteCounter)}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, text, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only: the caller reports the write failure.
    }
    throw error;
  }
}

/** Distinguishes temp files of two writes in the same process. */
let atomicWriteCounter = 0;

/**
 * Generates one layer page into its stage folder: `index.html`
 * (the page), `data.js` (the {@link LayerDataDocument}), and
 * `runtime.js` (the built runtime bundle), plus a copy of each
 * used block folder under `blocks/<block name>/` and each font
 * under `fonts/`, so the stage folder opens as a self-contained
 * HyperFrames project. Generation is deterministic: the same
 * options always produce the same bytes.
 *
 * @param options - Page options plus stage folder and copy choices.
 * @returns The staged files, embedded fonts, mount facts, and data.
 * @throws {CutroomError} See {@link buildLayerPage}; `CR-E8004` when the runtime bundle or a staged copy cannot be read or written.
 */
export function generateLayerPage(options: GenerateLayerOptions): GeneratedLayer {
  const fonts =
    options.fontsDir === undefined ? (options.fonts ?? []) : discoverLayerFonts(options.fontsDir);
  const { page, cues, sounds, effects, mediaAssets } = buildLayerPageWithFacts({
    ...options,
    fonts,
  });
  const data = buildLayerData({ ...options, fonts });
  // The page builder read the compositions, so it owns the sound
  // placements and effect facts the pure data builder cannot see.
  data.sounds = sounds;
  data.effects = effects;
  const runtimeText = runtimeTextOf(options);
  const stageDir = resolve(options.stageDir);
  try {
    mkdirSync(stageDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Stage folder ${stageDir} could not be created: ${detail}`,
        'Check that the stage folder path is writable, then run the command again.',
        { path: stageDir },
      ),
      { cause: error },
    );
  }
  // Copy each used block folder once, beside the page, at the same
  // relative path its mount references. Effect component folders
  // (task P5.13) ride along the same way, so a mounted component
  // finds its composition beside the page.
  if (options.copyBlocks !== false) {
    const copiedBlocks = new Set<string>();
    const blockNamesToCopy = [
      ...cues.map((cueFact) => cueFact.block),
      ...effects.map((effectFact) => effectFact.blockName),
    ];
    for (const blockName of blockNamesToCopy) {
      if (copiedBlocks.has(blockName)) {
        continue;
      }
      copiedBlocks.add(blockName);
      const source = options.blocks.get(blockName);
      if (source === undefined) {
        continue;
      }
      const parsed = parseBlockName(blockName);
      const destination = join(stageDir, 'blocks', ...(parsed?.segments ?? blockName.split('/')));
      try {
        cpSync(source.directory, destination, { recursive: true });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutroomError(
          generatorFinding(
            FILE_IO_CODE,
            `Block '${blockName}' could not be copied into ${destination}: ${detail}`,
            'Check that the block folder exists and is readable, then run the command again.',
            { block: blockName, path: source.directory },
          ),
          { cause: error },
        );
      }
    }
  }
  // Stage media assets verified against their store hashes (task
  // P5.13); a media variable with no store root cannot be staged
  // honestly, so generation refuses instead of shipping a dead path.
  if (mediaAssets.length > 0) {
    if (options.mediaRoot === undefined) {
      throw new CutroomError(
        generatorFinding(
          PATH_NOT_FOUND_CODE,
          `Cue media assets (${mediaAssets.map((asset) => asset.assetPath).join(', ')}) have no media store root to stage from.`,
          'Pass mediaRoot (the media-store folder) with mediaStore so the generator can copy the verified objects beside the page.',
          { assets: mediaAssets.map((asset) => asset.assetPath) },
        ),
      );
    }
    copyMediaAssets({ stageDir, mediaRoot: options.mediaRoot, assets: mediaAssets });
  }
  if (options.fontsDir !== undefined) {
    for (const font of fonts) {
      const destination = join(stageDir, 'fonts', font.fileName);
      try {
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(options.fontsDir, font.fileName), destination);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutroomError(
          generatorFinding(
            FILE_IO_CODE,
            `Font ${font.fileName} could not be copied into ${destination}: ${detail}`,
            'Check that the fonts folder is readable and the stage folder is writable, then run the command again.',
            { path: destination },
          ),
          { cause: error },
        );
      }
    }
  }
  const pageFile = join(stageDir, 'index.html');
  const dataFile = join(stageDir, 'data.js');
  const runtimeFile = join(stageDir, 'runtime.js');
  try {
    writeStagedFile(runtimeFile, runtimeText);
    writeStagedFile(dataFile, layerDataText(data));
    writeStagedFile(pageFile, page);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer page for '${options.layer}' could not be written into ${stageDir}: ${detail}`,
        'Check that the stage folder is writable, then run the command again.',
        { path: stageDir, layer: options.layer },
      ),
      { cause: error },
    );
  }
  return {
    layer: options.layer,
    stageDir,
    pageFile,
    dataFile,
    runtimeFile,
    cues,
    fonts,
    data,
    sounds,
    effects,
  };
}

/** Script id the bundled page embeds its project payload under. */
const PROJECT_PAYLOAD_ID = 'cutroom-layer-project';

/**
 * Lists the files of one folder as absolute paths sorted by path,
 * walking subfolders unless `recursive` is false. A symlink is listed
 * as one file entry and never walked, so a link cycle cannot loop; an
 * unreadable folder throws the underlying filesystem error, and
 * callers decide whether that is a finding or a tolerated miss.
 * Cache-key file discovery, font discovery, and bundling share this
 * listing so a block folder and a fonts folder are listed by one rule.
 *
 * @param folder - Absolute folder to list.
 * @param options - `recursive: false` lists only the folder's own
 *   files, the shape of a flat fonts folder; the default walks every
 *   subfolder, the shape of a block folder copied whole.
 * @returns Absolute file paths, sorted.
 */
export function listFolderFiles(folder: string, options: { recursive?: boolean } = {}): string[] {
  const recursive = options.recursive !== false;
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (recursive) {
          walk(entryPath);
        }
      } else {
        files.push(entryPath);
      }
    }
  };
  walk(folder);
  return files.sort();
}

/**
 * Bundles one generated stage folder into a single page the executor
 * can publish: the page keeps its block mounts, while `data.js` and
 * `runtime.js` are inlined, and every staged file (including the
 * original `index.html`, block folders, and fonts) travels base64 in
 * a JSON payload script. The executor publishes one file per output
 * port, so without this bundle a cache hit would materialise only
 * `index.html` and leave the project's siblings behind (P5.04 fix
 * round, finding 1). {@link materializeLayerProject} reconstructs the
 * project from the payload before a renderer opens the page.
 *
 * @param generated - Outcome of {@link generateLayerPage}.
 * @returns Absolute path of the bundled page inside the stage folder.
 * @throws {CutroomError} `CR-E8004` when a staged file cannot be read or the bundle cannot be written.
 */
export function bundleLayerProject(generated: GeneratedLayer): string {
  const bundleFile = join(generated.stageDir, `${generated.layer}.html`);
  const files: Record<string, string> = {};
  try {
    for (const filePath of listFolderFiles(generated.stageDir)) {
      if (filePath === bundleFile) {
        continue;
      }
      // POSIX-relative names keep the payload identical on every platform.
      const relativePath = relative(generated.stageDir, filePath).split(sep).join('/');
      files[relativePath] = readFileSync(filePath).toString('base64');
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer project ${generated.stageDir} could not be read for bundling: ${detail}`,
        'Check that the stage folder is readable, then run the command again.',
        { path: generated.stageDir, layer: generated.layer },
      ),
      { cause: error },
    );
  }
  const dataText = readFileSync(generated.dataFile, 'utf8');
  const runtimeText = readFileSync(generated.runtimeFile, 'utf8');
  const payload = JSON.stringify({
    format: 1,
    layer: generated.layer,
    files: Object.fromEntries(
      Object.entries(files).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }).replaceAll('</script', '<\\/script');
  // The runtime arrives as a data URL module so the published page
  // imports it without a sibling runtime.js; data.js becomes one
  // inline script for the same reason.
  const runtimeUrl = `data:text/javascript;base64,${Buffer.from(runtimeText, 'utf8').toString('base64')}`;
  const page = readFileSync(generated.pageFile, 'utf8')
    .replace(
      '<script src="data.js"></script>',
      `<script>${dataText.replaceAll('</script', '<\\/script')}</script>`,
    )
    .replace(/from\s+(['"])\.\/runtime\.js\1/u, `from "${runtimeUrl}"`)
    .replace(
      '</body>',
      `<script type="application/json" id="${PROJECT_PAYLOAD_ID}">${payload}</script></body>`,
    );
  try {
    writeStagedFile(bundleFile, page);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page for '${generated.layer}' could not be written into ${generated.stageDir}: ${detail}`,
        'Check that the stage folder is writable, then run the command again.',
        { path: bundleFile, layer: generated.layer },
      ),
      { cause: error },
    );
  }
  return bundleFile;
}

/**
 * Reconstructs one layer project from a page written by
 * {@link bundleLayerProject}: every file of the payload lands under
 * the destination folder, including the original `index.html`, so a
 * renderer opens a complete HyperFrames project after a cache hit
 * materialised only the bundled page.
 *
 * @param bundleFile - Bundled page returned as the composition asset.
 * @param destinationDir - Empty or missing folder the project lands in.
 * @returns Absolute path of the reconstructed `index.html`.
 * @throws {CutroomError} `CR-E8004` when the payload is missing or unusable, or a file cannot be written.
 */
export function materializeLayerProject(bundleFile: string, destinationDir: string): string {
  let payload: { format?: unknown; files?: unknown };
  try {
    const page = readFileSync(bundleFile, 'utf8');
    const match = new RegExp(
      `<script type="application/json" id="${PROJECT_PAYLOAD_ID}">([\\s\\S]*?)</script>`,
      'u',
    ).exec(page);
    if (match?.[1] === undefined) {
      throw new Error('the project payload script is missing');
    }
    payload = JSON.parse(match[1].replaceAll('<\\/script', '</script')) as {
      format?: unknown;
      files?: unknown;
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries no usable project payload: ${detail}`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
      { cause: error },
    );
  }
  if (
    payload.format !== 1 ||
    typeof payload.files !== 'object' ||
    payload.files === null ||
    Array.isArray(payload.files)
  ) {
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries an unsupported project payload.`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
    );
  }
  const destinationRoot = resolve(destinationDir);
  for (const [relativePath, base64Text] of Object.entries(payload.files)) {
    if (typeof base64Text !== 'string') {
      throw new CutroomError(
        generatorFinding(
          FILE_IO_CODE,
          `Bundled layer page ${bundleFile} names a file without content.`,
          'Regenerate the layer page with the compose-layers node, then run the command again.',
          { path: bundleFile, file: relativePath },
        ),
      );
    }
    const filePath = resolve(destinationRoot, relativePath);
    if (filePath !== destinationRoot && !filePath.startsWith(`${destinationRoot}${sep}`)) {
      throw new CutroomError(
        generatorFinding(
          FILE_IO_CODE,
          `Bundled layer page ${bundleFile} names a file outside its project folder.`,
          'Regenerate the layer page with the compose-layers node, then run the command again.',
          { path: bundleFile, file: relativePath },
        ),
      );
    }
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, Buffer.from(base64Text, 'base64'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutroomError(
        generatorFinding(
          FILE_IO_CODE,
          `Layer project file ${filePath} could not be written: ${detail}`,
          'Check that the destination folder is writable, then run the command again.',
          { path: filePath },
        ),
        { cause: error },
      );
    }
  }
  const pageFile = join(destinationRoot, 'index.html');
  if (!existsSync(pageFile)) {
    throw new CutroomError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries no index.html.`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
    );
  }
  return pageFile;
}
