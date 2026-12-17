/**
 * Stable name of the `@cutwright/takes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/takes' as const;

export { parseAlignedWords, parseScriptYaml, readTranscriptWordsFile } from './boundaries.js';
export {
  MAXIMUM_CHOICES_BODY_BYTES,
  readChoicesText,
  renderChoicesTable,
  validateChoices,
  writeChoices,
} from './app/choices.js';
export type { AnswerChoice, ChoicesData, LineChoice } from './app/choices.js';
export {
  CLIP_NAME_PATTERN,
  CLIPS_URL_PREFIX,
  buildPicksManifest,
  manifestClipFiles,
} from './app/manifest.js';
export type {
  PicksManifest,
  PicksManifestLine,
  PicksManifestOption,
  PicksManifestQuestion,
  PicksManifestRegion,
  PicksManifestTake,
} from './app/manifest.js';
export {
  PICKS_CLIP_MEMORY_MB,
  assertSub4kProxy,
  createPicksCommandRunner,
  execPicksCommand,
  probeProxyDurationSeconds,
  probeProxyMedia,
  prunePicksClips,
  renderPicksClips,
} from './app/clips.js';
export type { PicksCommandRunner, ProxyMediaInfo } from './app/clips.js';
export { readPicksPageAssets, renderPicksPage } from './app/page.js';
export { startPicksServer } from './app/server.js';
export type { PicksServerHandle, PicksServerOptions } from './app/server.js';
export type { PicksFeedbackTarget } from './app/choices-feedback.js';
export {
  TakesDocumentSchema,
  buildTakesDocument,
  parseTakesYaml,
  renderTakesYaml,
} from './document.js';
export type { TakesDocument, TakesDocumentOptions } from './document.js';
export {
  MATCH_INPUT_CODE,
  MATCH_NO_CANDIDATE_CODE,
  PICKS_PORT_IN_USE_CODE,
  matchFinding,
  portInUseError,
} from './finding.js';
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
export { PICKS_FEEDBACK_STATION, recordPicksChange, recordPicksNote } from './picks-note.js';
export type { PicksChangeInput, PicksFeedbackOptions, PicksNoteInput } from './picks-note.js';
