/**
 * Stable name of the `@cutroom/qa` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/qa' as const;

export {
  CUE_OVERLAP_CODE,
  CUE_SAFE_AREA_CODE,
  CUE_WORD_TIMING_CODE,
  REEL_SAFE_AREA,
  runCueQa,
} from './cue-qa.js';
export type { CueQaAnchor, CueQaCue, CueQaOptions, CueQaRect, CueQaWord } from './cue-qa.js';
export * from './check/index.js';
