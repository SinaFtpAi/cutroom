/**
 * Stable name of the `@cutwright/graphics` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/graphics' as const;

export {
  compositionDeclaredVariables,
  extractCompositionVariables,
  findCutwrightVarsUses,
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
  CutwrightVarsUse,
  LoadBlockManifestResult,
  NondeterministicApi,
  NondeterministicCompositionUse,
  ParsedBlockName,
} from './manifest.js';
export {
  buildBlockMount,
  compositionIdOf,
  manifestDurationSeconds,
  sampleVariableValues,
} from './generator.js';
export type { BlockMountOptions } from './generator.js';
export {
  buildLayerData,
  buildLayerPage,
  bundleLayerProject,
  discoverLayerFonts,
  generateLayerPage,
  layerDataText,
  listFolderFiles,
  materializeLayerProject,
  runtimeBundlePath,
} from './generate.js';
export type {
  BuildLayerPageOptions,
  GenerateLayerOptions,
  GeneratedLayer,
  GeneratedLayerCue,
  GeneratedLayerEffect,
  LayerBlockSource,
  LayerCueInput,
  LayerDataDocument,
  LayerFont,
} from './generate.js';
export {
  copyMediaAssets,
  extractCompositionAudio,
  findRemoteFontReferences,
  isMediaStoreHash,
  localizeHtmlFonts,
  localizeStageFonts,
  placeBlockSounds,
  resolveMediaVariables,
  validateBlockSounds,
} from './media.js';
export type {
  BlockSoundCueInput,
  BlockSoundPlacement,
  BlockSoundLocations,
  CompositionAudioElement,
  CopyMediaAssetsOptions,
  FontLocalizeOutcome,
  FontLocalizeRunner,
  LocalizedStageFonts,
  MediaStoreIndex,
  MediaStoreObject,
  PlaceBlockSoundsResult,
  RemoteFontReference,
  ResolveMediaVariablesResult,
  ResolvedMediaAsset,
  ValidateBlockSoundsOptions,
} from './media.js';
export {
  componentCompositionText,
  findRegistryComponent,
  isRegistryComponentBlock,
  resolveCaptionStyleComponent,
} from './components.js';
export type { CaptionComponentStyle } from './components.js';
export { resolveCueEffects, validateCueEffects } from './effects.js';
export type {
  ResolveCueEffectsOptions,
  ResolveCueEffectsResult,
  ResolvedCueEffect,
} from './effects.js';
export {
  CUE_ANCHOR_CODE,
  CUE_DURATION_CODE,
  CUE_LAYER_CODE,
  CUE_UNKNOWN_BLOCK_CODE,
  CUE_VARIABLE_CODE,
  findEffectComponentManifest,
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
  canonicalPathOf,
  checkBlock,
  discoverBlocks,
  findInstalledComposition,
  isPathInsideCanonicalRoot,
  lintBlock,
  lintBlocks,
  prepareDevPreviewStaging,
  runBlockDev,
  scaffoldBlock,
  searchCatalog,
  summarizeBlocks,
} from './registry.js';
export type {
  AddRegistryBlockResult,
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
  ScaffoldBlockResult,
  SearchCatalogResult,
} from './registry.js';
