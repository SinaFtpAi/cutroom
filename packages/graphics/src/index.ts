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
  CUE_ANCHOR_CODE,
  CUE_DURATION_CODE,
  CUE_LAYER_CODE,
  CUE_UNKNOWN_BLOCK_CODE,
  CUE_VARIABLE_CODE,
  resolveCueAnchor,
  resolveCues,
  validateCueVariables,
} from './cues.js';
export type {
  CueResolutionContext,
  CueTimelineMarker,
  CueTimelineSegment,
  CueTimelineWord,
  ResolvedCue,
  ResolvedCueAnchor,
  ResolvedCueAnchorKind,
  ResolveCuesResult,
} from './cues.js';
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
