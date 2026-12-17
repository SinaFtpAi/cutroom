/**
 * Feedback-event value types and vocabularies (P13.01; `plan/architecture.md`
 * section 11 `feedback_events`). The vocabularies mirror the frozen schema of
 * `@cutwright/schema` and the database CHECK constraints; `@cutwright/learn` is
 * the thinnest package and declares its dependencies here explicitly so the
 * feedback table has no runtime coupling to another workspace package.
 */

/**
 * Kinds a feedback event carries (`feedback_events.kind`): a note, a
 * direct change, a redo request or an approval.
 */
export const FEEDBACK_EVENT_KINDS = ['note', 'direct-change', 'redo', 'approve'] as const;

/**
 * One feedback event kind.
 */
export type FeedbackEventKind = (typeof FEEDBACK_EVENT_KINDS)[number];

/**
 * Outcomes a feedback event carries (`feedback_events.outcome`): whether
 * the next decision on the station approved the response or changed it
 * again, or no decision has followed yet.
 */
export const FEEDBACK_EVENT_OUTCOMES = ['approved-next', 'changed-again', 'pending'] as const;

/**
 * One feedback event outcome.
 */
export type FeedbackEventOutcome = (typeof FEEDBACK_EVENT_OUTCOMES)[number];

/**
 * Topics a feedback event carries (`feedback_events.topic`), from the
 * note topics of the `@cutwright/schema` station vocabulary.
 */
export const FEEDBACK_TOPICS = ['cut', 'look', 'captions', 'graphics', 'sound', 'other'] as const;

/**
 * One feedback event topic.
 */
export type FeedbackTopic = (typeof FEEDBACK_TOPICS)[number];

/**
 * Station names accepted by `feedback_events.station`.
 */
export const FEEDBACK_STATIONS = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/**
 * One station a feedback event can belong to.
 */
export type FeedbackStation = (typeof FEEDBACK_STATIONS)[number];

/**
 * One end-exclusive timeline frame range on a feedback event
 * (`feedback_events.range` JSON object `{start, end}`).
 */
export interface FeedbackFrameRange {
  /** First frame of the range, inclusive. */
  start: number;
  /** Frame after the range, exclusive. */
  end: number;
}

/**
 * One leaf change in a spec response diff, mirroring `VersionChange` in
 * the server version history so learning reads one deterministic shape.
 */
export interface FeedbackDiffChange {
  /** Dotted key path such as `captions.overrides.L01`. */
  path: string;
  /** Whether the value appeared, disappeared or changed. */
  kind: 'added' | 'removed' | 'changed';
  /** Earlier value, when present. */
  before?: unknown;
  /** Later value, when present. */
  after?: unknown;
}

/**
 * One stored feedback event: one row of `feedback_events` or one line of
 * `<workspace>/.cutwright/feedback.jsonl`. Null fields are SQL nulls and
 * `responseDiff` is the open `jsonb` response document.
 */
export interface FeedbackEventRow {
  /** Unique event id (UUID). */
  id: string;
  /** Edit the event belongs to, when known. */
  editId: string | null;
  /** Format the event belongs to, when known. */
  formatId: string | null;
  /** Station the event was recorded at, when known. */
  station: FeedbackStation | null;
  /** What kind of feedback this is. */
  kind: FeedbackEventKind;
  /** Author account id of the note or change, when known. */
  authorId: string | null;
  /** Timeline frame range the event points at, when known. */
  range: FeedbackFrameRange | null;
  /** Short topic of the note or change, when known. */
  topic: FeedbackTopic | null;
  /** Note or change text; empty for rows that carry none. */
  text: string;
  /** Structured spec diff or open response detail, when known. */
  responseDiff: Readonly<Record<string, unknown>> | null;
  /** Outcome of the next decision on the station. */
  outcome: FeedbackEventOutcome;
  /** When the event was recorded (ISO 8601). */
  createdAt: string;
}

/**
 * Input for {@link FeedbackEventTable.record}: one station action's
 * feedback row before the table fills id, defaults and timestamp.
 */
export interface RecordFeedbackInput {
  /** Event id override; the table mints one when absent. */
  id?: string | undefined;
  /** Edit the event belongs to. */
  editId: string;
  /** Format the event belongs to, when known. */
  formatId?: string | null | undefined;
  /** Station the event was recorded at. */
  station: FeedbackStation;
  /** What kind of feedback this is. */
  kind: FeedbackEventKind;
  /** Author account id of the note or change. */
  authorId: string;
  /** Timeline frame range the event points at, when known. */
  range?: FeedbackFrameRange | null | undefined;
  /** Short topic of the note or change, when known. */
  topic?: FeedbackTopic | null | undefined;
  /** Note or change text, when any. */
  text?: string | undefined;
  /** Structured spec diff or response detail, when known. */
  responseDiff?: Readonly<Record<string, unknown>> | null | undefined;
  /** Initial outcome; `pending` when absent. */
  outcome?: FeedbackEventOutcome | undefined;
  /** Record time override; the table clock stamps one when absent. */
  createdAt?: string | undefined;
}

/**
 * Input for {@link FeedbackEventTable.attachRevisionResponse}: the spec
 * diff that landed as the response to pending feedback on one station.
 */
export interface RevisionResponseInput {
  /** Edit that owns the station. */
  editId: string;
  /** Station the revision belongs to. */
  station: FeedbackStation;
  /** Version the revision started from. */
  fromVersionId: string;
  /** Version the revision produced. */
  toVersionId: string;
  /** Deterministic leaf changes of the revision. */
  changes: readonly FeedbackDiffChange[];
}

/**
 * A human decision on one station that settles earlier pending feedback
 * (`plan/factory.md` section 3.2). `request-changes` leaves unanswered
 * notes pending for the coming revision; `direct-change` settles only
 * already responded events because the direct change answers the rest;
 * `redo`, `reopen` and `invalidate` settle every pending event.
 */
export type StationDecision =
  'approve' | 'request-changes' | 'direct-change' | 'redo' | 'reopen' | 'invalidate';

/**
 * Input for {@link FeedbackEventTable.settleDecision}: which station
 * received which decision.
 */
export interface StationDecisionInput {
  /** Edit that owns the station. */
  editId: string;
  /** Station the decision was made on. */
  station: FeedbackStation;
  /** The decision that happened. */
  decision: StationDecision;
}

/**
 * One feedback event as accepted by the P9.12 sync route
 * (`POST /api/feedback-events`), after the route's boundary schema and
 * session-author check. `station` and `topic` are free strings on the
 * wire and are normalized to the stored table vocabulary on ingest.
 */
export interface SyncedFeedbackEventInput {
  /** Client event id the sync dedupes on. */
  id: string;
  /** What kind of feedback this is. */
  kind: FeedbackEventKind;
  /** Feedback text; absent on redo/approve is stored as empty. */
  text?: string | undefined;
  /** Edit id or standalone edit folder, when known. */
  editId?: string | undefined;
  /** Format id, when known. */
  formatId?: string | undefined;
  /** Station name as sent on the wire, when known. */
  station?: string | undefined;
  /** Verified session author id. */
  authorId: string;
  /** Frame range as sent on the wire (`end` exclusive). */
  range?: FeedbackFrameRange | undefined;
  /** Free-string topic as sent on the wire. */
  topic?: string | undefined;
  /** Structured response detail, when sent. */
  responseDiff?: Readonly<Record<string, unknown>> | undefined;
  /** Outcome stamp, when sent. */
  outcome?: FeedbackEventOutcome | undefined;
  /** Record time; the table clock stamps one when absent. */
  createdAt?: string | undefined;
}

/**
 * Result of {@link FeedbackEventTable.ingestSynced}: the accepted id and
 * whether this call inserted a new row or found the id already stored.
 */
export interface SyncedIngestResult {
  /** The stored event id. */
  id: string;
  /** True when this call inserted the row; false for a duplicate push. */
  inserted: boolean;
}
