/**
 * Block media, block sounds, and font localization (task P5.13):
 *
 * - a variable of type `media` takes a media-store hash (a lowercase
 *   SHA-256 hex digest) and is resolved to a root-relative asset path
 *   (`media/<hash>/<file name>`) the composition generator stages
 *   beside the layer page, so a b-roll `<video>` never names a path
 *   outside the project;
 * - the block's `<audio>` elements are listed in the manifest
 *   `sounds`, validated against the composition here, and placed in
 *   the mix at the cue's exact frame with their gain (the mix itself
 *   is task P6.04; this module owns the placement facts it consumes);
 * - fonts are localised into the workspace before a render through
 *   the pinned `hyperframes-localize-fonts` runner (injected here,
 *   supplied by the CLI like every HyperFrames process in this
 *   package), so no render fetches a font from the network.
 *
 * Finding codes reuse the registered ranges: cue-variable problems
 * use `CR-E6101`, invalid manifest or composition values `CR-E1104`,
 * missing store objects and paths `CR-E8002`, unreadable files
 * `CR-E8004`, and a failed localizer process `CR-E2001`.
 */

export type {
  CopyMediaAssetsOptions,
  MediaStoreIndex,
  MediaStoreObject,
  ResolvedMediaAsset,
  ResolveMediaVariablesResult,
} from './media-variables.js';
export { copyMediaAssets, isMediaStoreHash, resolveMediaVariables } from './media-variables.js';
export type {
  BlockSoundCueInput,
  BlockSoundLocations,
  BlockSoundPlacement,
  CompositionAudioElement,
  PlaceBlockSoundsResult,
  ValidateBlockSoundsOptions,
} from './media-sounds.js';
export { extractCompositionAudio, placeBlockSounds, validateBlockSounds } from './media-sounds.js';
export type {
  FontLocalizeOutcome,
  FontLocalizeRunner,
  LocalizedStageFonts,
  RemoteFontReference,
} from './media-fonts.js';
export { findRemoteFontReferences, localizeHtmlFonts, localizeStageFonts } from './media-fonts.js';
