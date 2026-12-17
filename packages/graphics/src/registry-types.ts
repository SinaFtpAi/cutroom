import type { Finding } from '@cutwright/core';
import type { BlockManifest, BlockVariable } from '@cutwright/schema';

/** Finding codes reused from the registry ranges (see manifest.ts). */
export const INVALID_BLOCK_NAME_CODE = 'CR-E8001';
export const INVALID_VALUE_CODE = 'CR-E1104';
/**
 * Finding code for a nondeterministic API in a composition
 * (`CR-E6102`, registered by P5.02; cue codes CR-E6101 and
 * CR-E6105 onward are registered by P5.03).
 */
export const NONDETERMINISTIC_API_CODE = 'CR-E6102';
export const PATH_NOT_FOUND_CODE = 'CR-E8002';
export const FILE_IO_CODE = 'CR-E8004';
export const PROCESS_FAILED_CODE = 'CR-E2001';
/** Finding code for a HyperFrames process that timed out. */
export const PROCESS_TIMED_OUT_CODE = 'CR-E2002';
/** Finding code for a HyperFrames process killed by its memory cap. */
export const PROCESS_MEMORY_LIMIT_CODE = 'CR-E9101';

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
 * fields the block lint converts into Cutwright findings.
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
 * fields the block check maps into Cutwright findings. Real check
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
 * `cutwright blocks search` prints and an agent needs to pick an item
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
 * carry the printed `previewUrl` the user opens, and a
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
      /** Printed preview URL for a preview run, when the runner reported one. */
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
