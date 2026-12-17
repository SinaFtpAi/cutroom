import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import {
  bundleLayerProject,
  discoverBlocks,
  generateLayerPage,
  listFolderFiles,
  runtimeBundlePath,
} from '@cutwright/graphics';
import type { LayerBlockSource, LayerCueInput } from '@cutwright/graphics';
import { CueEffectSchema, IdSchema, LayerSchema } from '@cutwright/schema';
import { z } from 'zod';

import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `compose-layers` node kind (task P5.04, architecture section
 * 5): a pure TypeScript node, no bridge process, that wraps the
 * graphics layer generator and stages one HyperFrames composition
 * page per graphics layer, stamped as a `composition` asset per
 * layer (`back`, `front`, `wall`, `full`). Each asset is the layer's
 * bundled page: the page inlines its data and runtime and carries
 * the staged block folders and fonts in a project payload, because
 * the executor publishes one file per output port and a cache hit
 * materialises only that file (P5.04 fix round, finding 1). A
 * renderer calls `materializeLayerProject` to restore the full
 * HyperFrames project from the page before it opens `index.html`.
 *
 * Inputs follow what compile time can know (constitution C3), the
 * same split as the `cues` node: the `cues` asset carries the
 * resolved frame-space cues, rate, and palette, and the `captions`
 * asset carries the timeline segments and words the compiler
 * cannot know. Params may supply any of those directly (direct
 * node use, tests) and win over the assets. Block manifests are
 * discovered from the wired blocks folders (`builtinBlocksDir`,
 * `workspaceBlocksDir`) instead of travelling in params, filtered
 * by the preset `blocks` globs when the compiler supplies them;
 * fontsDir names the folder fonts are copied from.
 *
 * Wiring note: the compiler's provisional ports and params for
 * this kind (`video` pass-through, `{blocks, palette}`) predate
 * this implementation, exactly as the `cues` kind's did; pointing
 * a compiled plan at these ports is runner wiring in a later
 * task, not part of this node. The params schema accepts the
 * compiled shape so that wiring only adds fields.
 */

/**
 * Memory cap for one compose-layers run, in megabytes. Generation
 * copies block folders and font files and serialises page data in
 * memory; the compiler's provisional 512 MB declaration for this
 * kind stands.
 */
export const COMPOSE_LAYERS_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const COMPOSE_LAYERS_NODE_VERSION = '2' as const;

/** Graphics layers in page order, one composition asset each. */
const LAYERS = ['back', 'front', 'wall', 'full'] as const;

/**
 * One exact frame count at the params boundary: a whole frame at or
 * after 0, as JSON numbers arrive, before {@link toFrame} brands it.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/** One kept segment in frame space, shared by params and the captions asset. */
const ComposeSegmentSchema = z
  .strictObject({
    id: IdSchema.describe('Segment id words and cues belong to, such as L04.'),
    startFrame: FrameCountSchema.describe('First frame of the segment, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the segment, exclusive.'),
  })
  .describe('One kept segment in frame space.');

/** One aligned word in frame space, shared by params and the captions asset. */
const ComposeWordSchema = z
  .strictObject({
    segmentId: IdSchema.describe('Segment the word was spoken in, such as L04.'),
    text: z.string().min(1).describe('Word text exactly as spoken.'),
    startFrame: FrameCountSchema.describe('First frame of the word, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the word, exclusive.'),
  })
  .describe('One aligned word in frame space.');

/** One resolved cue in frame space, as the cues asset and params carry it. */
const ComposeCueSchema = z
  .strictObject({
    block: z.string().trim().min(1).describe('Block manifest name, such as series/counter.'),
    layer: LayerSchema.describe('Graphics layer the cue renders on.'),
    startFrame: FrameCountSchema.describe('First frame of the cue, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the cue, exclusive.'),
    vars: z
      .record(z.string(), z.unknown())
      .describe('Cue variable values carried natively on the block mount.')
      .optional(),
    cueIndex: z
      .number()
      .int()
      .nonnegative()
      .describe('Position of the cue in the edit cue list.')
      .optional(),
    effects: z
      .array(CueEffectSchema.describe('One registry component applied to this cue as an effect.'))
      .describe('Registry component effects merged over this cue (task P5.13).')
      .optional(),
  })
  .describe('One resolved graphics cue in frame space.');

/** One rational timeline rate at the params boundary. */
const ComposeRateSchema = z
  .strictObject({
    num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
    den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
  })
  .describe('Rational timeline rate the frames were converted at.');

/**
 * Params of the `compose-layers` node kind. Every field is
 * optional: the compiler today emits only `blocks` (preset block
 * globs) and `palette`, the timeline and cues ride in the input
 * assets, and the defaults are the base reel profile (1080 by
 * 1920). Wiring that supplies format width, height, and rate in
 * params wins over asset and default values.
 */
export const ComposeLayersParamsSchema = z.strictObject({
  cues: z
    .array(ComposeCueSchema)
    .describe('Resolved frame-space cues; wins over the cues asset when supplied.')
    .optional(),
  segments: z
    .array(ComposeSegmentSchema)
    .describe('Kept segments of the timeline in frames; wins over the captions asset.')
    .optional(),
  words: z
    .array(ComposeWordSchema)
    .describe('Aligned words of the timeline in frames; wins over the captions asset.')
    .optional(),
  markers: z
    .array(
      z
        .strictObject({
          name: IdSchema.describe('Marker name blocks can anchor to, such as punch.'),
          frame: FrameCountSchema.describe('Frame the marker sits on.'),
        })
        .describe('One named time marker in frames.'),
    )
    .describe('Named time markers of the timeline in frames.')
    .optional(),
  camera: z
    .array(
      z
        .strictObject({
          scale: z.number().describe('Scale from source pixels to output pixels.'),
          x0: z.number().describe('Left edge of the visible source window, in source pixels.'),
          y0: z.number().describe('Top edge of the visible source window, in source pixels.'),
          layout: z.string().describe('Layout name for the frame, such as F or S.').optional(),
        })
        .describe('One per-frame camera state.'),
    )
    .describe('Per-frame camera states, one entry per output frame.')
    .optional(),
  captions: z
    .unknown()
    .describe('Caption groups written verbatim into each layer data file.')
    .optional(),
  palette: z
    .record(z.string(), z.unknown())
    .describe('Named colour tokens of the preset; wins over the cues asset palette.')
    .optional(),
  blocks: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .describe('A graphics block glob or name available to this preset, such as series/*.'),
    )
    .describe('Preset block globs filtering discovered blocks by name.')
    .optional(),
  builtinBlocksDir: z
    .string()
    .trim()
    .min(1)
    .describe('Absolute built-in blocks folder to discover blocks under.')
    .optional(),
  workspaceBlocksDir: z
    .string()
    .trim()
    .min(1)
    .describe('Absolute workspace blocks folder to discover blocks under.')
    .optional(),
  fontsDir: z
    .string()
    .trim()
    .min(1)
    .describe('Absolute fonts folder (assets/fonts) fonts are copied from.')
    .optional(),
  mediaStore: z
    .record(
      z.string().describe('Media-store hash (64 lowercase hex characters).'),
      z
        .strictObject({
          path: z
            .string()
            .trim()
            .min(1)
            .describe('Object path relative to the media-store root, such as broll/clip.mp4.'),
        })
        .describe('One media-store object keyed by its hash.'),
    )
    .describe(
      'Media store index resolving media variables to staged assets (task P5.13); required whenever a cue sets a media variable.',
    )
    .optional(),
  mediaRoot: z
    .string()
    .trim()
    .min(1)
    .describe('Absolute media-store folder holding the objects mediaStore indexes.')
    .optional(),
  width: z
    .number()
    .int()
    .positive()
    .describe('Output frame width in pixels; defaults to 1080.')
    .optional(),
  height: z
    .number()
    .int()
    .positive()
    .describe('Output frame height in pixels; defaults to 1920.')
    .optional(),
  totalFrames: z
    .number()
    .int()
    .positive()
    .describe('Total timeline frames; defaults to the last segment or cue end.')
    .optional(),
  rate: ComposeRateSchema.describe(
    'Rational timeline rate; wins over the cues asset rate.',
  ).optional(),
});
export type ComposeLayersParams = z.infer<typeof ComposeLayersParamsSchema>;

/**
 * The timeline fields the node reads from its `captions` input asset
 * when params omit them, plus the caption groups passed through to
 * the layer data files. Other asset keys are ignored.
 */
const ComposeCaptionsAssetSchema = z.object({
  segments: z.array(ComposeSegmentSchema).optional(),
  words: z.array(ComposeWordSchema).optional(),
  captions: z.unknown().optional(),
});

/**
 * The resolved-cue fields the node reads from its `cues` input
 * asset: cues in frames, the rate they converted at, and the
 * preset palette. Extra keys the cues node writes (anchors, safe
 * zone) are ignored here.
 */
const ComposeCuesAssetSchema = z.object({
  cues: z
    .array(
      z.object({
        block: z.string(),
        layer: LayerSchema,
        startFrame: FrameCountSchema,
        endFrame: FrameCountSchema,
        vars: z.record(z.string(), z.unknown()).optional(),
        cueIndex: z.number().int().nonnegative().optional(),
        effects: z.array(CueEffectSchema).optional(),
      }),
    )
    .optional(),
  rate: ComposeRateSchema.optional(),
  palette: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Tells whether one block name passes the preset block filter: no
 * filter (or `*`) admits every block, a trailing `/*` admits the
 * group under that prefix, anything else must match exactly. The
 * preset `graphics.blocks` list carries globs such as `series/*`,
 * and an exact name always passes.
 *
 * @param blockName - Discovered block name, such as `series/counter`.
 * @param patterns - Preset block globs, when the compiler supplied any.
 * @returns True when the block is available to this preset.
 */
export function blockMatchesPatterns(
  blockName: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (patterns === undefined) {
    return true;
  }
  if (patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => {
    if (pattern === '*') {
      return true;
    }
    if (pattern.endsWith('/*')) {
      return blockName.startsWith(pattern.slice(0, -1));
    }
    return blockName === pattern;
  });
}

/** Options for {@link discoverBlockSources}: block roots, globs and env. */
export interface DiscoverBlockSourcesOptions {
  /** Absolute built-in blocks folder to discover under. */
  builtinBlocksDir?: string | undefined;
  /** Absolute workspace blocks folder to discover under. */
  workspaceBlocksDir?: string | undefined;
  /** Preset block globs; omitted admits every block, empty admits none. */
  blocks?: readonly string[] | undefined;
  /** Environment for block manifest `${VAR}` expansion. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Discovers the clean block sources one run may mount: blocks with a
 * loaded manifest and no findings from the wired roots, filtered by
 * the preset block globs ({@link blockMatchesPatterns}). Shared by the
 * compose node and the check command so both admit exactly the same
 * blocks.
 *
 * @param options - Block roots, preset globs and env.
 * @returns Block sources by manifest name.
 */
export function discoverBlockSources(
  options: DiscoverBlockSourcesOptions,
): Map<string, LayerBlockSource> {
  const roots: { builtinBlocksDir?: string; workspaceBlocksDir?: string } = {
    ...(options.builtinBlocksDir === undefined
      ? {}
      : { builtinBlocksDir: options.builtinBlocksDir }),
    ...(options.workspaceBlocksDir === undefined
      ? {}
      : { workspaceBlocksDir: options.workspaceBlocksDir }),
  };
  const sources = new Map<string, LayerBlockSource>();
  for (const block of discoverBlocks(roots, options.env ?? {}).blocks) {
    if (block.manifest === undefined || block.findings.length > 0) {
      continue;
    }
    if (!blockMatchesPatterns(block.name, options.blocks)) {
      continue;
    }
    sources.set(block.manifest.name, {
      manifest: block.manifest,
      directory: block.directory,
    });
  }
  return sources;
}

/**
 * Reads one JSON input asset document and parses it with its
 * schema at this boundary. Read and parse failures become
 * `CR-E2001` process failures naming the port, never stack traces.
 *
 * @param asset - Input asset to read.
 * @param portName - Port the asset arrived on, for messages.
 * @param schema - Zod schema the document must satisfy.
 * @param signal - Abort signal for the read.
 * @returns The parsed document.
 */
async function readJsonAsset<Parsed>(
  asset: Asset,
  portName: string,
  schema: z.ZodType<Parsed>,
  signal: AbortSignal,
): Promise<Parsed> {
  let text: string;
  try {
    text = await readFile(asset.path, { encoding: 'utf8', signal });
  } catch (error) {
    throw processFailure(
      `The ${portName} input of the compose-layers node could not be read.`,
      `Check that the ${portName} asset exists and is readable, then run the node again.`,
      { reason: 'unreadable-input', input: portName, path: asset.path },
      error,
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(text) as unknown;
  } catch (error) {
    throw processFailure(
      `The ${portName} input of the compose-layers node is not valid JSON.`,
      `Regenerate the ${portName} asset, or fix its JSON, then run the node again.`,
      { reason: 'invalid-input-json', input: portName, path: asset.path },
      error,
    );
  }
  const parsed = schema.safeParse(document);
  if (!parsed.success) {
    throw processFailure(
      `The ${portName} input of the compose-layers node carries no usable document.`,
      `Supply the ${portName} fields in the asset, or in the compose-layers node params.`,
      { reason: 'invalid-input-document', input: portName, path: asset.path },
    );
  }
  return parsed.data;
}

/**
 * Discovers the block sources one generation may mount: clean
 * blocks (a loaded manifest with no findings) from the wired
 * roots, filtered by the preset block globs. Broken blocks stay
 * out on purpose: `blocks lint` owns manifest health, and a cue
 * naming a broken block fails generation as an unknown block
 * naming `cutwright blocks list` as the place that shows why.
 *
 * @param params - Node params naming the roots and globs.
 * @returns Block sources by manifest name.
 */
function discoverSources(params: ComposeLayersParams): Map<string, LayerBlockSource> {
  return discoverBlockSources({
    ...(params.builtinBlocksDir === undefined ? {} : { builtinBlocksDir: params.builtinBlocksDir }),
    ...(params.workspaceBlocksDir === undefined
      ? {}
      : { workspaceBlocksDir: params.workspaceBlocksDir }),
    ...(params.blocks === undefined ? {} : { blocks: params.blocks }),
  });
}

/**
 * Collects the files whose bytes change this node's output for
 * the cache key: every file of every admitted block folder, every
 * font file, and the built runtime bundle. Params arrive
 * unvalidated here (the executor hashes before schema checks in
 * plan explanation), so anything unexpected simply yields no
 * files instead of throwing.
 *
 * @param params - Raw spec params.
 * @returns Existing file paths; the built runtime bundle is always
 *   listed because every layer page copies it, even when params
 *   name no folders.
 */
function composeParamFilePaths(params: unknown): string[] {
  try {
    if (typeof params !== 'object' || params === null) {
      return [];
    }
    const record = params as Record<string, unknown>;
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' && value !== '' ? value : undefined;
    const patterns = Array.isArray(record.blocks)
      ? record.blocks.filter((entry): entry is string => typeof entry === 'string')
      : undefined;
    const parsed: ComposeLayersParams = {
      ...(asString(record.builtinBlocksDir) === undefined
        ? {}
        : { builtinBlocksDir: asString(record.builtinBlocksDir) }),
      ...(asString(record.workspaceBlocksDir) === undefined
        ? {}
        : { workspaceBlocksDir: asString(record.workspaceBlocksDir) }),
      ...(asString(record.fontsDir) === undefined ? {} : { fontsDir: asString(record.fontsDir) }),
      ...(patterns === undefined ? {} : { blocks: patterns }),
    };
    const files = new Set<string>();
    const register = (filePath: string): void => {
      if (existsSync(filePath)) {
        files.add(filePath);
      }
    };
    const roots: { builtinBlocksDir?: string; workspaceBlocksDir?: string } = {
      ...(parsed.builtinBlocksDir === undefined
        ? {}
        : { builtinBlocksDir: parsed.builtinBlocksDir }),
      ...(parsed.workspaceBlocksDir === undefined
        ? {}
        : { workspaceBlocksDir: parsed.workspaceBlocksDir }),
    };
    if (roots.builtinBlocksDir !== undefined || roots.workspaceBlocksDir !== undefined) {
      for (const block of discoverBlocks(roots, {}).blocks) {
        if (block.manifest === undefined) {
          continue;
        }
        if (!blockMatchesPatterns(block.name, patterns)) {
          continue;
        }
        // Generation copies the whole block folder, so every file in
        // it changes the output; hashing only the manifest and the
        // composition would reuse a stale stage after a CSS, script,
        // image, or font edit inside the block (fix round, finding 2).
        for (const blockFile of listFolderFiles(block.directory)) {
          register(blockFile);
        }
      }
    }
    if (parsed.fontsDir !== undefined && existsSync(parsed.fontsDir)) {
      // The generator copies only the fonts folder's own files, so
      // the same flat listing feeds the key; a subfolder is no file.
      for (const fontFile of listFolderFiles(parsed.fontsDir, { recursive: false })) {
        register(fontFile);
      }
    }
    // Media objects the index names join the key file by file, so a
    // replaced clip under the same hash misses the cache exactly
    // like an edited block file (task P5.13, fix round finding 3).
    const mediaRoot = asString(record.mediaRoot);
    const mediaStore = record.mediaStore;
    if (
      mediaRoot !== undefined &&
      mediaStore !== undefined &&
      typeof mediaStore === 'object' &&
      mediaStore !== null &&
      !Array.isArray(mediaStore)
    ) {
      for (const object of Object.values(mediaStore as Record<string, unknown>)) {
        if (typeof object !== 'object' || object === null) {
          continue;
        }
        const objectPath = (object as Record<string, unknown>).path;
        if (typeof objectPath === 'string' && objectPath !== '') {
          register(join(mediaRoot, ...objectPath.split('/')));
        }
      }
    }
    register(runtimeBundlePath());
    return [...files].sort();
  } catch {
    return [];
  }
}

/**
 * Creates the `compose-layers` node kind: it reads cues, palette,
 * rate, and timeline from the input assets (params win), discovers
 * blocks under the wired folders, generates one layer page per
 * graphics layer under `tmpDir/stage/<layer>/`, bundles each page
 * into one publishable file, and stamps it as a `composition`
 * asset. Generator failures reach the context findings sink before
 * they throw, so the run reports the registered finding (unknown
 * block, missing composition) exactly as the generator raised it.
 *
 * @returns The `compose-layers` node kind.
 */
export function createComposeLayersNode(): NodeKind<
  ComposeLayersParams,
  Record<(typeof LAYERS)[number], 'composition'>
> {
  return {
    kind: 'compose-layers',
    version: COMPOSE_LAYERS_NODE_VERSION,
    params: ComposeLayersParamsSchema,
    inputs: { cues: 'cues', captions: 'captions' },
    outputs: {
      back: 'composition',
      front: 'composition',
      wall: 'composition',
      full: 'composition',
    },
    resources: {
      memoryMb: COMPOSE_LAYERS_MEMORY_MB,
    },
    deterministic: true,
    paramFilePaths: composeParamFilePaths,
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this
     * one `execute` method, which must wire inputs, resolve params
     * over assets, discover blocks, generate four layers, and stamp
     * assets in one dispatch (the same shape as the cues node);
     * splitting it would only move the wiring into helpers that
     * still need the whole context.
     */
    async execute(
      ctx: NodeContext<ComposeLayersParams>,
    ): Promise<Record<(typeof LAYERS)[number], Asset>> {
      const cuesAsset = ctx.inputs.cues;
      if (cuesAsset === undefined) {
        throw processFailure(
          'The compose-layers node has no cues input.',
          'Connect a cues asset to the cues input of the compose-layers node.',
          { reason: 'missing-input', input: 'cues' },
        );
      }
      const captionsAsset = ctx.inputs.captions;
      if (captionsAsset === undefined) {
        throw processFailure(
          'The compose-layers node has no captions input.',
          'Connect a captions asset to the captions input of the compose-layers node.',
          { reason: 'missing-input', input: 'captions' },
        );
      }
      const params = ctx.params;
      // Asset reads the params do not replace: cues asset for cues,
      // palette, and rate; captions asset for segments and words.
      // Params win per field, exactly as the cues node resolves its
      // timeline.
      const cuesDocument =
        params.cues === undefined || params.palette === undefined || params.rate === undefined
          ? await readJsonAsset(cuesAsset, 'cues', ComposeCuesAssetSchema, ctx.signal)
          : undefined;
      const captionsDocument =
        params.segments === undefined || params.words === undefined
          ? await readJsonAsset(captionsAsset, 'captions', ComposeCaptionsAssetSchema, ctx.signal)
          : undefined;
      const cues: LayerCueInput[] = (params.cues ?? cuesDocument?.cues ?? []).map((cue) => ({
        block: cue.block,
        layer: cue.layer,
        startFrame: toFrame(cue.startFrame),
        endFrame: toFrame(cue.endFrame),
        ...(cue.vars === undefined ? {} : { vars: cue.vars }),
        ...(cue.cueIndex === undefined ? {} : { cueIndex: cue.cueIndex }),
        ...(cue.effects === undefined ? {} : { effects: cue.effects }),
      }));
      const palette = params.palette ?? cuesDocument?.palette ?? {};
      const rate = params.rate ?? cuesDocument?.rate ?? ctx.rate;
      const segments = (params.segments ?? captionsDocument?.segments ?? []).map((segment) => ({
        id: segment.id,
        startFrame: toFrame(segment.startFrame),
        endFrame: toFrame(segment.endFrame),
      }));
      const words = (params.words ?? captionsDocument?.words ?? []).map((word) => ({
        segmentId: word.segmentId,
        text: word.text,
        startFrame: toFrame(word.startFrame),
        endFrame: toFrame(word.endFrame),
      }));
      const markers = (params.markers ?? []).map((marker) => ({
        name: marker.name,
        frame: toFrame(marker.frame),
      }));
      const totalFrames =
        params.totalFrames ??
        Math.max(
          0,
          ...segments.map((segment) => segment.endFrame),
          ...cues.map((cue) => cue.endFrame),
        );
      if (totalFrames <= 0) {
        throw processFailure(
          'The compose-layers node has no timeline frames to generate against.',
          'Supply segments or cues with frames in the captions or cues asset, or a totalFrames param.',
          { reason: 'missing-timeline', input: 'captions' },
        );
      }
      const blocks = discoverSources(params);
      const outputAssets = {} as Record<(typeof LAYERS)[number], Asset>;
      for (const layer of LAYERS) {
        let generatedPage: string;
        try {
          const generated = generateLayerPage({
            layer,
            width: params.width ?? 1080,
            height: params.height ?? 1920,
            rate: { num: rate.num, den: rate.den },
            totalFrames,
            cues,
            blocks,
            segments,
            words,
            markers,
            camera: (params.camera ?? []).map((cameraFrame) => ({
              scale: cameraFrame.scale,
              x0: cameraFrame.x0,
              y0: cameraFrame.y0,
              // exactOptionalPropertyTypes: an absent layout is left out,
              // never written as an explicit undefined.
              ...(cameraFrame.layout === undefined ? {} : { layout: cameraFrame.layout }),
            })),
            palette,
            captions: params.captions ?? captionsDocument?.captions ?? [],
            ...(params.fontsDir === undefined ? {} : { fontsDir: params.fontsDir }),
            // Media index and root ride through so a media-variable
            // cue stages its b-roll instead of failing CR-E8002
            // (task P5.13, fix round finding 3).
            ...(params.mediaStore === undefined ? {} : { mediaStore: params.mediaStore }),
            ...(params.mediaRoot === undefined ? {} : { mediaRoot: params.mediaRoot }),
            // The executor deletes tmpDir after publishing, so the
            // bundle must be the one file the executor carries.
            stageDir: join(ctx.tmpDir, 'stage', layer),
          });
          generatedPage = bundleLayerProject(generated);
        } catch (error) {
          if (error instanceof CutwrightError) {
            ctx.findings.add(error.finding);
          }
          throw error;
        }
        let hashed: { sha256: string; bytes: number };
        try {
          hashed = await hashFileSha256(generatedPage);
        } catch (error) {
          throw processFailure(
            `The ${layer} layer page of the compose-layers node could not be read back.`,
            'Check that the compose-layers node temporary folder exists and is writable.',
            { reason: 'unreadable-output', path: generatedPage, layer },
            error,
          );
        }
        outputAssets[layer] = {
          key: hashed.sha256,
          type: 'composition',
          path: generatedPage,
          sha256: hashed.sha256,
          bytes: hashed.bytes,
          producedBy: {
            node: 'compose-layers',
            kind: 'compose-layers',
            kindVersion: COMPOSE_LAYERS_NODE_VERSION,
            inputs: [cuesAsset.key, captionsAsset.key],
          },
        };
      }
      return outputAssets;
    },
  };
}

/**
 * The shared `compose-layers` node kind, ready to register.
 */
export const composeLayersNode: NodeKind<
  ComposeLayersParams,
  Record<(typeof LAYERS)[number], 'composition'>
> = createComposeLayersNode();
