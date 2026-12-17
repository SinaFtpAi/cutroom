import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { lintManifestSemantics, loadBlockManifest } from './manifest.js';
import type {
  BlockDiscovery,
  BlockDiscoveryRoots,
  BlockSource,
  BlockSummary,
  LoadedBlock,
} from './registry-types.js';
import { INVALID_VALUE_CODE } from './registry-types.js';

/**
 * Canonicalises one path through the filesystem: the nearest
 * existing ancestor resolves with `realpathSync` (following every
 * symlink), and the not-yet-existing tail is appended lexically, so
 * a destination below a symlinked group folder canonicalises to its
 * real location even before anything is created there. Lexical
 * containment alone lets a symlink escape the block or group folder
 * (review finding 6); every read, lint invocation, and publish in
 * this module validates canonical paths instead.
 *
 * @param path - Path to canonicalise, absolute or relative.
 * @returns The canonical absolute path.
 */
export function canonicalPathOf(path: string): string {
  let currentPath = resolve(path);
  const missingTail: string[] = [];
  for (;;) {
    try {
      const realAncestor = realpathSync(currentPath);
      return missingTail.length === 0 ? realAncestor : join(realAncestor, ...missingTail.reverse());
    } catch {
      const parentPath = dirname(currentPath);
      if (parentPath === currentPath) {
        return resolve(path);
      }
      missingTail.push(basename(currentPath));
      currentPath = parentPath;
    }
  }
}

/**
 * Tells whether one canonical path lies inside (or at) one canonical
 * root, comparing whole path segments so a sibling sharing a name
 * prefix never counts as inside.
 *
 * @param canonicalRoot - Canonical root folder.
 * @param canonicalPath - Canonical candidate path.
 * @returns True when the candidate is the root or below it.
 */
export function isPathInsideCanonicalRoot(canonicalRoot: string, canonicalPath: string): boolean {
  const relativePath = relative(canonicalRoot, canonicalPath);
  return (
    relativePath === '' ||
    (!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !relativePath.startsWith(sep))
  );
}

/**
 * Tells whether a path exists lexically, including a dangling
 * symlink that `existsSync` (which follows links) would miss, so a
 * dangling link at a block destination still refuses to scaffold or
 * add over it.
 *
 * @param path - Absolute path to test.
 * @returns True when any directory entry sits at the path.
 */
export function pathExistsLexically(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists every `block.yaml` below a blocks root, sorted by path,
 * skipping hidden, dependency, and Cutwright state folders (a block
 * folder never legitimately lives inside those).
 *
 * @param blocksRoot - Folder to walk.
 * @returns Sorted absolute manifest paths.
 */
function findManifestFiles(blocksRoot: string): string[] {
  const found: string[] = [];
  /**
   * Walks one folder, collecting manifest files below it.
   *
   * @param currentDir - Folder being walked.
   */
  const walk = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.cutwright' ||
        entry.name === '.git' ||
        entry.name.startsWith('.')
      ) {
        continue;
      }
      const entryPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name === 'block.yaml') {
        found.push(entryPath);
      }
    }
  };
  walk(blocksRoot);
  return found.sort();
}

/**
 * Folder-derived block name for one manifest: its folder path relative
 * to the blocks root, joined with `/` (empty for a manifest sitting
 * directly in the root, which the semantic check then flags).
 *
 * @param blocksRoot - Folder the manifest was discovered under.
 * @param manifestFile - Absolute manifest path.
 * @returns The expected name.
 */
function expectedNameFor(blocksRoot: string, manifestFile: string): string {
  const relativeDir = relative(blocksRoot, dirname(manifestFile));
  if (relativeDir === '' || relativeDir === '.') {
    return '';
  }
  return relativeDir.split(sep).join('/');
}

/**
 * Loads one discovered manifest and its semantic findings into a
 * {@link LoadedBlock}.
 *
 * @param source - Root kind the block was found under.
 * @param blocksRoot - That root folder.
 * @param manifestFile - Absolute manifest path.
 * @param env - Environment for the YAML loader.
 * @returns The loaded block entry.
 */
function loadDiscoveredBlock(
  source: BlockSource,
  blocksRoot: string,
  manifestFile: string,
  env: Readonly<Record<string, string | undefined>>,
): LoadedBlock {
  const directory = dirname(manifestFile);
  const expectedName = expectedNameFor(blocksRoot, manifestFile);
  const loaded = loadBlockManifest(manifestFile, env);
  if (!loaded.ok) {
    return {
      name: expectedName === '' ? directory : expectedName,
      expectedName,
      source,
      directory,
      manifestFile,
      findings: loaded.findings,
    };
  }
  return {
    name: loaded.manifest.name,
    expectedName,
    source,
    directory,
    manifestFile,
    manifest: loaded.manifest,
    findings: lintManifestSemantics(loaded.manifest, manifestFile, expectedName),
  };
}

/**
 * Discovers every block under the built-in and workspace roots.
 * Workspace and registry blocks shadow built-in blocks of the same
 * effective name (a copied built-in is how a creator customises it),
 * while two blocks in the same source claiming one name keep the
 * first folder and report the rest as duplicates. Blocks with broken
 * manifests stay in the result carrying their findings, so `blocks
 * lint` can report them all at once.
 *
 * Size reason (quality section 1): this stays one function because
 * discovery and shadowing are one pass over the same claimed names: a
 * workspace claim must shadow a built-in claim from the same grouping,
 * so splitting loading from grouping would rebuild the name groups in
 * a second pass for no clearer reading.
 *
 * @param roots - Built-in and workspace blocks folders.
 * @param env - Environment for the YAML loader.
 * @returns The effective blocks and the duplicate findings.
 */
export function discoverBlocks(
  roots: BlockDiscoveryRoots,
  env: Readonly<Record<string, string | undefined>>,
): BlockDiscovery {
  const discovered: LoadedBlock[] = [];
  if (roots.builtinBlocksDir !== undefined && existsSync(roots.builtinBlocksDir)) {
    for (const manifestFile of findManifestFiles(roots.builtinBlocksDir)) {
      discovered.push(loadDiscoveredBlock('builtin', roots.builtinBlocksDir, manifestFile, env));
    }
  }
  if (roots.workspaceBlocksDir !== undefined && existsSync(roots.workspaceBlocksDir)) {
    for (const manifestFile of findManifestFiles(roots.workspaceBlocksDir)) {
      const expectedName = expectedNameFor(roots.workspaceBlocksDir, manifestFile);
      const firstSegment = expectedName.split('/')[0];
      const source: BlockSource = firstSegment === 'registry' ? 'registry' : 'workspace';
      discovered.push(loadDiscoveredBlock(source, roots.workspaceBlocksDir, manifestFile, env));
    }
  }

  // Group by effective name. A workspace claim shadows a built-in one
  // silently; a second claim from the same side is a duplicate: the
  // first folder (in path order per root) wins and the rest are
  // reported against their own manifest files.
  const blocksByName = new Map<string, LoadedBlock[]>();
  for (const block of discovered) {
    const group = blocksByName.get(block.name) ?? [];
    group.push(block);
    blocksByName.set(block.name, group);
  }
  const findings: Finding[] = [];
  const effective: LoadedBlock[] = [];
  for (const group of blocksByName.values()) {
    const workspaceClaims = group.filter((block) => block.source !== 'builtin');
    const candidates = workspaceClaims.length > 0 ? workspaceClaims : group;
    const [winner] = candidates;
    if (winner !== undefined) {
      effective.push(winner);
    }
    for (const loser of candidates.slice(1)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Duplicate block name '${loser.name}'.`,
          hint: `Rename the block in ${loser.manifestFile} or remove one of the folders claiming '${loser.name}'.`,
          location: { file: loser.manifestFile, keyPath: 'name' },
          data: { block: loser.name, directory: loser.directory },
        }),
      );
    }
  }
  effective.sort((left, right) => {
    if (left.name !== right.name) {
      return left.name < right.name ? -1 : 1;
    }
    return left.manifestFile < right.manifestFile
      ? -1
      : left.manifestFile > right.manifestFile
        ? 1
        : 0;
  });
  return { blocks: effective, findings };
}

/**
 * Summarises the valid discovered blocks for `blocks list`: broken
 * manifests are findings, not summaries, so they never appear here.
 *
 * @param blocks - Discovered blocks.
 * @returns Summaries sorted by name (discovery order is kept).
 */
export function summarizeBlocks(blocks: readonly LoadedBlock[]): BlockSummary[] {
  const summaries: BlockSummary[] = [];
  for (const block of blocks) {
    // Load failures carry no manifest, and semantic failures (a name
    // that mismatches its folder, an escaping composition) carry one
    // but are still broken: neither belongs in a list summary, because
    // `blocks list` shows findings for both instead.
    if (block.manifest === undefined || block.findings.length > 0) {
      continue;
    }
    summaries.push({
      name: block.manifest.name,
      description: block.manifest.description,
      layers: block.manifest.layer,
      variables: block.manifest.variables,
      source: block.source,
      directory: block.directory,
      manifestFile: block.manifestFile,
      composition: block.manifest.composition,
    });
  }
  return summaries;
}

/**
 * Resolves a manifest composition entry inside its block folder and
 * refuses any path that escapes it (the semantic check already flags
 * such a manifest; resolving defensively keeps lint from reading
 * outside the block tree).
 *
 * @param block - Block whose manifest names the composition.
 * @returns The absolute composition path, or undefined when it escapes.
 */
export function compositionPathInsideBlock(block: LoadedBlock): string | undefined {
  if (block.manifest === undefined) {
    return undefined;
  }
  const resolvedPath = resolve(block.directory, block.manifest.composition);
  const relativePath = relative(block.directory, resolvedPath);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    relativePath.startsWith(sep)
  ) {
    return undefined;
  }
  return resolvedPath;
}
