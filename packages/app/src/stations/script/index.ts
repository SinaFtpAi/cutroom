/**
 * The script station module (task P10.05, F-111): the numbered-line
 * editor with live Persian checks, the transcript beside the
 * script with mismatched words marked, the offline-capable read
 * sheet, and the script API client. Integration mounts
 * `ScriptStation` inside the station frame (P10.03) and re-exports
 * these names from the package entry when it wires the route.
 */
export { ReadSheet } from './ReadSheet.js';
export type { ReadSheetProps } from './ReadSheet.js';
export { ScriptEditor } from './ScriptEditor.js';
export type { ScriptEditorProps } from './ScriptEditor.js';
export { ScriptStation } from './ScriptStation.js';
export type { ScriptStationProps } from './ScriptStation.js';
export { TranscriptPanel } from './TranscriptPanel.js';
export type { TranscriptPanelProps } from './TranscriptPanel.js';
export { createScriptApiClient } from './api.js';
export type { ScriptApi, ScriptApiClientOptions } from './api.js';
export { alignScriptTranscript, countMismatches, matchKey } from './diff.js';
export type { MarkedScriptWord, MarkedTranscriptWord, ScriptLineDiff } from './diff.js';
export {
  nextScriptLineId,
  scriptLinesAreValid,
  updateScriptLineText,
  withAddedScriptLine,
  withScriptLineOptional,
  withoutScriptLine,
} from './lines.js';
export {
  findMissingScriptKeys,
  scriptCatalogues,
  scriptEnglishMessages,
  scriptPersianMessages,
  translateScript,
} from './messages.js';
export type { ScriptMessageKey } from './messages.js';
export {
  PERSIAN_DASH_CODE,
  PERSIAN_THOUSANDS_SEPARATOR_CODE,
  scriptIssueMessageKeys,
  scriptTextIssues,
} from './persian.js';
export type { ScriptTextIssue } from './persian.js';
export {
  READ_SHEET_CACHE_KEY,
  createReadSheetState,
  loadReadSheetLines,
  readSheetAdvanceForKey,
  readSheetAdvanceForSwipe,
  readSheetCacheKey,
  readSheetGoTo,
  readSheetNext,
  readSheetPrevious,
  saveReadSheetLines,
} from './read-sheet.js';
export type { ReadSheetAdvance, ReadSheetState } from './read-sheet.js';
export type { TranscriptWordView } from './types.js';
