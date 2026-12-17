/**
 * Local vocabularies for `@cutwright/learn` (P13.05). The learn package has
 * no workspace dependencies (`structure.yaml` allows none), so it mirrors
 * the frozen `@cutwright/schema` station, note-topic and issue-report lists
 * here instead of importing the schema package.
 */

/**
 * Station names accepted by `feedback_events.station`, mirroring
 * `STATION_NAMES` in `@cutwright/schema`.
 */
export const LEARNING_STATIONS = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/**
 * One station name on a feedback event.
 */
export type LearningStation = (typeof LEARNING_STATIONS)[number];

/**
 * Note topics accepted by `feedback_events.topic`, mirroring
 * `NOTE_TOPICS` in `@cutwright/schema`.
 */
export const LEARNING_NOTE_TOPICS = [
  'cut',
  'look',
  'captions',
  'graphics',
  'sound',
  'other',
] as const;

/**
 * One note topic on a feedback event.
 */
export type LearningNoteTopic = (typeof LEARNING_NOTE_TOPICS)[number];

/**
 * Issue report kinds accepted by `IssueTable.recordAgentReport`,
 * mirroring `ISSUE_REPORT_KINDS` in `@cutwright/schema`.
 */
export const LEARNING_ISSUE_REPORT_KINDS = [
  'slowed',
  'wrong',
  'missing',
  'conflict',
  'dead-weight',
  'idea',
  'crash',
] as const;

/**
 * One issue report kind on an issue event.
 */
export type LearningIssueReportKind = (typeof LEARNING_ISSUE_REPORT_KINDS)[number];
