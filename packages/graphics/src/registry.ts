import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';
import type { BlockManifest, BlockVariable } from '@cutroom/schema';

import {
  buildBlockMount,
  compositionIdOf,
  manifestDurationSeconds,
  sampleVariableValues,
} from './generator.js';
import {
  compositionDeclaredVariables,
  compositionExternalScripts,
  extractCompositionVariables,
  findCutroomVarsUses,
  findNondeterministicCompositionUses,
  invalidBlockNameFinding,
  lintManifestSemantics,
  loadBlockManifest,
  parseBlockName,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from './manifest.js';
import { validateBlockSounds } from './media.js';

/**
 * Block discovery, lint, scaffold, registry-add, check, catalog
 * search, and dev-preview flows (tasks P5.01 and P5.14): built-in
 * blocks ship in the checkout `blocks/` folder, workspace blocks live
 * in the folder the workspace file names, and registry blocks added
 * with `cutroom blocks add` sit under `blocks/registry/<name>/` with a
 * generated manifest the agent completes. HyperFrames itself is never
 * spawned here; lint, add, check, catalog, and dev take injected
 * runners so the CLI owns processes (and tests stay offline) while
 * this package owns block semantics. Since task P5.14, cue variables
 * reach blocks only through HyperFrames native bindings, so lint
 * refuses the removed `window.__CUTROOM__.vars` path and add accepts
 * registry components (`compositions/components/<name>.html`) as well
 * as blocks.
 *
 * This file stays together because every flow shares the
 * `LoadedBlock` shape and the finding codes below; splitting discovery,
 * lint, scaffold, and add into separate modules would thread the same
 * types and constants through four files for one cohesive block
 * lifecycle. The two long flows (`lintBlock`, `addRegistryBlock`)
 * carry their size reasons in their own docstrings (quality section 1).
 */

/** Finding codes reused from the registry ranges (see manifest.ts). */
const INVALID_BLOCK_NAME_CODE = 'CR-E8001';
const INVALID_VALUE_CODE = 'CR-E1104';
/**
 * Finding code for a nondeterministic API in a composition
 * (`CR-E6102`, registered by P5.02; cue codes CR-E6101 and
 * CR-E6105 onward are registered by P5.03).
 */
const NONDETERMINISTIC_API_CODE = 'CR-E6102';
const PATH_NOT_FOUND_CODE = 'CR-E8002';
const FILE_IO_CODE = 'CR-E8004';
const PROCESS_FAILED_CODE = 'CR-E2001';
/** Finding code for a HyperFrames process that timed out. */
const PROCESS_TIMED_OUT_CODE = 'CR-E2002';
/** Finding code for a HyperFrames process killed by its memory cap. */
const PROCESS_MEMORY_LIMIT_CODE = 'CR-E9101';

/** Where a discovered block came from. */
export type BlockSource = 'builtin' | 'workspace' | 'registry';

/**
 * One discovered block folder: its manifest when it loaded, the folder
 * it lives in, and every finding its manifest already raised. A block
 * whose manifest is broken stays listed here (with `manifest` absent)
 * so lint reports it instead of silently skipping it.
 */
export interface LoadedBlock {
  /** Effective block name: the manifest name, or the folder-derived name. */
  name: string;
  /** Folder-derived name from the path below its blocks root. */
  expectedName: string;
  /** Which root the block was discovered under. */
  source: BlockSource;
  /** Absolute block folder. */
  directory: string;
  /** Absolute `block.yaml` path. */
  manifestFile: string;
  /** Validated manifest, absent when loading failed. */
  manifest?: BlockManifest;
  /** Load and semantic findings for this block. */
  findings: Finding[];
}

/**
 * Folders to discover blocks under. The built-in root is the checkout
 * `blocks/` folder; the workspace root comes from the workspace file.
 */
export interface BlockDiscoveryRoots {
  /** Built-in blocks folder, when the caller wants it scanned. */
  builtinBlocksDir?: string;
  /** Workspace blocks folder, when a workspace was found. */
  workspaceBlocksDir?: string;
}

/**
 * Result of {@link discoverBlocks}: the effective blocks (workspace
 * blocks shadow built-in blocks of the same name) plus the duplicate
 * findings that belong to no single kept block.
 */
export interface BlockDiscovery {
  /** Effective blocks, sorted by name then manifest path. */
  blocks: LoadedBlock[];
  /** Duplicate-name findings for blocks dropped as later claims. */
  findings: Finding[];
}

/**
 * The `blocks list` view of one block: exactly what a cue writer needs
 * to pick a block, mirrored from its manifest.
 */
export interface BlockSummary {
  /** Block name. */
  name: string;
  /** Manifest description. */
  description: string;
  /** Layers the block may render on. */
  layers: BlockManifest['layer'];
  /** Typed variables a cue may set. */
  variables: BlockVariable[];
  /** Which root the block came from. */
  source: BlockSource;
  /** Absolute block folder. */
  directory: string;
  /** Absolute manifest path. */
  manifestFile: string;
  /** Composition entry as written in the manifest. */
  composition: string;
}

/**
 * One finding from a `hyperframes lint --json` run, narrowed to the
 * fields the block lint converts into Cutroom findings.
 */
export interface HyperframesLintFinding {
  /** HyperFrames severity word, such as `error` or `warning`. */
  severity: string;
  /** HyperFrames rule code, such as `video_missing_muted`. */
  code?: string;
  /** Human-readable problem statement. */
  message: string;
  /** HyperFrames fix hint, when it gave one. */
  fixHint?: string;
  /** File the finding points at, when known. */
  file?: string;
  /** 1-based line, when known. */
  line?: number;
  /** 1-based column, when known. */
  column?: number;
}

/**
 * Outcome of one `hyperframes lint` run: either it ran (and reported
 * findings, possibly none) or it could not run at all, which the block
 * lint reports as a process finding instead of a block problem. A
 * timeout failure carries `timedOut` so it maps to the registered
 * timeout code (CR-E2002) rather than the generic process code.
 */
export type HyperframesLintOutcome =
  | { status: 'ran'; ok: boolean; findings: readonly HyperframesLintFinding[] }
  | { status: 'failed'; detail: string; timedOut?: boolean; memoryExceeded?: boolean };

/**
 * Runs `hyperframes lint` for one composition file. The CLI supplies
 * the real implementation; tests inject a canned one.
 */
export type HyperframesLintRunner = (compositionFile: string) => Promise<HyperframesLintOutcome>;

/**
 * Outcome of one registry install attempt by an injected adder. A
 * successful outcome may carry the installed item names parsed from
 * `hyperframes add --json` (a tag install reports several); `timedOut`
 * on a failure maps to the timeout finding code instead of the generic
 * process code.
 */
export type RegistryAddOutcome =
  | { status: 'added'; installedNames?: readonly string[] }
  | { status: 'failed'; detail: string; timedOut?: boolean; memoryExceeded?: boolean };

/**
 * Installs one registry block into a target folder with the
 * `hyperframes add` CLI. The CLI supplies the real implementation.
 */
export type RegistryAdder = (
  registryName: string,
  targetDir: string,
) => Promise<RegistryAddOutcome>;

/**
 * One finding from a `hyperframes check --json` run, narrowed to the
 * fields the block check maps into Cutroom findings. Real check
 * reports group findings by pass (`lint`, `runtime`, `layout`,
 * `motion`, `contrast`, `craft`); the CLI runner flattens them and
 * records the pass name in `section`.
 */
export interface HyperframesCheckFinding {
  /** HyperFrames severity word, such as `error` or `warning`. */
  severity: string;
  /** HyperFrames rule code, such as `layout_overflow`. */
  code?: string;
  /** Human-readable problem statement. */
  message: string;
  /** HyperFrames fix hint (its `Fix:` line), when it gave one. */
  fixHint?: string;
  /** Check pass that reported the finding, such as `layout`. */
  section?: string;
  /** File the finding points at, when known. */
  file?: string;
  /** 1-based line, when known. */
  line?: number;
  /** 1-based column, when known. */
  column?: number;
}

/**
 * Outcome of one `hyperframes check` run on a staged dev-preview
 * project: either it ran (and reported findings, possibly none) or it
 * could not run at all. Failure flags mirror the lint outcome so one
 * mapping serves every HyperFrames process.
 */
export type HyperframesCheckOutcome =
  | { status: 'ran'; ok: boolean; findings: readonly HyperframesCheckFinding[] }
  | { status: 'failed'; detail: string; timedOut?: boolean; memoryExceeded?: boolean };

/**
 * Runs `hyperframes check` for one staged block project. The CLI
 * supplies the real implementation; tests inject a canned one.
 */
export type HyperframesCheckRunner = (
  stagedDir: string,
  block: LoadedBlock,
) => Promise<HyperframesCheckOutcome>;

/**
 * One item the HyperFrames catalog search returned, narrowed to what
 * `cutroom blocks search` prints and an agent needs to pick an item
 * for `blocks add`.
 */
export interface CatalogItem {
  /** Registry item name, such as `lt-clean-bar`. */
  name: string;
  /** Item kind as reported, `block` or `component`. */
  type?: string;
  /** Display title, when the catalog carries one. */
  title?: string;
  /** One-line description of what the item does. */
  description?: string;
  /** Catalog tags, when carried. */
  tags?: readonly string[];
}

/**
 * Options for one catalog search: which search tier answers. The
 * default `words` tier matches query words against the cached local
 * manifest offline; the on-device tier ranks by meaning after a
 * one-time model download, so it runs only when the user opts in.
 */
export interface CatalogSearchOptions {
  /** True to use the on-device meaning search; false (default) for the offline words tier. */
  onDevice?: boolean;
}

/**
 * Outcome of one `hyperframes catalog` search by an injected runner:
 * either it ran (with the tier that answered and the matching items)
 * or it could not run at all.
 */
export type CatalogOutcome =
  | {
      status: 'ran';
      tier: string;
      total?: number;
      items: readonly CatalogItem[];
    }
  | { status: 'failed'; detail: string; timedOut?: boolean; memoryExceeded?: boolean };

/**
 * Searches the HyperFrames catalog (`hyperframes catalog`). The CLI
 * supplies the real implementation; tests inject a canned one.
 */
export type CatalogRunner = (
  query: string,
  options: { onDevice: boolean },
) => Promise<CatalogOutcome>;

/**
 * Result of {@link searchCatalog}: the answered tier with its items,
 * or the findings that stopped the search.
 */
export type SearchCatalogResult =
  | { ok: true; query: string; tier: string; total: number; items: readonly CatalogItem[] }
  | { ok: false; findings: Finding[] };

/** How `blocks dev` shows one block: the live preview, stills, or its keyframes. */
export type BlockDevMode = 'preview' | 'snapshot' | 'keyframes';

/**
 * Outcome of one dev run by an injected runner: it ran (with a detail
 * line for the user) or it could not run at all. A preview run may
 * carry the printed Studio `previewUrl` the user opens, and a
 * keyframes run carries the parsed keyframes payload HyperFrames
 * reported, so `blocks dev` surfaces the data it asked for instead
 * of a bare confirmation line.
 */
export type BlockDevOutcome =
  | { status: 'ran'; detail: string; previewUrl?: string; keyframes?: unknown }
  | { status: 'failed'; detail: string; timedOut?: boolean; memoryExceeded?: boolean };

/**
 * Shows one staged block with HyperFrames (preview server, snapshot
 * stills, or keyframes). The CLI supplies the real implementation;
 * tests inject a canned one.
 */
export type BlockDevRunner = (
  mode: BlockDevMode,
  stagedDir: string,
  block: LoadedBlock,
) => Promise<BlockDevOutcome>;

/**
 * Result of {@link runBlockDev}. A preview keeps its staging folder
 * (the server serves from it) and a snapshot keeps its own (the
 * stills live under it), so the folder and host file ride along; a
 * keyframes run answers with text only and cleans its folder up.
 */
export type RunBlockDevResult =
  | {
      ok: true;
      mode: BlockDevMode;
      detail: string;
      stagingDir: string;
      hostFile: string;
      /** Printed Studio URL for a preview run, when the runner reported one. */
      previewUrl?: string;
      /** Parsed keyframes payload for a keyframes run, when reported. */
      keyframes?: unknown;
    }
  | { ok: false; findings: Finding[] };

/**
 * What {@link prepareDevPreviewStaging} staged for one block: a
 * previewable project folder whose host mounts the block composition
 * with the manifest's sample (default) variable values carried
 * natively, exactly the way a render mount carries cue values.
 */
export interface DevPreviewStaging {
  /** Staging folder holding the previewable project. */
  stagingDir: string;
  /** Host page HyperFrames previews (the project `index.html`). */
  hostFile: string;
  /** Copied composition file inside the staging folder. */
  compositionFile: string;
  /** Sample variable values the host mount carries. */
  sampleVariables: Record<string, unknown>;
  /** Mount duration in seconds used by the preview host. */
  durationSeconds: number;
  /** Composition id the host mount carries. */
  compositionId: string;
}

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
function pathExistsLexically(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists every `block.yaml` below a blocks root, sorted by path,
 * skipping hidden, dependency, and Cutroom state folders (a block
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
        entry.name === '.cutroom' ||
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
function compositionPathInsideBlock(block: LoadedBlock): string | undefined {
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

/**
 * Builds the finding that refuses one read of the removed Cutroom
 * vars path (task P5.14), naming the HyperFrames-native fix: cue
 * values arrive on the host mount (`data-variable-values`) and the
 * block reads them with `getVariables()`, `data-var-*` bindings, or
 * `var(--id)`, while `window.__CUTROOM__` keeps timing data only.
 *
 * @param block - Block being linted.
 * @param file - File holding the read (composition or referenced script).
 * @param line - 1-based line of the read.
 * @returns The refusal finding for that read.
 */
function removedVarsFinding(block: LoadedBlock, file: string, line: number): Finding {
  return finding(INVALID_VALUE_CODE, {
    message: `Composition for block '${block.name}' reads window.__CUTROOM__.vars, which was removed in task P5.14 (one way only).`,
    hint: 'Set the variable on the host mount with data-variable-values and read it natively with window.__hyperframes.getVariables() (or a data-var-* binding or var(--id)); window.__CUTROOM__ carries timing data only (frame, fps, size, words, segments, camera, palette, markers).',
    location: { file, line },
    data: { block: block.name },
  });
}

/**
 * Maps one failed HyperFrames process outcome onto its registered
 * process finding: memory-cap kills, timeouts, and plain failures
 * each keep their own code so `doctor` and hints stay actionable.
 *
 * @param action - Process label for messages, such as `hyperframes check`.
 * @param subject - What ran, such as `for block 'series/counter'` or `searching the catalog`.
 * @param outcome - Failed outcome carrying the detail and failure flags.
 * @param retryHint - Hint for the plain-failure case.
 * @param location - Finding location, when one file owns the run.
 * @returns The process finding.
 */
function hyperframesProcessFinding(
  action: string,
  subject: string,
  outcome: { detail: string; timedOut?: boolean; memoryExceeded?: boolean },
  retryHint: string,
  location?: { file: string },
): Finding {
  const timedOut = outcome.timedOut === true;
  const memoryExceeded = outcome.memoryExceeded === true;
  return finding(
    memoryExceeded
      ? PROCESS_MEMORY_LIMIT_CODE
      : timedOut
        ? PROCESS_TIMED_OUT_CODE
        : PROCESS_FAILED_CODE,
    {
      message: memoryExceeded
        ? `${action} exceeded its memory cap ${subject}: ${outcome.detail}`
        : timedOut
          ? `${action} timed out ${subject}: ${outcome.detail}`
          : `${action} could not run ${subject}: ${outcome.detail}`,
      hint: memoryExceeded
        ? 'Split the step into smaller parts or raise the HyperFrames memory cap, then run the command again.'
        : timedOut
          ? 'Fix the slow composition or tool, then run the command again.'
          : retryHint,
      ...(location !== undefined ? { location } : {}),
    },
  );
}

/**
 * Lints one block end to end: its manifest findings, the composition
 * file's existence, the variables the composition uses against the
 * variables the manifest declares (both directions, unless the
 * composition reads variables dynamically), the composition's own
 * `data-composition-variables` declarations against the manifest ids
 * when it carries declarations, any read of the removed Cutroom vars
 * path (task P5.14: variables reach a block only through HyperFrames
 * native bindings), any nondeterministic API use (task P5.02: no
 * unseeded randomness, no wall clock), and `hyperframes lint` when a
 * runner is supplied. HyperFrames findings of any severity fail the
 * block, because the task gate is a clean lint.
 *
 * Size reason (quality section 1): this stays one function because its
 * steps are one ordered short-circuit flow over a single block: each
 * early return is a stage the later stages cannot run without (no
 * manifest, no composition path, no file to read); extracting the
 * variable and runner checks would pass the same block, manifest, and
 * findings list through several helpers for no clearer reading.
 *
 * @param block - Discovered block to lint.
 * @param runner - Optional `hyperframes lint` runner for its composition.
 * @returns Every finding for the block, manifest findings first.
 */
export async function lintBlock(
  block: LoadedBlock,
  runner?: HyperframesLintRunner,
): Promise<Finding[]> {
  const findings: Finding[] = [...block.findings];
  if (block.manifest === undefined) {
    // Without a valid manifest there is no composition entry to check;
    // the load findings above are the whole precise report.
    return findings;
  }
  const manifest = block.manifest;
  const compositionFile = compositionPathInsideBlock(block);
  if (compositionFile === undefined) {
    // The semantic check already reported the escaping path.
    return findings;
  }
  if (!existsSync(compositionFile)) {
    findings.push(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' was not found.`,
        hint: `Create ${compositionFile}, or fix the composition key in ${block.manifestFile}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }
  // Canonical containment (finding 6): a composition symlink must
  // resolve inside its own block folder, or lint would read (and run
  // HyperFrames lint against) a file outside the block tree.
  const canonicalComposition = canonicalPathOf(compositionFile);
  if (
    canonicalComposition === canonicalPathOf(block.directory) ||
    !isPathInsideCanonicalRoot(canonicalPathOf(block.directory), canonicalComposition)
  ) {
    findings.push(
      finding(INVALID_VALUE_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' resolves outside its block folder.`,
        hint: `Point composition at a file inside ${block.directory}, without a symlink escape or .. path.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }

  let compositionText: string;
  try {
    compositionText = readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    findings.push(
      finding(FILE_IO_CODE, {
        message: `Cannot read composition ${compositionFile}: ${detail}`,
        hint: `Check that ${compositionFile} exists and is readable, then run the command again.`,
        location: { file: compositionFile },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }

  // Block sounds (task P5.13): every <audio> element must be listed
  // in the manifest sounds so the mix places it and never drops it;
  // duplicate manifest ids already reported by manifest semantics,
  // so this pass skips them instead of reporting one id twice.
  findings.push(
    ...validateBlockSounds(
      manifest,
      compositionText,
      {
        manifestFile: block.manifestFile,
        compositionFile,
      },
      { includeManifestDuplicates: false },
    ),
  );

  const extraction = extractCompositionVariables(compositionText);
  const declaredIds = new Set(manifest.variables.map((variable) => variable.id));
  for (const use of extraction.uses) {
    if (!declaredIds.has(use.id)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Composition for block '${block.name}' uses variable '${use.id}', which ${block.manifestFile} does not declare.`,
          hint: `Add a '${use.id}' variable under variables in ${block.manifestFile}, or remove its use in ${compositionFile}.`,
          location: { file: compositionFile, line: use.line },
          data: { block: block.name, variable: use.id },
        }),
      );
    }
  }
  // Task P5.14 removed the Cutroom vars path one way only: every
  // executable read of it is refused here, one finding per read, with
  // the native fix named. The extractor above still recognises these
  // reads as variable uses, so an undeclared id or a dynamic read is
  // reported by the checks around this one exactly as before; this
  // refusal is added on top, never instead of them.
  for (const varsUse of findCutroomVarsUses(compositionText)) {
    findings.push(removedVarsFinding(block, compositionFile, varsUse.line));
  }
  // Composition declarations are the HyperFrames interface of the
  // block: when the composition carries any, every id it declares must
  // be one the manifest declares, and a manifest variable the
  // composition reads (or may read, when access is dynamic and the
  // unused check below stays silent) must be declared there too. A
  // manifest variable that is provably never used is reported by the
  // unused check instead, so one id never draws both findings.
  const declaredInComposition = compositionDeclaredVariables(compositionText);
  const declaredInCompositionIds = new Set(declaredInComposition.map((variable) => variable.id));
  if (declaredInCompositionIds.size > 0) {
    const declarationsIndex = compositionText.indexOf('data-composition-variables');
    const declarationsLine =
      declarationsIndex === -1 ? 1 : compositionText.slice(0, declarationsIndex).split('\n').length;
    for (const declaredId of declaredInCompositionIds) {
      if (!declaredIds.has(declaredId)) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Composition for block '${block.name}' declares variable '${declaredId}' in data-composition-variables, which ${block.manifestFile} does not declare.`,
            hint: `Add a '${declaredId}' variable under variables in ${block.manifestFile}, or remove its declaration from ${compositionFile}.`,
            location: { file: compositionFile, line: declarationsLine },
            data: { block: block.name, variable: declaredId },
          }),
        );
      }
    }
    // Ids alone are not agreement (finding 7): a manifest `number`
    // and a composition `string` declaration with the same id pass an
    // id-only check while disagreeing about the value a cue sets.
    // Compare each declared variable's type and default against its
    // manifest counterpart at the corresponding manifest key.
    const declaredById = new Map(declaredInComposition.map((variable) => [variable.id, variable]));
    manifest.variables.forEach((variable, index) => {
      const declaredVariable = declaredById.get(variable.id);
      if (declaredVariable === undefined) {
        return;
      }
      if (declaredVariable.type !== variable.type) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared as ${variable.type} in ${block.manifestFile} but the composition declares it as ${declaredVariable.type} in data-composition-variables.`,
            hint: `Set the type of '${variable.id}' in ${block.manifestFile} to ${declaredVariable.type}, or fix its declaration in ${compositionFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].type` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
      const manifestDefault = Object.hasOwn(variable, 'default') ? variable.default : undefined;
      const declaredDefault = Object.hasOwn(declaredVariable, 'default')
        ? declaredVariable.default
        : undefined;
      if (JSON.stringify(manifestDefault) !== JSON.stringify(declaredDefault)) {
        const describeDefault = (value: unknown): string =>
          value === undefined ? 'unset' : JSON.stringify(value);
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' default is ${describeDefault(manifestDefault)} in ${block.manifestFile} but the composition declares ${describeDefault(declaredDefault)} in data-composition-variables.`,
            hint: `Set the default of '${variable.id}' in ${block.manifestFile} and ${compositionFile} to the same value.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].default` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
    const staticallyUsedIds = new Set(extraction.uses.map((use) => use.id));
    manifest.variables.forEach((variable, index) => {
      if (
        !declaredInCompositionIds.has(variable.id) &&
        (extraction.usesDynamicVariables || staticallyUsedIds.has(variable.id))
      ) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared for block '${block.name}' in ${block.manifestFile} but the composition does not declare it in data-composition-variables.`,
            hint: `Add '${variable.id}' to data-composition-variables in ${compositionFile}, or remove it from variables in ${block.manifestFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].id` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
  }

  if (!extraction.usesDynamicVariables) {
    const usedIds = new Set(extraction.uses.map((use) => use.id));
    manifest.variables.forEach((variable, index) => {
      if (!usedIds.has(variable.id)) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared for block '${block.name}' but the composition never uses it.`,
            hint: `Use '${variable.id}' in ${compositionFile}, or remove it from variables in ${block.manifestFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].id` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
  }

  // Render-dependent APIs (Math.random, Date.now, fetch, timers,
  // and friends) make seeded, frame-exact, offline rendering
  // impossible, so each use in executable code (inline or referenced
  // scripts) is its own finding at its exact line; a remote script
  // source is refused outright as the offline backstop. The hint
  // names the runtime replaces.
  const referencedScripts: { file: string; text: string }[] = [];
  for (const externalScript of compositionExternalScripts(compositionText)) {
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(externalScript.src)) {
      findings.push(
        finding(NONDETERMINISTIC_API_CODE, {
          message: `Composition for block '${block.name}' loads a remote script ('${externalScript.src}'), which makes rendering depend on the network.`,
          hint: `Inline the script from ${externalScript.src} into ${compositionFile} or a local file beside it, so rendering stays offline and deterministic.`,
          location: { file: compositionFile, line: externalScript.line },
          data: { block: block.name, api: 'remote script src', script: externalScript.src },
        }),
      );
      continue;
    }
    // HyperFrames resolves a relative script src beside the
    // composition HTML first, then the block root (Codex R2 finding
    // 3): registry compositions live under compositions/, so the
    // sibling script wins over any same-named file at the root. The
    // actual target is canonicalised before the containment check
    // and before reading, so a symlink escape is judged on the file
    // that would really run.
    const besideCompositionPath = resolve(dirname(compositionFile), externalScript.src);
    const rootPath = resolve(block.directory, externalScript.src);
    const scriptPath = canonicalPathOf(
      existsSync(besideCompositionPath) ? besideCompositionPath : rootPath,
    );
    if (!isPathInsideCanonicalRoot(canonicalPathOf(block.directory), scriptPath)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Composition for block '${block.name}' references script '${externalScript.src}' outside its block folder.`,
          hint: `Copy the script inside ${block.directory} and reference it by a relative path.`,
          location: { file: compositionFile, line: externalScript.line },
          data: { block: block.name, path: scriptPath },
        }),
      );
      continue;
    }
    if (!existsSync(scriptPath)) {
      // A missing referenced script is reported by the HyperFrames
      // lint below; there is no code here to scan.
      continue;
    }
    try {
      referencedScripts.push({ file: scriptPath, text: readFileSync(scriptPath, 'utf8') });
    } catch {
      // An unreadable referenced script surfaces through the runner.
      continue;
    }
  }
  // The removed vars path is refused in referenced scripts too (task
  // P5.14): a block must not smuggle the old read past the inline scan
  // by moving it into a local script file.
  for (const referencedScript of referencedScripts) {
    for (const varsUse of findCutroomVarsUses(referencedScript.text)) {
      findings.push(removedVarsFinding(block, referencedScript.file, varsUse.line));
    }
  }
  for (const nondeterministicUse of findNondeterministicCompositionUses(
    compositionText,
    referencedScripts,
  )) {
    findings.push(
      finding(NONDETERMINISTIC_API_CODE, {
        message: `Composition for block '${block.name}' uses ${nondeterministicUse.api}, which makes rendering nondeterministic or dependent on external state.`,
        hint: `Replace ${nondeterministicUse.api} in ${nondeterministicUse.file ?? compositionFile} with a value derived from window.__CUTROOM__.frame, or with the seeded runtime stream window.__CUTROOM_RUNTIME__.random(seed)() where a pseudo-random value is needed (random(seed) returns a stream function; call it once to create the stream, or random(frame)() for one frame-pure value).`,
        location: {
          file: nondeterministicUse.file ?? compositionFile,
          line: nondeterministicUse.line,
        },
        data: { block: block.name, api: nondeterministicUse.api },
      }),
    );
  }

  if (runner !== undefined) {
    let outcome: HyperframesLintOutcome;
    try {
      outcome = await runner(compositionFile);
    } catch (error) {
      if (error instanceof CutroomError) {
        findings.push(error.finding);
        return findings;
      }
      const detail = error instanceof Error ? error.message : String(error);
      outcome = { status: 'failed', detail };
    }
    if (outcome.status === 'failed') {
      const timedOut = outcome.timedOut === true;
      const memoryExceeded = outcome.memoryExceeded === true;
      findings.push(
        finding(
          memoryExceeded
            ? PROCESS_MEMORY_LIMIT_CODE
            : timedOut
              ? PROCESS_TIMED_OUT_CODE
              : PROCESS_FAILED_CODE,
          {
            message: memoryExceeded
              ? `hyperframes lint exceeded its memory cap for block '${block.name}': ${outcome.detail}`
              : timedOut
                ? `hyperframes lint timed out for block '${block.name}': ${outcome.detail}`
                : `hyperframes lint could not run for block '${block.name}': ${outcome.detail}`,
            hint: memoryExceeded
              ? 'Split the lint into smaller steps or raise the HyperFrames memory cap, then run cutroom blocks lint again.'
              : timedOut
                ? 'Fix the slow composition or tool, then run cutroom blocks lint again.'
                : 'Run cutroom doctor to fix the local setup, then run cutroom blocks lint again.',
            location: { file: compositionFile },
            data: { block: block.name },
          },
        ),
      );
    } else {
      for (const item of outcome.findings) {
        const rulePrefix = item.code !== undefined && item.code !== '' ? `[${item.code}] ` : '';
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `${rulePrefix}${item.message}`,
            hint:
              item.fixHint ?? `Fix this in ${compositionFile}, then run cutroom blocks lint again.`,
            location: {
              file: item.file ?? compositionFile,
              ...(item.line !== undefined ? { line: item.line } : {}),
              ...(item.column !== undefined ? { column: item.column } : {}),
            },
            data: {
              block: block.name,
              hyperframesSeverity: item.severity,
              ...(item.code !== undefined ? { hyperframesCode: item.code } : {}),
            },
          }),
        );
      }
      if (!outcome.ok && outcome.findings.length === 0) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `hyperframes lint failed for block '${block.name}' without reporting a finding.`,
            hint: `Run hyperframes lint ${compositionFile} yourself to see the failure, then fix the composition.`,
            location: { file: compositionFile },
            data: { block: block.name },
          }),
        );
      }
    }
  }

  return findings;
}

/**
 * Lints several blocks in name order, concatenating every finding so
 * `blocks lint` reports all problems at once (the CLI sorts them).
 *
 * @param blocks - Blocks to lint, in the order to run them.
 * @param runner - Optional `hyperframes lint` runner per composition.
 * @returns Every finding from every block.
 */
export async function lintBlocks(
  blocks: readonly LoadedBlock[],
  runner?: HyperframesLintRunner,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const block of blocks) {
    findings.push(...(await lintBlock(block, runner)));
  }
  return findings;
}

/**
 * Writes one text file through a temp path renamed into place, so an
 * interrupted scaffold or add never leaves a half-written file under
 * its final name (constitution C4).
 *
 * @param filePath - Absolute destination path.
 * @param text - File content.
 */
let atomicWriteCounter = 0;

function writeFileAtomic(filePath: string, text: string): void {
  atomicWriteCounter += 1;
  const tempPath = `${filePath}.tmp-${String(process.pid)}-${String(atomicWriteCounter)}`;
  try {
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

/**
 * Publishes one staging directory at its destination with a
 * no-replace claim (Codex R2 finding 1): `mkdir` on the destination
 * is the atomic claim, so a destination created after the caller's
 * existence check, even an empty folder, is preserved untouched
 * (a plain rename onto an empty folder would silently replace it).
 * Only when this call wins the claim is the staging folder renamed
 * onto the empty placeholder this call just created; a failed
 * rename drops that placeholder again. On failure the staging
 * folder is left in place for the caller to remove.
 *
 * @param stagingDirectory - Completed staging folder to publish.
 * @param directory - Destination folder that must not exist yet.
 * @returns True when the staging folder now sits at the destination.
 */
function publishStagingDirectory(stagingDirectory: string, directory: string): boolean {
  try {
    mkdirSync(directory);
  } catch {
    return false;
  }
  try {
    renameSync(stagingDirectory, directory);
    return true;
  } catch {
    try {
      rmdirSync(directory);
    } catch {
      // The placeholder may already be gone; the caller reports the failure.
    }
    return false;
  }
}

/**
 * Result of {@link scaffoldBlock}.
 */
export type ScaffoldBlockResult =
  | { ok: true; name: string; directory: string; manifestFile: string; compositionFile: string }
  | { ok: false; findings: Finding[] };

/**
 * Scaffolds one new block folder under the workspace blocks root: a
 * `block.yaml` and a standalone `index.html` composition that together
 * pass `blocks lint` unchanged. The reserved `registry` group is
 * refused here because registry blocks arrive through
 * {@link addRegistryBlock} with their installed composition.
 *
 * @param workspaceBlocksDir - Absolute workspace blocks folder.
 * @param blockName - Requested block name, such as `series/counter`.
 * @returns The created paths, or the findings that stopped the scaffold.
 */
export function scaffoldBlock(workspaceBlocksDir: string, blockName: string): ScaffoldBlockResult {
  const parsed = parseBlockName(blockName);
  if (parsed === undefined) {
    return { ok: false, findings: [invalidBlockNameFinding(blockName)] };
  }
  if (parsed.segments[0] === 'registry') {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Block name '${parsed.name}' uses the reserved registry group.`,
          hint: 'Use cutroom blocks add <registry-name> for registry blocks, or pick a group such as series for a new block.',
          data: { block: parsed.name },
        }),
      ],
    };
  }
  const directory = join(workspaceBlocksDir, ...parsed.segments);
  const alreadyExistsFinding = (): Finding =>
    finding(INVALID_VALUE_CODE, {
      message: `Block folder ${directory} already exists.`,
      hint: 'Choose another block name, or remove the existing folder first.',
      location: { file: directory },
      data: { block: parsed.name, path: directory },
    });
  if (pathExistsLexically(directory)) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }
  // Canonical containment (finding 6): a symlinked group folder must
  // not let the scaffold write outside the blocks folder.
  const parentDirectory = dirname(directory);
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(workspaceBlocksDir),
      canonicalPathOf(parentDirectory),
    )
  ) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Block folder ${directory} resolves outside the blocks folder ${workspaceBlocksDir}.`,
          hint: 'Remove the symlink escape in the blocks folder path, then run the command again.',
          location: { file: directory },
          data: { block: parsed.name, path: directory },
        }),
      ],
    };
  }
  const manifest = scaffoldBlockManifest(parsed.name);
  const manifestFile = join(directory, 'block.yaml');
  const compositionFile = join(directory, 'index.html');
  // Stage in a unique sibling directory, then publish the complete
  // block through the no-replace claim (finding 1): concurrent
  // scaffolds never share a destination or temp files, a folder
  // another call just created is preserved even when empty, and
  // cleanup only ever removes this call's staging directory.
  let stagingDirectory: string | undefined;
  try {
    mkdirSync(parentDirectory, { recursive: true });
    stagingDirectory = mkdtempSync(join(parentDirectory, '.cutroom-stage-'));
    writeFileAtomic(join(stagingDirectory, 'block.yaml'), stringifyYamlValue(manifest));
    writeFileAtomic(
      join(stagingDirectory, 'index.html'),
      scaffoldCompositionHtml(parsed.name, manifest),
    );
    if (!publishStagingDirectory(stagingDirectory, directory)) {
      if (pathExistsLexically(directory)) {
        removeCreatedBlockDir(stagingDirectory);
        stagingDirectory = undefined;
        return { ok: false, findings: [alreadyExistsFinding()] };
      }
      throw new Error(`Cannot publish the staged block to ${directory}.`);
    }
    stagingDirectory = undefined;
  } catch (error) {
    if (stagingDirectory !== undefined) {
      removeCreatedBlockDir(stagingDirectory);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create block '${parsed.name}' in ${directory}: ${detail}`,
          hint: 'Check the blocks folder path and its permissions, then run the command again.',
          location: { file: directory },
          data: { block: parsed.name, path: directory },
        }),
      ],
    };
  }
  return { ok: true, name: parsed.name, directory, manifestFile, compositionFile };
}

/**
 * Builds the generated manifest for a freshly installed registry
 * block. Variables come from the composition's own HyperFrames
 * declarations when it carries them, else from the variables it
 * directly reads (typed as strings for the agent to retime). The
 * description, layers, and duration are starting values the agent
 * completes, exactly as the task describes the generated file.
 *
 * @param registryName - Registry item name that was installed.
 * @param compositionRelativePath - Composition path relative to the
 *   block folder, with `/` separators.
 * @param compositionText - Installed composition source text.
 * @returns The manifest data to write as `block.yaml`.
 */
export function buildRegistryManifest(
  registryName: string,
  compositionRelativePath: string,
  compositionText: string,
): BlockManifest {
  const declared = compositionDeclaredVariables(compositionText);
  let variables: BlockVariable[];
  if (declared.length > 0) {
    variables = declared;
  } else {
    variables = extractCompositionVariables(compositionText).uses.map((use) => ({
      id: use.id,
      type: 'string',
      description: `Value for '${use.id}' set by the cue.`,
    }));
  }
  return {
    version: 1,
    name: `registry/${registryName}`,
    description: `Registry block '${registryName}'. Replace this description with what the block does.`,
    layer: ['front'],
    duration: { min_s: 0.6, default: 'until_segment_end' },
    variables,
    composition: compositionRelativePath,
  };
}

/**
 * Finds the composition a registry install dropped into its folder:
 * the conventional `compositions/<name>.html` (or the components
 * subfolder) first, then the shallowest HTML file in the folder.
 *
 * @param targetDir - Block folder the adder installed into.
 * @param registryName - Registry item name.
 * @returns Absolute and relative paths, or undefined when no HTML exists.
 */
export function findInstalledComposition(
  targetDir: string,
  registryName: string,
): { absolutePath: string; relativePath: string } | undefined {
  const preferredPaths = [
    join(targetDir, 'compositions', `${registryName}.html`),
    join(targetDir, 'compositions', 'components', `${registryName}.html`),
  ];
  for (const candidate of preferredPaths) {
    if (existsSync(candidate)) {
      return {
        absolutePath: candidate,
        relativePath: relative(targetDir, candidate).split(sep).join('/'),
      };
    }
  }
  const htmlFiles: string[] = [];
  /**
   * Collects HTML files below one folder, shallow matches first.
   *
   * @param currentDir - Folder being walked.
   */
  const collect = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
        continue;
      }
      const entryPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        collect(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        htmlFiles.push(entryPath);
      }
    }
  };
  collect(targetDir);
  htmlFiles.sort((left, right) => {
    const depthDelta =
      relative(targetDir, left).split(sep).length - relative(targetDir, right).split(sep).length;
    if (depthDelta !== 0) {
      return depthDelta;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const [first] = htmlFiles;
  if (first === undefined) {
    return undefined;
  }
  return {
    absolutePath: first,
    relativePath: relative(targetDir, first).split(sep).join('/'),
  };
}

/**
 * Counts the HTML files directly inside one folder (no recursion).
 * Used as the filesystem fallback for tag-install refusal when an
 * adder reports no installed names: block items land directly in
 * `compositions/` and component items directly in
 * `compositions/components/`, so several files in either folder mean
 * several items were installed at once.
 *
 * @param folder - Folder to count HTML files in.
 * @returns How many direct `.html` files exist.
 */
function countHtmlFilesIn(folder: string): number {
  if (!existsSync(folder)) {
    return 0;
  }
  try {
    return readdirSync(folder, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.html'),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Removes a folder this module created for a failed add, best effort:
 * the path was verified absent before the adder ran, so removing it
 * restores the blocks folder exactly as it was.
 *
 * @param directory - Folder to remove.
 */
function removeCreatedBlockDir(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only: the finding returned to the user is the report.
  }
}

/**
 * Result of {@link addRegistryBlock}.
 */
export type AddRegistryBlockResult =
  | {
      ok: true;
      name: string;
      /** Whether the installed item is a block or a component (task P5.14). */
      kind: 'block' | 'component';
      directory: string;
      manifestFile: string;
      compositionFile: string;
      compositionRelativePath: string;
    }
  | { ok: false; findings: Finding[] };

/**
 * Adds one HyperFrames registry block or component (task P5.14
 * admits both kinds) into `blocks/registry/<name>/`: the injected
 * adder installs the item there, then this module finds the installed
 * composition and generates a `block.yaml` (variables from the
 * composition's declarations) for the agent to complete.
 * Refusals are precise and leave nothing behind: an existing folder,
 * a failed install, no installed composition, or a tag install that
 * installed several items at once (add those by individual name).
 *
 * Size reason (quality section 1): this stays one function because the
 * add is one atomic sequence with a single cleanup obligation: every
 * refusal after the adder runs must remove the folder this call
 * created and leave nothing behind, so the checks, the install, and
 * the manifest write read in install order instead of being split
 * across helpers that each need the created-folder state.
 *
 * @param workspaceBlocksDir - Absolute workspace blocks folder.
 * @param registryName - Single registry item slug, such as
 *   `lt-clean-bar`.
 * @param adder - Installer that writes the item into the target folder.
 * @returns The created block paths, or the findings that stopped the add.
 */
export async function addRegistryBlock(
  workspaceBlocksDir: string,
  registryName: string,
  adder: RegistryAdder,
): Promise<AddRegistryBlockResult> {
  const parsed = parseBlockName(registryName);
  if (parsed?.segments.length !== 1) {
    return {
      ok: false,
      findings: [
        finding(INVALID_BLOCK_NAME_CODE, {
          message: `Registry name '${registryName}' is not a single registry slug.`,
          hint: 'Pass one registry item name such as lt-clean-bar; a group prefix belongs to workspace blocks, not the registry.',
          data: { registryName },
        }),
      ],
    };
  }
  const registryDirectory = join(workspaceBlocksDir, 'registry');
  const directory = join(registryDirectory, registryName);
  const alreadyExistsFinding = (): Finding =>
    finding(INVALID_VALUE_CODE, {
      message: `Registry block folder ${directory} already exists.`,
      hint: 'Choose another registry name, or remove the existing folder first.',
      location: { file: directory },
      data: { block: `registry/${registryName}`, path: directory },
    });
  if (pathExistsLexically(directory)) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }
  // Canonical containment (finding 6): a symlinked registry folder
  // must not let the adder (HyperFrames) write outside the blocks
  // folder, so refuse before staging or invoking anything.
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(workspaceBlocksDir),
      canonicalPathOf(registryDirectory),
    )
  ) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block folder ${directory} resolves outside the blocks folder ${workspaceBlocksDir}.`,
          hint: 'Remove the symlink escape in the blocks folder path, then run the command again.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }
  // Stage the install in a unique sibling directory (finding 1):
  // concurrent adds never share a destination, every refusal cleans
  // up only this call's staging directory, and the finished block is
  // published through a no-replace claim that preserves a folder a
  // concurrent call created after the existence check, even an
  // empty one (a plain rename onto an empty folder would replace it).
  let stagingDirectory: string;
  try {
    mkdirSync(registryDirectory, { recursive: true });
    stagingDirectory = mkdtempSync(join(registryDirectory, '.cutroom-stage-'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create the registry staging folder in ${registryDirectory}: ${detail}`,
          hint: 'Check the blocks folder path and its permissions, then run the command again.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }
  const publishStaging = (): boolean => {
    const published = publishStagingDirectory(stagingDirectory, directory);
    if (!published) {
      removeCreatedBlockDir(stagingDirectory);
    }
    return published;
  };

  let outcome: RegistryAddOutcome;
  try {
    outcome = await adder(registryName, stagingDirectory);
  } catch (error) {
    removeCreatedBlockDir(stagingDirectory);
    if (error instanceof CutroomError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    removeCreatedBlockDir(stagingDirectory);
    const timedOut = outcome.timedOut === true;
    const memoryExceeded = outcome.memoryExceeded === true;
    return {
      ok: false,
      findings: [
        finding(
          memoryExceeded
            ? PROCESS_MEMORY_LIMIT_CODE
            : timedOut
              ? PROCESS_TIMED_OUT_CODE
              : PROCESS_FAILED_CODE,
          {
            message: memoryExceeded
              ? `Adding registry block '${registryName}' exceeded its memory cap: ${outcome.detail}`
              : timedOut
                ? `Adding registry block '${registryName}' timed out: ${outcome.detail}`
                : `Adding registry block '${registryName}' failed: ${outcome.detail}`,
            hint: memoryExceeded
              ? 'Split the install into smaller steps or raise the HyperFrames memory cap, then run cutroom blocks add again.'
              : timedOut
                ? 'Check your network connection, then run cutroom blocks add again.'
                : 'Check the registry name and your network connection, then run cutroom blocks add again.',
            location: { file: directory },
            data: { block: `registry/${registryName}`, path: directory },
          },
        ),
      ],
    };
  }

  // A tag install drops several items at once, which one
  // `blocks/registry/<name>` folder cannot represent. The installed
  // names from `hyperframes add --json` are the primary evidence; the
  // per-folder HTML counts are the fallback for adders that report
  // none (several direct files in either `compositions/` or
  // `compositions/components/` means several items, while one of each
  // is a single block with a component dependency).
  const installedSeveralItems =
    outcome.installedNames !== undefined
      ? outcome.installedNames.length > 1
      : countHtmlFilesIn(join(stagingDirectory, 'compositions')) > 1 ||
        countHtmlFilesIn(join(stagingDirectory, 'compositions', 'components')) > 1;
  if (installedSeveralItems) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry name '${registryName}' installed several blocks at once.`,
          hint: 'Add the blocks one by one with their individual names so each gets its own registry/<name> folder and manifest.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  const installed = findInstalledComposition(stagingDirectory, registryName);
  if (installed === undefined) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' did not install a composition file into ${directory}.`,
          hint: 'Run hyperframes add yourself in that folder to see what it installs, then create block.yaml by hand.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  // Canonical containment (finding 6): an installed composition
  // that is a symlink escaping the staging folder is neither read
  // nor published into the registry tree.
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(stagingDirectory),
      canonicalPathOf(installed.absolutePath),
    )
  ) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' installed a composition that resolves outside its folder.`,
          hint: 'Run hyperframes add yourself in that folder to see what it installs, then create block.yaml by hand.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  let compositionText: string;
  try {
    compositionText = readFileSync(installed.absolutePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Nothing is published before the manifest is ready (Codex R2
    // finding 1): remove this call's staging folder so a retry is
    // not refused by a half-installed destination.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read installed composition ${join(directory, installed.relativePath)}: ${detail}`,
          hint: 'Check the installed composition file and its permissions, then run cutroom blocks add again.',
          location: { file: join(directory, installed.relativePath) },
          data: {
            block: `registry/${registryName}`,
            path: join(directory, installed.relativePath),
          },
        }),
      ],
    };
  }

  const manifest = buildRegistryManifest(registryName, installed.relativePath, compositionText);
  const manifestFile = join(directory, 'block.yaml');
  const stagedManifestFile = join(stagingDirectory, 'block.yaml');
  if (existsSync(stagedManifestFile)) {
    // Nothing is published on failure (Codex R2 finding 1): remove
    // this call's staging folder so a retry is not refused by the
    // half-installed destination this call just staged.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' already installed a block.yaml in ${directory}.`,
          hint: 'Install into an empty folder, or complete the installed block.yaml by hand there, then run cutroom blocks add again for a generated manifest.',
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }
  try {
    writeFileAtomic(stagedManifestFile, stringifyYamlValue(manifest));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Nothing is published on failure (Codex R2 finding 1): remove
    // this call's staging folder so a retry can reinstall cleanly.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot write the generated manifest ${manifestFile}: ${detail}`,
          hint: 'Check the block folder permissions, then run cutroom blocks add again.',
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }
  if (!publishStaging()) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }

  // Components install under `compositions/components/` and blocks
  // under `compositions/` (task P5.14): the path the adder chose is
  // the kind, reported so callers never guess from the folder shape.
  const kind: 'block' | 'component' = installed.relativePath.split('/').includes('components')
    ? 'component'
    : 'block';
  return {
    ok: true,
    name: `registry/${registryName}`,
    kind,
    directory,
    manifestFile,
    compositionFile: join(directory, installed.relativePath),
    compositionRelativePath: installed.relativePath,
  };
}

/**
 * Searches the HyperFrames registry catalog for `cutroom blocks
 * search` (task P5.14): the injected runner wraps
 * `hyperframes catalog`, which answers offline from its cached
 * manifest on the local `words` tier. The on-device meaning tier
 * downloads a model once, so it runs only when the caller opts in
 * with `onDevice: true`; the default never touches the network.
 *
 * @param query - Search words, such as `lower third`.
 * @param runner - Catalog searcher; the CLI supplies the real one.
 * @param options - Tier choice; `onDevice` defaults to false.
 * @returns The answered tier with its items, or the findings that stopped the search.
 */
export async function searchCatalog(
  query: string,
  runner: CatalogRunner,
  options: CatalogSearchOptions = {},
): Promise<SearchCatalogResult> {
  const onDevice = options.onDevice === true;
  if (query.trim() === '') {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: 'Catalog search query is empty.',
          hint: 'Pass search words in English, for example: cutroom blocks search "lower third".',
          data: { query },
        }),
      ],
    };
  }
  let outcome: CatalogOutcome;
  try {
    outcome = await runner(query, { onDevice });
  } catch (error) {
    if (error instanceof CutroomError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes catalog',
          'for the catalog search',
          outcome,
          'Run cutroom blocks search again; the words tier works offline from the cached catalog manifest, so only the on-device tier needs the network.',
        ),
      ],
    };
  }
  return {
    ok: true,
    query,
    tier: outcome.tier,
    total: outcome.total ?? outcome.items.length,
    items: outcome.items,
  };
}

/** Fallback preview host width in pixels: the reel format the scaffold uses. */
const DEV_HOST_DEFAULT_WIDTH = 1080;
/** Fallback preview host height in pixels: the reel format the scaffold uses. */
const DEV_HOST_DEFAULT_HEIGHT = 1920;

/**
 * Reads the first `data-width` or `data-height` declaration in one
 * composition text, so a preview host sizes itself to the block it
 * mounts instead of forcing the reel format on every block.
 *
 * @param compositionText - Composition source text.
 * @param attribute - Attribute name, `data-width` or `data-height`.
 * @param fallback - Size when the composition declares none.
 * @returns The declared size in pixels, or the fallback.
 */
function compositionSizeOf(
  compositionText: string,
  attribute: 'data-width' | 'data-height',
  fallback: number,
): number {
  const match = new RegExp(`\\b${attribute}\\s*=\\s*["'](\\d+)["']`).exec(compositionText);
  const parsed = match?.[1] === undefined ? Number.NaN : Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Stages one block as a standalone previewable HyperFrames project
 * (task P5.14): the whole block folder is copied into the staging
 * folder, and — unless the composition already is the project root
 * `index.html` — a host page is written beside it that mounts the
 * composition with the manifest's sample (default) variable values
 * carried natively in `data-variable-values`, exactly the way a
 * render mount carries cue values. The host is the project root
 * HyperFrames previews, snapshots, and keyframes.
 *
 * Size reason (quality section 1): this stays one function because
 * the copy, the composition sizing, and the host write are one
 * staging sequence over a single block; splitting them would thread
 * the staged paths through several helpers for no clearer reading.
 *
 * @param block - Block to stage; it must carry a loaded manifest.
 * @param stagingDir - Folder to stage into; created when missing.
 * @returns The staged host and composition paths with the sample values used.
 * @throws {CutroomError} When the block has no manifest, its
 *   composition escapes the block folder or is missing, or the
 *   staging copy cannot be read or written.
 */
export function prepareDevPreviewStaging(
  block: LoadedBlock,
  stagingDir: string,
): DevPreviewStaging {
  if (block.manifest === undefined) {
    throw new CutroomError(
      finding(INVALID_VALUE_CODE, {
        message: `Block '${block.name}' has no valid manifest, so it cannot be staged for a dev preview.`,
        hint: `Fix ${block.manifestFile} first (cutroom blocks lint names every problem), then run the command again.`,
        location: { file: block.manifestFile },
        data: { block: block.name },
      }),
    );
  }
  const manifest = block.manifest;
  const compositionFileInside = compositionPathInsideBlock(block);
  if (compositionFileInside === undefined) {
    throw new CutroomError(
      finding(INVALID_VALUE_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' does not resolve inside its block folder.`,
        hint: `Point composition in ${block.manifestFile} at a file inside ${block.directory}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: manifest.composition },
      }),
    );
  }
  if (!existsSync(compositionFileInside)) {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' was not found.`,
        hint: `Create ${compositionFileInside}, or fix the composition key in ${block.manifestFile}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFileInside },
      }),
    );
  }
  try {
    mkdirSync(stagingDir, { recursive: true });
    cpSync(block.directory, stagingDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      finding(FILE_IO_CODE, {
        message: `Cannot stage block '${block.name}' into ${stagingDir}: ${detail}`,
        hint: 'Check the block folder path and its permissions, then run the command again.',
        location: { file: stagingDir },
        data: { block: block.name, path: stagingDir },
      }),
    );
  }
  const relativeSegments = manifest.composition
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const compositionRelativePath = relativeSegments.join('/');
  const compositionFile = join(stagingDir, ...relativeSegments);
  let compositionText: string;
  try {
    compositionText = readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      finding(FILE_IO_CODE, {
        message: `Cannot read staged composition ${compositionFile}: ${detail}`,
        hint: 'Check the block folder and its permissions, then run the command again.',
        location: { file: compositionFile },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  const compositionFileNameId =
    relativeSegments
      .at(-1)
      ?.replace(/\.html$/i, '')
      .replace(/[^A-Za-z0-9_-]+/g, '') ?? '';
  const fallbackId =
    compositionFileNameId !== ''
      ? compositionFileNameId
      : (block.expectedName.split('/').at(-1) ?? 'block');
  const compositionId = compositionIdOf(compositionText) ?? fallbackId;
  const sampleVariables = sampleVariableValues(manifest);
  const durationSeconds = manifestDurationSeconds(manifest);
  // A composition that already is the project root needs no host: it
  // declares its own variables and defaults, which is exactly what a
  // preview shows. Any other composition gets a host root that mounts
  // it with the sample values carried natively.
  if (compositionRelativePath === 'index.html') {
    return {
      stagingDir,
      hostFile: compositionFile,
      compositionFile,
      sampleVariables,
      durationSeconds,
      compositionId,
    };
  }
  const hostWidth = compositionSizeOf(compositionText, 'data-width', DEV_HOST_DEFAULT_WIDTH);
  const hostHeight = compositionSizeOf(compositionText, 'data-height', DEV_HOST_DEFAULT_HEIGHT);
  const mount = buildBlockMount({
    compositionSrc: compositionRelativePath,
    compositionId,
    startSeconds: 0,
    durationSeconds,
    variables: sampleVariables,
  });
  const hostText = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"></head>',
    '<body>',
    `<div id="root" data-composition-id="cutroom-dev-root" data-start="0" data-duration="${String(durationSeconds)}" data-width="${String(hostWidth)}" data-height="${String(hostHeight)}" data-no-timeline>`,
    `  ${mount}`,
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  const hostFile = join(stagingDir, 'index.html');
  writeFileAtomic(hostFile, hostText);
  return {
    stagingDir,
    hostFile,
    compositionFile,
    sampleVariables,
    durationSeconds,
    compositionId,
  };
}

/**
 * Maps one HyperFrames check finding onto a Cutroom finding carrying
 * its `Fix:` line (task P5.14): the severity passes through (unknown
 * severities read as errors, so a check failure never downgrades to a
 * note), the code and section ride along as data, and a file inside
 * the staging project is reported at the same relative path inside
 * the block folder, where the fix belongs. Relative reported paths
 * (the shape check reports use, such as `index.html` for the staging
 * host or `compositions/<name>.html` for the composition) rebase
 * under the block folder the same way, and a finding on the generated
 * staging host maps onto the composition it mounts, because the host
 * is Cutroom's own scaffolding and the fix belongs in the block.
 *
 * @param block - Block being checked.
 * @param item - One HyperFrames check finding.
 * @param stagedDir - Staging folder the check ran against.
 * @returns The mapped Cutroom finding.
 */
function hyperframesCheckFinding(
  block: LoadedBlock,
  item: HyperframesCheckFinding,
  stagedDir: string,
): Finding {
  const severity =
    item.severity === 'warning' ? 'warning' : item.severity === 'info' ? 'info' : 'error';
  const rulePrefix = item.code !== undefined && item.code !== '' ? `[${item.code}] ` : '';
  // The staged host (`index.html` at the staging root) is generated
  // whenever the composition is not itself that root file; findings
  // on it belong to the composition it mounts.
  const compositionSegments = (block.manifest?.composition ?? 'index.html')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const hasGeneratedHost = compositionSegments.join('/') !== 'index.html';
  const compositionFileInBlock = join(block.directory, ...compositionSegments);
  const rebaseStagedRelative = (stagedRelative: string): string =>
    stagedRelative === 'index.html' && hasGeneratedHost
      ? compositionFileInBlock
      : join(block.directory, ...stagedRelative.split(sep));
  let reportedFile = item.file ?? block.manifestFile;
  if (reportedFile.startsWith(sep) || /^[A-Za-z]:[\\/]/.test(reportedFile)) {
    const stagedRelative = relative(stagedDir, reportedFile);
    if (
      stagedRelative !== '' &&
      stagedRelative !== '..' &&
      !stagedRelative.startsWith(`..${sep}`)
    ) {
      reportedFile = rebaseStagedRelative(stagedRelative);
    }
  } else if (item.file !== undefined && item.file !== '') {
    const relativeReported = item.file.replace(/^\.\//, '');
    if (relativeReported === 'index.html' && hasGeneratedHost) {
      reportedFile = compositionFileInBlock;
    } else if (
      relativeReported !== '..' &&
      !relativeReported.startsWith('../') &&
      !relativeReported.startsWith(sep)
    ) {
      reportedFile = join(block.directory, ...relativeReported.split('/'));
    }
  }
  return finding(INVALID_VALUE_CODE, {
    severity,
    message: `${rulePrefix}${item.message}`,
    hint:
      item.fixHint !== undefined && item.fixHint !== ''
        ? `Fix: ${item.fixHint}`
        : `Fix this in ${reportedFile}, then run cutroom blocks check again.`,
    location: {
      file: reportedFile,
      ...(item.line !== undefined ? { line: item.line } : {}),
      ...(item.column !== undefined ? { column: item.column } : {}),
    },
    data: {
      block: block.name,
      hyperframesSeverity: item.severity,
      ...(item.code !== undefined ? { hyperframesCode: item.code } : {}),
      ...(item.section !== undefined ? { section: item.section } : {}),
    },
  });
}

/**
 * Checks one block with `hyperframes check` (task P5.14): the block
 * is staged as a preview project with sample variables, the injected
 * runner runs the pinned CLI against it, and every finding it
 * reports maps onto a Cutroom finding carrying the `Fix:` line. Only
 * HyperFrames check findings come back; manifest and variable lint
 * stay with {@link lintBlock}, exactly as `blocks lint` and
 * `blocks check` are separate commands.
 *
 * @param block - Block to check; a block without a valid manifest has nothing to stage and yields no findings here.
 * @param runner - HyperFrames check runner; the CLI supplies the real one.
 * @returns The mapped check findings (empty when the check is clean).
 */
export async function checkBlock(
  block: LoadedBlock,
  runner: HyperframesCheckRunner,
): Promise<Finding[]> {
  if (block.manifest === undefined) {
    return [];
  }
  const compositionFile = compositionPathInsideBlock(block) ?? block.manifestFile;
  const stagedDir = mkdtempSync(join(tmpdir(), 'cutroom-blocks-check-'));
  let outcome: HyperframesCheckOutcome;
  try {
    const staging = prepareDevPreviewStaging(block, stagedDir);
    outcome = await runner(staging.stagingDir, block);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutroomError) {
      return [error.finding];
    }
    const detail = error instanceof Error ? error.message : String(error);
    return [
      hyperframesProcessFinding(
        'hyperframes check',
        `for block '${block.name}'`,
        { detail },
        'Run cutroom doctor to fix the local setup, then run cutroom blocks check again.',
        { file: compositionFile },
      ),
    ];
  }
  removeCreatedBlockDir(stagedDir);
  if (outcome.status === 'failed') {
    return [
      hyperframesProcessFinding(
        'hyperframes check',
        `for block '${block.name}'`,
        outcome,
        'Run cutroom doctor to fix the local setup, then run cutroom blocks check again.',
        { file: compositionFile },
      ),
    ];
  }
  const findings = outcome.findings.map((item) => hyperframesCheckFinding(block, item, stagedDir));
  if (!outcome.ok && findings.length === 0) {
    findings.push(
      finding(INVALID_VALUE_CODE, {
        message: `hyperframes check failed for block '${block.name}' without reporting a finding.`,
        hint: `Run cutroom blocks check ${block.name} yourself to see the failure, then fix the composition.`,
        location: { file: compositionFile },
        data: { block: block.name },
      }),
    );
  }
  return findings;
}

/**
 * Shows one block through the dev runner (task P5.14): the block is
 * staged as a preview project with sample variables, then the runner
 * previews it, snapshots it, or lists its keyframes. Preview and
 * snapshot keep their staging folder (the server serves from it; the
 * stills live under it) and report it; a keyframes run answers with
 * text only, so its staging folder is removed afterwards. A failed
 * run always removes its staging folder.
 *
 * @param block - Block to show; it must carry a loaded manifest.
 * @param mode - Preview, snapshot, or keyframes.
 * @param runner - Dev runner; the CLI supplies the real one.
 * @returns The run detail with the kept staging folder, or the findings that stopped it.
 */
export async function runBlockDev(
  block: LoadedBlock,
  mode: BlockDevMode,
  runner: BlockDevRunner,
): Promise<RunBlockDevResult> {
  const compositionFile = compositionPathInsideBlock(block) ?? block.manifestFile;
  const stagedDir = mkdtempSync(join(tmpdir(), 'cutroom-blocks-dev-'));
  let staging: DevPreviewStaging;
  try {
    staging = prepareDevPreviewStaging(block, stagedDir);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutroomError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes dev preview',
          `for block '${block.name}'`,
          { detail },
          'Run cutroom doctor to fix the local setup, then run cutroom blocks dev again.',
          { file: compositionFile },
        ),
      ],
    };
  }
  let outcome: BlockDevOutcome;
  try {
    outcome = await runner(mode, staging.stagingDir, block);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutroomError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    removeCreatedBlockDir(stagedDir);
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes dev preview',
          `for block '${block.name}'`,
          outcome,
          'Run cutroom doctor to fix the local setup, then run cutroom blocks dev again.',
          { file: compositionFile },
        ),
      ],
    };
  }
  if (mode === 'keyframes') {
    removeCreatedBlockDir(stagedDir);
  }
  return {
    ok: true,
    mode,
    detail: outcome.detail,
    stagingDir: staging.stagingDir,
    hostFile: staging.hostFile,
    // The preview URL and keyframes payload ride along so the CLI
    // surfaces exactly what the user asked `blocks dev` for.
    ...(outcome.previewUrl !== undefined ? { previewUrl: outcome.previewUrl } : {}),
    ...(outcome.keyframes !== undefined ? { keyframes: outcome.keyframes } : {}),
  };
}
