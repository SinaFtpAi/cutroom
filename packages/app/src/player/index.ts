/**
 * The proxy player module (task P10.04, split a): the rational
 * edit-rate conversions, the pure player state, its messages and
 * the React player every station mounts beside its timeline.
 * Integration re-exports these from the package entry when the
 * station routes are wired.
 */
export { Player } from './Player.js';
export type { PlayerProps } from './Player.js';
export {
  createPlayerState,
  frameLabel,
  playerRangeLabel,
  playerReducer,
  playerShortcutForKey,
  resolvePlaybackFrame,
  SAFE_ZONE_GUIDES,
  secondsInputText,
  secondsLabel,
  selectionWithEndAtPlayhead,
  selectionWithStartAtPlayhead,
} from './player.js';
export type {
  CreatePlayerStateInput,
  PlayerAction,
  PlayerKeyEventLike,
  PlayerShortcut,
  PlayerState,
  SafeZoneGuide,
} from './player.js';
export {
  clampFrame,
  frameToSeconds,
  normalizeFrameRange,
  parseEditRate,
  rangeFromSeconds,
  secondsToFrame,
} from './rate.js';
export {
  findMissingPlayerKeys,
  playerCatalogues,
  playerEnglishMessages,
  playerPersianMessages,
  safeZoneMessageKey,
  translatePlayer,
} from './messages.js';
export type { PlayerMessageKey } from './messages.js';
export type { EditRate, FrameSelection } from './types.js';
