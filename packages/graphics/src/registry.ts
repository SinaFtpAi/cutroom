/**
 * Block discovery, lint, scaffold, registry-add, check, catalog
 * search, and dev-preview flows (tasks P5.01 and P5.14): built-in
 * blocks ship in the checkout `blocks/` folder, workspace blocks live
 * in the folder the workspace file names, and registry blocks added
 * with `cutwright blocks add` sit under `blocks/registry/<name>/` with a
 * generated manifest the agent completes. HyperFrames itself is never
 * spawned here; lint, add, check, catalog, and dev take injected
 * runners so the CLI owns processes (and tests stay offline) while
 * this package owns block semantics. Since task P5.14, cue variables
 * reach blocks only through HyperFrames native bindings, so lint
 * refuses the removed `window.__CUTWRIGHT__.vars` path and add accepts
 * registry components (`compositions/components/<name>.html`) as well
 * as blocks.
 *
 * D-49 split: shared types and codes live in `registry-types.ts`,
 * discovery in `registry-discovery.ts`, lint in `registry-lint.ts`,
 * scaffold and registry add in `registry-scaffold.ts` and
 * `registry-add.ts`, catalog search in `registry-catalog.ts`, and
 * check/dev flows in `registry-dev.ts`. This file re-exports the
 * public surface unchanged.
 */

export type {
  BlockDevMode,
  BlockDevOutcome,
  BlockDevRunner,
  BlockDiscovery,
  BlockDiscoveryRoots,
  BlockSource,
  BlockSummary,
  CatalogItem,
  CatalogOutcome,
  CatalogRunner,
  CatalogSearchOptions,
  DevPreviewStaging,
  HyperframesCheckFinding,
  HyperframesCheckOutcome,
  HyperframesCheckRunner,
  HyperframesLintFinding,
  HyperframesLintOutcome,
  HyperframesLintRunner,
  LoadedBlock,
  RegistryAddOutcome,
  RegistryAdder,
  RunBlockDevResult,
  SearchCatalogResult,
} from './registry-types.js';
export {
  canonicalPathOf,
  discoverBlocks,
  isPathInsideCanonicalRoot,
  summarizeBlocks,
} from './registry-discovery.js';
export { lintBlock, lintBlocks } from './registry-lint.js';
export type { ScaffoldBlockResult } from './registry-scaffold.js';
export {
  buildRegistryManifest,
  findInstalledComposition,
  scaffoldBlock,
} from './registry-scaffold.js';
export type { AddRegistryBlockResult } from './registry-add.js';
export { addRegistryBlock } from './registry-add.js';
export { searchCatalog } from './registry-catalog.js';
export { checkBlock, prepareDevPreviewStaging, runBlockDev } from './registry-dev.js';
