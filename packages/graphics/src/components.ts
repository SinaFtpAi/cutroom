import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';

import { compositionIdOf } from './generator.js';
import { parseBlockName } from './manifest.js';
import type { LoadedBlock } from './registry.js';

/**
 * Registry components as caption styles and cue effects (task
 * P5.13): a component installed by `cutroom blocks add` sits under
 * `compositions/components/<name>.html` inside its registry block
 * folder (task P5.14). This module finds such components among the
 * discovered blocks, resolves one as a caption style, and merges a
 * component scene into a host scene with every id prefixed, so two
 * uses of one component in one scene never collide.
 *
 * Id prefixing covers the reference shapes a composition can use:
 * `id` attributes, `for`, fragment `href`s, ARIA label lists,
 * `url(#id)` paint references, `getElementById` and `#id` selector
 * lookups, and `#id` selectors inside the component's own `<style>`
 * blocks. Anything else (a script building an id by concatenation)
 * stays the component author's problem, exactly as it would be for
 * two mounts of one composition on one page.
 */

/** Finding code for a composition file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for a composition path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';

/**
 * Tells whether one discovered block is an installed registry
 * component: its manifest composition lives under a `components`
 * folder, the layout `blocks add` uses for components (task P5.14).
 * A plain registry block composition is a block, not a component,
 * and cannot be merged as a scene fragment.
 *
 * @param block - Discovered block to test.
 * @returns True when the block composition is a registry component.
 */
export function isRegistryComponentBlock(block: LoadedBlock): boolean {
  if (block.manifest === undefined) {
    return false;
  }
  return block.manifest.composition.split(/[\\/]/).includes('components');
}

/**
 * Finds one installed registry component among discovered blocks.
 * The name may be the component name as installed (`camera-shake`)
 * or the full block name (`registry/camera-shake`); both resolve to
 * the same component, because cue authors rarely remember which
 * prefix the registry used. Non-component blocks never match.
 *
 * @param blocks - Discovered blocks.
 * @param componentName - Component name as written in a cue or preset.
 * @returns The component block, or undefined when none matches.
 */
export function findRegistryComponent(
  blocks: readonly LoadedBlock[],
  componentName: string,
): LoadedBlock | undefined {
  const trimmedName = componentName.trim();
  const registryName = trimmedName.startsWith('registry/')
    ? trimmedName
    : `registry/${trimmedName}`;
  return blocks.find(
    (block) =>
      isRegistryComponentBlock(block) &&
      (block.name === trimmedName || block.name === registryName),
  );
}

/**
 * Returns the manifest composition path segments of one block: the
 * POSIX segments from its block folder to its composition file.
 *
 * @param block - Block whose composition path is read.
 * @returns The segments, or undefined for an invalid block name.
 */
function compositionSegmentsOf(block: LoadedBlock): string[] | undefined {
  if (block.manifest === undefined) {
    return undefined;
  }
  return block.manifest.composition
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
}

/**
 * Reads one component block's composition text, resolving its
 * manifest path inside the block folder and refusing escapes, so a
 * component can never smuggle markup from outside its own folder
 * into a host scene.
 *
 * @param block - Component block to read.
 * @returns The composition source text.
 * @throws {CutroomError} `CR-E8002` when the composition file is
 *   missing or escapes; `CR-E8004` when it cannot be read.
 */
export function componentCompositionText(block: LoadedBlock): string {
  const segments = compositionSegmentsOf(block);
  if (segments === undefined) {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Block '${block.name}' has no manifest, so its component composition cannot be read.`,
        hint: `Fix the manifest of '${block.name}' in ${block.manifestFile}, then run the command again.`,
        location: { file: block.manifestFile },
        data: { block: block.name },
      }),
    );
  }
  const compositionFile = resolve(block.directory, ...segments);
  const relativeToBlock = compositionFile.slice(resolve(block.directory).length);
  if (segments.includes('..') || !relativeToBlock.startsWith(sep)) {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${block.manifest?.composition ?? ''}' for component '${block.name}' does not stay inside its block folder.`,
        hint: 'Name a composition file inside the block folder, without .. or an absolute path.',
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  if (!existsSync(compositionFile)) {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${block.manifest?.composition ?? ''}' for component '${block.name}' was not found.`,
        hint: `Create ${compositionFile}, or reinstall the component with cutroom blocks add.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  try {
    return readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      finding(FILE_IO_CODE, {
        message: `Composition ${compositionFile} for component '${block.name}' could not be read: ${detail}`,
        hint: 'Check that the composition file exists and is readable, then run the command again.',
        location: { file: compositionFile },
        data: { block: block.name, path: compositionFile },
      }),
      { cause: error },
    );
  }
}

/**
 * One registry component resolved as a caption style: everything a
 * caption mount needs (block name, staged composition source, and
 * the composition id HyperFrames mounts by).
 */
export interface CaptionComponentStyle {
  /** Component block manifest name, such as `registry/camera-shake`. */
  blockName: string;
  /** Composition source path from the page root, in staged form. */
  compositionSrc: string;
  /** The composition's own `data-composition-id`. */
  compositionId: string;
  /** Absolute component block folder. */
  directory: string;
}

/**
 * Resolves one registry component as a caption style (task P5.13):
 * a caption style may wrap a registry caption component, so the
 * component block mounts exactly like a caption block, with its
 * variables carried natively on the mount. Returns undefined when
 * no installed component matches the name.
 *
 * @param blocks - Discovered blocks.
 * @param componentName - Component name as written in a preset.
 * @returns The caption style facts, or undefined when unmatched.
 */
export function resolveCaptionStyleComponent(
  blocks: readonly LoadedBlock[],
  componentName: string,
): CaptionComponentStyle | undefined {
  const block = findRegistryComponent(blocks, componentName);
  if (block?.manifest === undefined) {
    return undefined;
  }
  const parsed = parseBlockName(block.name);
  const segments = compositionSegmentsOf(block);
  if (parsed === undefined || segments === undefined) {
    return undefined;
  }
  let compositionText: string;
  try {
    compositionText = componentCompositionText(block);
  } catch {
    // An unreadable component is a lint finding elsewhere; style
    // resolution reports "no such style" instead of throwing.
    return undefined;
  }
  const fileStem = (segments.at(-1) ?? 'component').replace(/\.html$/i, '');
  const compositionId =
    compositionIdOf(compositionText) ?? fileStem.replace(/[^A-Za-z0-9_-]+/g, '');
  return {
    blockName: block.name,
    compositionSrc: ['blocks', ...parsed.segments, ...segments].join('/'),
    compositionId: compositionId === '' ? 'component' : compositionId,
    directory: block.directory,
  };
}

/**
 * Escapes one literal id for embedding in a RegExp.
 *
 * @param value - Id as written.
 * @returns The id safe to place inside a pattern.
 */
function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Sanitises an id prefix: characters outside `[A-Za-z0-9_-]` become
 * dashes, and a trailing dash is added when the prefix does not
 * already end with one, so `fx` and `fx-` both prefix `layer` as
 * `fx-layer`.
 *
 * @param prefix - Prefix as given by the caller.
 * @returns The sanitised prefix ending with a dash.
 */
function sanitizedIdPrefix(prefix: string): string {
  const cleaned = prefix.replace(/[^A-Za-z0-9_-]+/g, '-');
  return cleaned.endsWith('-') || cleaned.endsWith('_') ? cleaned : `${cleaned}-`;
}

/** One `id="..."` or `id='...'` attribute value. */
const ID_ATTRIBUTE_PATTERN = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/g;

/** What {@link prefixComponentIds} returns for one fragment. */
export interface PrefixedComponentMarkup {
  /** Fragment markup with every collected id prefixed. */
  markup: string;
  /** Collected ids in document order, without the prefix. */
  ids: string[];
}

/**
 * Prefixes every id of one markup fragment and every reference to
 * those ids: `id`, `for`, fragment `href`, ARIA label lists,
 * `url(#id)`, `getElementById('id')`, `#id` selectors, and `#id`
 * rules inside `<style>` blocks. Two copies of one fragment
 * prefixed differently then coexist in one scene without sharing an
 * id, which is the collision the generator must never create.
 *
 * @param fragment - Markup fragment (a component scene).
 * @param prefix - Id prefix, applied once to every collected id.
 * @returns The rewritten markup and the collected ids.
 */
export function prefixComponentIds(fragment: string, prefix: string): PrefixedComponentMarkup {
  const idPrefix = sanitizedIdPrefix(prefix);
  const ids: string[] = [];
  const seenIds = new Set<string>();
  for (const match of fragment.matchAll(ID_ATTRIBUTE_PATTERN)) {
    const id = match[1] ?? match[2] ?? '';
    if (id !== '' && !seenIds.has(id)) {
      seenIds.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    return { markup: fragment, ids };
  }
  // Longest ids first, so `#shake` never rewrites inside `#shake-layer`
  // before the longer id had its chance.
  const longestFirst = [...ids].sort((left, right) => right.length - left.length);
  let markup = fragment;
  for (const id of longestFirst) {
    const prefixedId = `${idPrefix}${id}`;
    const escapedId = escapeRegExpLiteral(id);
    markup = markup
      .replaceAll(new RegExp(`(\\bid\\s*=\\s*["'])(${escapedId})(["'])`, 'g'), `$1${prefixedId}$3`)
      .replaceAll(new RegExp(`(\\bfor\\s*=\\s*["'])(${escapedId})(["'])`, 'g'), `$1${prefixedId}$3`)
      .replaceAll(
        new RegExp(`(\\bhref\\s*=\\s*["'])#(${escapedId})(["'])`, 'g'),
        `$1#${prefixedId}$3`,
      )
      .replaceAll(
        new RegExp(`(\\burl\\(\\s*["']?)#(${escapedId})(["']?\\s*\\))`, 'g'),
        `$1#${prefixedId}$3`,
      )
      .replaceAll(
        new RegExp(`(getElementById\\(\\s*["'])(${escapedId})(["']\\s*\\))`, 'g'),
        `$1${prefixedId}$3`,
      )
      .replaceAll(new RegExp(`(['"])#(${escapedId})(?=[^A-Za-z0-9_-]|$)`, 'g'), `$1#${prefixedId}`)
      .replaceAll(new RegExp(`#(${escapedId})(?=[^A-Za-z0-9_-]|$)`, 'g'), `#${prefixedId}`);
  }
  // ARIA label lists name several ids in one attribute; rewrite each
  // collected token, longest first, inside those two attributes only.
  for (const id of longestFirst) {
    const tokenPattern = new RegExp(`\\b${escapeRegExpLiteral(id)}\\b`, 'g');
    markup = markup.replace(
      /\b(aria-(?:labelledby|describedby)\s*=\s*")([^"]*)(")/g,
      (_whole, opening: string, list: string, closing: string) =>
        `${opening}${list.replace(tokenPattern, `${idPrefix}${id}`)}${closing}`,
    );
  }
  return { markup, ids };
}

/**
 * Extracts the scene markup of one component composition: the inner
 * content of its `<body>` when it has one, else the text with the
 * doctype, `<html>`, and `<head>` wrappers removed. Scripts stay
 * with the fragment, so a merged effect still runs its timeline.
 *
 * @param compositionText - Component composition source text.
 * @returns The scene fragment to merge.
 */
export function componentSceneFragment(compositionText: string): string {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(compositionText);
  if (bodyMatch?.[1] !== undefined) {
    return bodyMatch[1].trim();
  }
  return compositionText
    .replace(/<!doctype[^>]*>/i, '')
    .replace(/<html\b[^>]*>/i, '')
    .replace(/<\/html\s*>/i, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i, '')
    .trim();
}

/**
 * Merges one registry component scene into a host composition with
 * its ids prefixed: the component fragment lands inside the host
 * root element (the element carrying `data-composition-id`), or
 * before `</body>` when the host declares no root, so the effect
 * plays inside the block scene it decorates. Host markup is never
 * rewritten; only the inserted fragment carries prefixed ids.
 *
 * @param hostText - Host composition source text.
 * @param componentText - Component composition source text.
 * @param prefix - Id prefix for the inserted fragment.
 * @returns The host text with the component scene merged in.
 */
export function mergeComponentIntoScene(
  hostText: string,
  componentText: string,
  prefix: string,
): string {
  const fragment = prefixComponentIds(componentSceneFragment(componentText), prefix).markup;
  const rootTag = /<[^>]*\bdata-composition-id\s*=[^>]*>/i.exec(hostText);
  if (rootTag !== null) {
    const insertAt = rootTag.index + rootTag[0].length;
    return `${hostText.slice(0, insertAt)}\n${fragment}\n${hostText.slice(insertAt)}`;
  }
  const bodyClose = /<\/body\s*>/i.exec(hostText);
  if (bodyClose !== null) {
    return `${hostText.slice(0, bodyClose.index)}${fragment}\n${hostText.slice(bodyClose.index)}`;
  }
  return `${hostText}\n${fragment}\n`;
}
