import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';
import type { BlockManifest, BlockVariable } from '@cutroom/schema';

import {
  compositionDeclaredVariables,
  extractCompositionVariables,
  findNondeterministicCompositionUses,
  invalidBlockNameFinding,
  lintManifestSemantics,
  loadBlockManifest,
  parseBlockName,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from './manifest.js';

/**
 * Block discovery, lint, scaffold, and registry-add flows (task
 * P5.01): built-in blocks ship in the checkout `blocks/` folder,
 * workspace blocks live in the folder the workspace file names, and
 * registry blocks added with `cutroom blocks add` sit under
 * `blocks/registry/<name>/` with a generated manifest the agent
 * completes. HyperFrames itself is never spawned here; lint and add
 * take injected runners so the CLI owns processes (and tests stay
 * offline) while this package owns block semantics.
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
 * (`CR-E6102`, registered by P5.02; the preceding E61xx code stays
 * reserved for P5.03 cue-variable validation).
 */
const NONDETERMINISTIC_API_CODE = 'CR-E6102';
const PATH_NOT_FOUND_CODE = 'CR-E8002';
const FILE_IO_CODE = 'CR-E8004';
const PROCESS_FAILED_CODE = 'CR-E2001';
/** Finding code for a HyperFrames process that timed out. */
const PROCESS_TIMED_OUT_CODE = 'CR-E2002';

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
  | { status: 'failed'; detail: string; timedOut?: boolean };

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
  | { status: 'failed'; detail: string; timedOut?: boolean };

/**
 * Installs one registry block into a target folder with the
 * `hyperframes add` CLI. The CLI supplies the real implementation.
 */
export type RegistryAdder = (
  registryName: string,
  targetDir: string,
) => Promise<RegistryAddOutcome>;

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
 * Lints one block end to end: its manifest findings, the composition
 * file's existence, the variables the composition uses against the
 * variables the manifest declares (both directions, unless the
 * composition reads variables dynamically), the composition's own
 * `data-composition-variables` declarations against the manifest ids
 * when it carries declarations, any nondeterministic API use (task
 * P5.02: no unseeded randomness, no wall clock), and
 * `hyperframes lint` when a runner is supplied. HyperFrames findings
 * of any severity fail the block, because the task gate is a clean
 * lint.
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

  // Nondeterministic APIs (Math.random, Date.now, and friends) make
  // seeded, frame-exact rendering impossible, so each use is its own
  // finding at its exact line; the hint names the runtime replaces.
  for (const nondeterministicUse of findNondeterministicCompositionUses(compositionText)) {
    findings.push(
      finding(NONDETERMINISTIC_API_CODE, {
        message: `Composition for block '${block.name}' uses ${nondeterministicUse.api}, which makes rendering nondeterministic.`,
        hint: `Replace ${nondeterministicUse.api} in ${compositionFile} with a value derived from window.__CUTROOM__.frame, or with the seeded runtime stream window.__CUTROOM_RUNTIME__.random(seed)() where a pseudo-random value is needed (random(seed) returns a stream function; call it once to create the stream, or random(frame)() for one frame-pure value).`,
        location: { file: compositionFile, line: nondeterministicUse.line },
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
      findings.push(
        finding(timedOut ? PROCESS_TIMED_OUT_CODE : PROCESS_FAILED_CODE, {
          message: timedOut
            ? `hyperframes lint timed out for block '${block.name}': ${outcome.detail}`
            : `hyperframes lint could not run for block '${block.name}': ${outcome.detail}`,
          hint: timedOut
            ? 'Fix the slow composition or tool, then run cutroom blocks lint again.'
            : 'Run cutroom doctor to fix the local setup, then run cutroom blocks lint again.',
          location: { file: compositionFile },
          data: { block: block.name },
        }),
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
function writeFileAtomic(filePath: string, text: string): void {
  const tempPath = `${filePath}.tmp`;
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
  if (existsSync(directory)) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Block folder ${directory} already exists.`,
          hint: 'Choose another block name, or remove the existing folder first.',
          location: { file: directory },
          data: { block: parsed.name, path: directory },
        }),
      ],
    };
  }
  const manifest = scaffoldBlockManifest(parsed.name);
  const manifestFile = join(directory, 'block.yaml');
  const compositionFile = join(directory, 'index.html');
  try {
    mkdirSync(directory, { recursive: true });
    writeFileAtomic(manifestFile, stringifyYamlValue(manifest));
    writeFileAtomic(compositionFile, scaffoldCompositionHtml(parsed.name, manifest));
  } catch (error) {
    // The folder did not exist before, so removing it restores the
    // workspace exactly as it was; harness errors report as findings.
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup only: the finding below is the report.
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
      directory: string;
      manifestFile: string;
      compositionFile: string;
      compositionRelativePath: string;
    }
  | { ok: false; findings: Finding[] };

/**
 * Adds one HyperFrames registry block into `blocks/registry/<name>/`:
 * the injected adder installs the item there, then this module finds
 * the installed composition and generates a `block.yaml` (variables
 * from the composition's declarations) for the agent to complete.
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
  const directory = join(workspaceBlocksDir, 'registry', registryName);
  if (existsSync(directory)) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block folder ${directory} already exists.`,
          hint: 'Choose another registry name, or remove the existing folder first.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  let outcome: RegistryAddOutcome;
  try {
    outcome = await adder(registryName, directory);
  } catch (error) {
    removeCreatedBlockDir(directory);
    if (error instanceof CutroomError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    removeCreatedBlockDir(directory);
    const timedOut = outcome.timedOut === true;
    return {
      ok: false,
      findings: [
        finding(timedOut ? PROCESS_TIMED_OUT_CODE : PROCESS_FAILED_CODE, {
          message: timedOut
            ? `Adding registry block '${registryName}' timed out: ${outcome.detail}`
            : `Adding registry block '${registryName}' failed: ${outcome.detail}`,
          hint: timedOut
            ? 'Check your network connection, then run cutroom blocks add again.'
            : 'Check the registry name and your network connection, then run cutroom blocks add again.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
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
      : countHtmlFilesIn(join(directory, 'compositions')) > 1 ||
        countHtmlFilesIn(join(directory, 'compositions', 'components')) > 1;
  if (installedSeveralItems) {
    removeCreatedBlockDir(directory);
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

  const installed = findInstalledComposition(directory, registryName);
  if (installed === undefined) {
    removeCreatedBlockDir(directory);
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

  let compositionText: string;
  try {
    compositionText = readFileSync(installed.absolutePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read installed composition ${installed.absolutePath}: ${detail}`,
          hint: 'Check the installed composition file and its permissions, then complete its block.yaml by hand.',
          location: { file: installed.absolutePath },
          data: { block: `registry/${registryName}`, path: installed.absolutePath },
        }),
      ],
    };
  }

  const manifest = buildRegistryManifest(registryName, installed.relativePath, compositionText);
  const manifestFile = join(directory, 'block.yaml');
  if (existsSync(manifestFile)) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' already installed a block.yaml in ${directory}.`,
          hint: `Complete the existing ${manifestFile} by hand instead of generating one.`,
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }
  try {
    writeFileAtomic(manifestFile, stringifyYamlValue(manifest));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot write the generated manifest ${manifestFile}: ${detail}`,
          hint: 'Check the block folder permissions, then create block.yaml by hand from the installed composition.',
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }

  return {
    ok: true,
    name: `registry/${registryName}`,
    directory,
    manifestFile,
    compositionFile: installed.absolutePath,
    compositionRelativePath: installed.relativePath,
  };
}
