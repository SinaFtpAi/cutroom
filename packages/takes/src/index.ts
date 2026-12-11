/**
 * Stable name of the `@cutroom/takes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/takes' as const;

export { parseAlignedWords, parseScriptYaml } from './boundaries.js';
export {
  TakesDocumentSchema,
  buildTakesDocument,
  parseTakesYaml,
  renderTakesYaml,
} from './document.js';
export type { TakesDocument, TakesDocumentOptions } from './document.js';
export { MATCH_INPUT_CODE, MATCH_NO_CANDIDATE_CODE, matchFinding } from './finding.js';
export type { MatchFindingCode } from './finding.js';
export { applyBridgeScores, matchScriptToWords } from './match.js';
export { matchTargetTokens } from './tokens.js';
export type {
  BridgeScoreRow,
  MatchOptions,
  MatchResult,
  MatchedLine,
  MatchedTake,
  SpeechBurst,
  TimedWord,
} from './types.js';
