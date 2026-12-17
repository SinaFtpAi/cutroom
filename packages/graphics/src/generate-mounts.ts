import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

import { CutwrightError, frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import type { BlockManifest } from '@cutwright/schema';

import type { ResolvedCueEffect } from './effects.js';
import { generatorFinding, invalidValueError } from './generate-data.js';
import type {
  GeneratedLayerCue,
  GeneratedLayerEffect,
  LayerBlockSource,
  NormalizedCue,
} from './generate-types.js';
import { FILE_IO_CODE, INTERNAL_ERROR_CODE, PATH_NOT_FOUND_CODE } from './generate-types.js';
import { buildBlockMount, compositionIdOf } from './generator.js';
import { parseBlockName } from './manifest.js';
import { resolveMediaVariables } from './media.js';
import type { MediaStoreIndex, ResolvedMediaAsset } from './media.js';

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
 * @throws {CutwrightError} `CR-E1104` for an unusable block name or an escaping composition; `CR-E8002` when the composition file is missing.
 */
export function compositionOfCue(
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
    throw new CutwrightError(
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
    throw new CutwrightError(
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
 * @throws {CutwrightError} `CR-E0003` when the builder format changed.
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
    throw new CutwrightError(
      generatorFinding(
        INTERNAL_ERROR_CODE,
        `${subject} did not accept its layer element id.`,
        'This is an internal Cutwright error; rerun with --debug and report what you ran.',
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
 * @throws {CutwrightError} The first media resolution finding.
 */
export function mountForEffect(
  effect: ResolvedCueEffect,
  trackPosition: number,
  rate: Rate,
  manifest: BlockManifest,
  mediaStore: MediaStoreIndex | undefined,
): { markup: string; fact: GeneratedLayerEffect; mediaAssets: ResolvedMediaAsset[] } {
  const resolvedMedia = resolveMediaVariables(manifest, effect.vars, mediaStore, effect.cueIndex);
  const firstFinding = resolvedMedia.findings[0];
  if (firstFinding !== undefined) {
    throw new CutwrightError(firstFinding);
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
 * kind HyperFrames lint and editing expect. Media variables
 * resolve to staged asset paths here (task P5.13), so the mount
 * never carries a bare store hash a browser cannot open.
 *
 * @param cue - Normalized cue to mount.
 * @param source - Block source the cue resolves to.
 * @param trackPosition - Zero-based mount order on this page.
 * @param rate - Timeline rate the seconds convert at.
 * @param mediaStore - Store index for media variables, when wired.
 * @returns The mount markup, its fact record, composition text, and media assets.
 * @throws {CutwrightError} The first media resolution finding.
 */
export function mountForCue(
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
    throw new CutwrightError(firstFinding);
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
