import { NOTE_TOPICS, STATION_NAMES } from '@cutroom/schema';
import { z } from 'zod';

/**
 * The standalone-to-server sync shapes (P9.12, F-66): one JSON object per
 * line of `<workspace>/.cutroom/issues.jsonl` and `feedback.jsonl`
 * (architecture sections 8, 11 and 16). The `id` of each line is the
 * event id the server dedupes on, so a push that dies after the server
 * accepted a batch but before the client marked it resends safely.
 *
 * `pushedAt` exists only in these files: it is the client's receipt
 * stamp, written after the server answered 2xx for the whole batch.
 */

/** Finding code for an unreadable or corrupt sync file (P9.12). */
export const SYNC_FILE_CORRUPT_CODE = 'CR-E9514' as const;

/** Finding code for a sync the server refused or could not be reached (P9.12). */
export const SYNC_SERVER_REJECTED_CODE = 'CR-E9513' as const;

/**
 * Events pushed per batch (task P9.12): a batch is marked `pushedAt` as
 * one unit after every event in it was accepted, so an interrupted push
 * resends at most one batch.
 */
export const SYNC_BATCH_SIZE = 200;

/** Workspace-relative file holding unsent issue events (section 8). */
export const ISSUES_FILE_NAME = 'issues.jsonl';

/** Workspace-relative file holding unsent feedback events (section 8). */
export const FEEDBACK_FILE_NAME = 'feedback.jsonl';

/** Workspace-relative file `sync pull` writes the fetched formats to. */
export const FORMATS_FILE_NAME = 'formats.json';

/** ISO 8601 stamp with offset, as the file lines carry times (section 16). */
const DateTimeSchema = z.iso.datetime({ offset: true });

/** One issue event line (section 16), as written by standalone runs. */
export const IssueSyncEventSchema = z.strictObject({
  /** Event id (UUID); the server dedupes sync pushes on it. */
  id: z.uuid(),
  /** Grouping fingerprint of the failure (section 16), when known. */
  fingerprint: z.string().min(1).max(200).optional(),
  /** Where the event came from. */
  source: z.enum(['run', 'qa', 'judge', 'agent', 'person', 'sync']),
  /** Report kind, for example `crash` or `slow`. */
  kind: z.string().min(1).max(200),
  /** Finding code the event is about, when there is one. */
  code: z.string().min(1).max(200).optional(),
  /** Node kind the event is about, when there is one. */
  nodeKind: z.string().min(1).max(200).optional(),
  /** Edit the event belongs to (edit id), when there is one. */
  edit: z.uuid().optional(),
  /** Run the event belongs to (run id), when there is one. */
  run: z.uuid().optional(),
  /** Frame the event points at, when it is frame-bound. */
  frame: z.number().int().nonnegative().optional(),
  /** What happened, in one or two sentences. */
  text: z.string().min(1).max(5000),
  /** Open data for triage; never a secret. */
  data: z.record(z.string(), z.unknown()).optional(),
  /** When the event happened (ISO 8601). */
  at: DateTimeSchema,
  /** Client receipt stamp, set only after the server accepted the batch. */
  pushedAt: DateTimeSchema.optional(),
});

/** One issue sync event as stored in `issues.jsonl` (section 16). */
export type IssueSyncEvent = z.output<typeof IssueSyncEventSchema>;

/** A frame range on a feedback event: `end` exclusive (section 11). */
export const FeedbackRangeSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .refine((range) => range.end > range.start, { error: 'range end must be after range start' });

/** One feedback event line (section 11), as written in standalone mode. */
export const FeedbackSyncEventSchema = z.strictObject({
  /** Event id (UUID); the server dedupes sync pushes on it. */
  id: z.uuid(),
  /** Edit the feedback is about, when it is edit-bound. */
  editId: z.uuid().optional(),
  /** Format the feedback is about, when it is format-bound. */
  formatId: z.uuid().optional(),
  /** Station the feedback is about, when station-bound. */
  station: z.enum(STATION_NAMES).optional(),
  /** Feedback kind (section 11 `feedback_events.kind`). */
  kind: z.enum(['note', 'direct-change', 'redo', 'approve']),
  /** Author account id, when the writer knows it. */
  authorId: z.uuid().optional(),
  /** Frame range the feedback covers, when range-bound. */
  range: FeedbackRangeSchema.optional(),
  /** Note topic (section 11 `feedback_events.topic`). */
  topic: z.enum(NOTE_TOPICS).optional(),
  /** The feedback text itself. */
  text: z.string().max(5000),
  /** Structured response diff for direct changes, when there is one. */
  responseDiff: z.record(z.string(), z.unknown()).optional(),
  /** Learning outcome stamp (section 11 `feedback_events.outcome`). */
  outcome: z.enum(['approved-next', 'changed-again', 'pending']).optional(),
  /** When the feedback was recorded (ISO 8601). */
  createdAt: DateTimeSchema.optional(),
  /** Client receipt stamp, set only after the server accepted the batch. */
  pushedAt: DateTimeSchema.optional(),
});

/** One feedback sync event as stored in `feedback.jsonl` (section 11). */
export type FeedbackSyncEvent = z.output<typeof FeedbackSyncEventSchema>;

/**
 * One format row as `sync pull` fetches it: the list-facing fields of
 * the section 12 `GET /api/formats` result (`formats.list`, P9.13's
 * handler). The pull writes these rows read-only; format versions ride
 * the same endpoint family when P9.13 lands.
 */
export const PulledFormatSchema = z.strictObject({
  /** Format id (UUID). */
  id: z.uuid(),
  /** Owning workspace id (UUID). */
  workspaceId: z.uuid(),
  /** Owning creator id (UUID). */
  creatorId: z.uuid(),
  /** Format kind (section 11 `formats.kind`). */
  kind: z.enum(['reel', 'story', 'youtube']),
  /** Current version id, null until the first version is published. */
  currentVersionId: z.uuid().nullable(),
});

/** One format row fetched by `sync pull`. */
export type PulledFormat = z.output<typeof PulledFormatSchema>;
