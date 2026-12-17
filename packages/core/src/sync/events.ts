import { z } from 'zod';

/**
 * The standalone-to-server sync shapes (P9.12, F-66): one JSON object per
 * line of `<workspace>/.cutwright/issues.jsonl` and `feedback.jsonl`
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

/**
 * Whether a value is a UUID: only UUID `edit`/`run` values may ride the
 * wire fields, because standalone writers also record edit folder paths
 * and run references that are not UUIDs (audit B2).
 *
 * @param value - The candidate value.
 * @returns True when the value is a UUID string.
 */
function isUuidValue(value: unknown): boolean {
  return typeof value === 'string' && z.uuid().safeParse(value).success;
}

/**
 * Normalizes one raw issue line to the wire shape before validation: a
 * non-UUID `edit` (an edit folder path from `cutwright report --edit`) or
 * `run` moves into `data.editPath` / `data.runRef` and leaves the wire
 * field absent, so one such line cannot poison the whole file. UUID
 * values pass through unchanged, as do existing sync-shaped fixtures.
 *
 * @param input - The raw parsed JSON line.
 * @returns The normalized candidate for the strict schema.
 */
function normalizeIssueSyncInput(input: unknown): unknown {
  if (typeof input !== 'object' || input === null) {
    return input;
  }
  const record: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  const data: Record<string, unknown> =
    typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
      ? { ...(record.data as Record<string, unknown>) }
      : {};
  let dataChanged = false;
  if (record.edit !== undefined && !isUuidValue(record.edit)) {
    data.editPath ??= record.edit;
    delete record.edit;
    dataChanged = true;
  }
  if (record.run !== undefined && !isUuidValue(record.run)) {
    data.runRef ??= record.run;
    delete record.run;
    dataChanged = true;
  }
  if (dataChanged) {
    record.data = data;
  }
  return record;
}

/**
 * Normalizes one raw feedback line to the wire shape before validation
 * (audit B1): the standalone `FeedbackEventSchema` writes `edit` and
 * `at`, a `{startFrame, endFrame}` range and a free-string `topic`,
 * while the wire carries `editId`, `createdAt` and `{start, end}`. A
 * range missing one end has no complete wire form and is dropped from
 * the wire event (the file rewrite in `push.ts` preserves the raw
 * line, so nothing is lost on disk). Sync-shaped lines pass through.
 *
 * @param input - The raw parsed JSON line.
 * @returns The normalized candidate for the strict schema.
 */
function normalizeFeedbackSyncInput(input: unknown): unknown {
  if (typeof input !== 'object' || input === null) {
    return input;
  }
  const record: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  if (record.edit !== undefined && record.editId === undefined) {
    record.editId = record.edit;
  }
  delete record.edit;
  if (record.at !== undefined && record.createdAt === undefined) {
    record.createdAt = record.at;
  }
  delete record.at;
  const range = record.range;
  if (typeof range === 'object' && range !== null && !Array.isArray(range)) {
    const rangeRecord = range as Record<string, unknown>;
    const standaloneShape = 'startFrame' in rangeRecord || 'endFrame' in rangeRecord;
    const start = rangeRecord.start ?? rangeRecord.startFrame;
    const end = rangeRecord.end ?? rangeRecord.endFrame;
    const emptyStandaloneRange =
      standaloneShape && typeof start === 'number' && typeof end === 'number' && end <= start;
    if (start === undefined || end === undefined || emptyStandaloneRange) {
      // A one-sided or empty range has no wire form (the wire requires
      // start < end); the raw line on disk keeps it untouched.
      delete record.range;
    } else {
      record.range = { start, end };
    }
  }
  return record;
}

/** One issue event line (section 16), as written by standalone runs. */
export const IssueSyncEventSchema = z.preprocess(
  normalizeIssueSyncInput,
  z.strictObject({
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
  }),
);

/** One issue sync event as stored in `issues.jsonl` (section 16). */
export type IssueSyncEvent = z.output<typeof IssueSyncEventSchema>;

/** A frame range on a feedback event: `end` exclusive (section 11). */
export const FeedbackRangeSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .refine((range) => range.end > range.start, { error: 'range end must be after range start' });

/**
 * One feedback event line (section 11), as written in standalone mode.
 * The schema accepts both the standalone `FeedbackEventSchema` lines
 * (`edit`, `at`, `{startFrame, endFrame}` range, a free-string topic,
 * optional text) and the older sync-shaped lines (`editId`,
 * `createdAt`, `{start, end}`): preprocessing normalizes to the wire
 * shape, so real `feedback.jsonl` lines push instead of failing with
 * CR-E9514 (audit B1).
 */
export const FeedbackSyncEventSchema = z.preprocess(
  normalizeFeedbackSyncInput,
  z.strictObject({
    /** Event id (UUID); the server dedupes sync pushes on it. */
    id: z.uuid(),
    /**
     * Edit the feedback is about, when edit-bound: an edit id or, from a
     * standalone line, the edit folder it was recorded against.
     */
    editId: z.string().min(1).max(1000).optional(),
    /** Format the feedback is about, when format-bound. */
    formatId: z.string().min(1).max(200).optional(),
    /** Station the feedback is about, when station-bound (a free name). */
    station: z.string().min(1).max(200).optional(),
    /** Feedback kind (section 11 `feedback_events.kind`). */
    kind: z.enum(['note', 'direct-change', 'redo', 'approve']),
    /** Author account id, when the writer knows it. */
    authorId: z.string().min(1).max(200).optional(),
    /** Frame range the feedback covers, when range-bound. */
    range: FeedbackRangeSchema.optional(),
    /** Note topic, when known: a free string, not an enum (audit B1). */
    topic: z.string().min(1).max(200).optional(),
    /**
     * The feedback text itself. Required for a `note` by the standalone
     * schema; a `redo` or `approve` line legitimately carries none.
     */
    text: z.string().max(5000).optional(),
    /** Structured response diff for direct changes, when there is one. */
    responseDiff: z.record(z.string(), z.unknown()).optional(),
    /** Learning outcome stamp (section 11 `feedback_events.outcome`). */
    outcome: z.enum(['approved-next', 'changed-again', 'pending']).optional(),
    /** When the feedback was recorded (ISO 8601). */
    createdAt: DateTimeSchema.optional(),
    /** Client receipt stamp, set only after the server accepted the batch. */
    pushedAt: DateTimeSchema.optional(),
  }),
);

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
