/**
 * Stable name of the `@cutroom/graphics` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/graphics' as const;

export {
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
export type {
  CompositionVariableExtraction,
  CompositionVariableUse,
  LoadBlockManifestResult,
  NondeterministicApi,
  NondeterministicCompositionUse,
  ParsedBlockName,
} from './manifest.js';
export {
  addRegistryBlock,
  buildRegistryManifest,
  discoverBlocks,
  findInstalledComposition,
  lintBlock,
  lintBlocks,
  scaffoldBlock,
  summarizeBlocks,
} from './registry.js';
export type {
  AddRegistryBlockResult,
  BlockDiscovery,
  BlockDiscoveryRoots,
  BlockSource,
  BlockSummary,
  HyperframesLintFinding,
  HyperframesLintOutcome,
  HyperframesLintRunner,
  LoadedBlock,
  RegistryAddOutcome,
  RegistryAdder,
  ScaffoldBlockResult,
} from './registry.js';
