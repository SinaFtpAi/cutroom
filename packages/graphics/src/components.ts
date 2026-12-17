import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import { compositionIdOf } from './generator.js';
import { parseBlockName } from './manifest.js';
import { canonicalPathOf, isPathInsideCanonicalRoot } from './registry.js';
import type { LoadedBlock } from './registry.js';

/**
 * Registry components as caption styles and cue effects (task
 * P5.13): a component installed by `cutwright blocks add` sits under
 * `compositions/components/<name>.html` inside its registry block
 * folder (task P5.14). This module finds such components among the
 * discovered blocks and resolves one as a caption style. Cue
 * effects mount as sub-compositions with a prefixed element id
 * (see `effects.ts`), so two uses of one component never collide
 * on the page; no scene markup is merged into a host composition.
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
 * @throws {CutwrightError} `CR-E8002` when the composition file is
 *   missing or escapes; `CR-E8004` when it cannot be read.
 */
export function componentCompositionText(block: LoadedBlock): string {
  const segments = compositionSegmentsOf(block);
  if (segments === undefined) {
    throw new CutwrightError(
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
  // Canonical containment (the registry helpers): a symlink inside
  // the block folder must resolve inside it too, or a component
  // could smuggle markup from outside its folder into a host scene.
  const canonicalBlockRoot = canonicalPathOf(block.directory);
  const canonicalComposition = canonicalPathOf(compositionFile);
  const escapesCanonically =
    canonicalComposition === canonicalBlockRoot ||
    !isPathInsideCanonicalRoot(canonicalBlockRoot, canonicalComposition);
  if (segments.includes('..') || !relativeToBlock.startsWith(sep) || escapesCanonically) {
    throw new CutwrightError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${block.manifest?.composition ?? ''}' for component '${block.name}' does not stay inside its block folder.`,
        hint: 'Name a composition file inside the block folder, without .. or an absolute path.',
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  if (!existsSync(compositionFile)) {
    throw new CutwrightError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${block.manifest?.composition ?? ''}' for component '${block.name}' was not found.`,
        hint: `Create ${compositionFile}, or reinstall the component with cutwright blocks add.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  try {
    return readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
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
