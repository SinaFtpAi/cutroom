/**
 * The look station module (task P10.08, split b): stills at every
 * cut with the before and after grade preview. Integration mounts
 * `LookStation` inside the station frame (P10.03) and re-exports
 * these names from the package entry when it wires the route.
 */
export { LookStation } from './LookStation.js';
export type { LookStationProps } from './LookStation.js';
export {
  findMissingLookKeys,
  lookCatalogues,
  lookEnglishMessages,
  lookPersianMessages,
  translateLook,
} from './messages.js';
export type { LookMessageKey } from './messages.js';
export { normalizeStills, stillImageSrc, stillsAtCuts } from './look.js';
export type { GradeView, LookStill } from './types.js';
