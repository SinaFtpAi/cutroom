import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { CutwrightError, finding } from '@cutwright/core';

import { JsonFileStore } from '../local/json-file.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { SYNC_EVENT_CONFLICT_CODE } from './store.js';
import type {
  InsertFeedbackEventInput,
  InsertIssueEventInput,
  StoredFeedbackEvent,
  StoredIssueEvent,
  SyncEventStore,
} from './store.js';

/** One half-open frame range stored on a feedback event. */
const EventRangeSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

/** Serialized issue event schema. */
const StoredIssueEventSchema = z.strictObject({
  id: z.string().min(1),
  fingerprint: z.string().optional(),
  source: z.enum(['run', 'qa', 'judge', 'agent', 'person', 'sync']),
  kind: z.string().min(1),
  code: z.string().optional(),
  nodeKind: z.string().optional(),
  editId: z.string().optional(),
  runId: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  text: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
  at: z.string().min(1),
  authorId: z.string().min(1),
});

/** Serialized feedback event schema. */
const StoredFeedbackEventSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['note', 'direct-change', 'redo', 'approve']),
  text: z.string(),
  editId: z.string().optional(),
  formatId: z.string().optional(),
  station: z.string().optional(),
  authorId: z.string().min(1),
  claimedAuthorId: z.string().optional(),
  range: EventRangeSchema.optional(),
  topic: z.string().optional(),
  responseDiff: z.record(z.string(), z.unknown()).optional(),
  outcome: z.enum(['approved-next', 'changed-again', 'pending']).optional(),
  createdAt: z.string().min(1),
});

/** Complete on-disk sync event store state. */
interface SyncEventFileState {
  issues: StoredIssueEvent[];
  feedback: StoredFeedbackEvent[];
}

/** Boundary schema validating both event collections. */
const SyncEventFileStateSchema = z.strictObject({
  issues: z.array(StoredIssueEventSchema),
  feedback: z.array(StoredFeedbackEventSchema),
}) as unknown as z.ZodType<SyncEventFileState>;

/**
 * Empty sync-event state a missing file reads as.
 *
 * @returns Fresh empty collections.
 */
function emptySyncEventState(): SyncEventFileState {
  return { issues: [], feedback: [] };
}

/**
 * Builds the error for an unreadable or invalid sync event file.
 *
 * @param filePath - Data file path.
 * @param detail - What failed.
 * @param cause - Underlying parse or validation error.
 * @returns The CutwrightError.
 */
function syncFileError(filePath: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(EXPORT_IO_CODE, {
    message: `The local store data file at ${filePath} ${detail}.`,
    hint: `Fix or remove the data file at ${filePath}, then restart cutwright serve.`,
    data: { filePath },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Reads the file synchronously once at startup so the synchronous
 * listing methods of {@link SyncEventStore} have a snapshot to return.
 *
 * @param filePath - Data file path.
 * @returns The parsed initial state.
 */
function loadSyncSnapshot(filePath: string): SyncEventFileState {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'ENOENT'
    ) {
      return emptySyncEventState();
    }
    throw syncFileError(filePath, 'could not be read', error);
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch (error) {
    throw syncFileError(filePath, 'is not valid JSON', error);
  }
  const parsed = SyncEventFileStateSchema.safeParse(json);
  if (!parsed.success) {
    throw syncFileError(filePath, 'has an invalid shape', parsed.error);
  }
  return parsed.data;
}

/**
 * JSON-file {@link SyncEventStore} for local mode: issue and feedback
 * events accepted over the sync routes persist under `.cutwright/local/`
 * with the same per-event idempotence and author-conflict rules as the
 * in-memory store. A synchronous snapshot keeps the interface's list
 * methods answering directly.
 */
export class FileSyncEventStore implements SyncEventStore {
  /** Validated whole-file state behind the queue. */
  readonly #file: JsonFileStore<SyncEventFileState>;

  /** Latest state, kept in step with the file after each mutation. */
  #snapshot: SyncEventFileState;

  /** Clock for events that arrive without their own stamp. */
  readonly #now: () => Date;

  /**
   * @param filePath - JSON file to read and rewrite.
   * @param now - Clock for server stamps; defaults to the wall clock.
   */
  constructor(filePath: string, now: () => Date = () => new Date()) {
    this.#file = new JsonFileStore({
      filePath,
      schema: SyncEventFileStateSchema,
      empty: emptySyncEventState,
    });
    this.#snapshot = loadSyncSnapshot(this.#file.filePath);
    this.#now = now;
  }

  /** Stores one issue event unless its client id is already stored. */
  async insertIssueEvent(input: InsertIssueEventInput): Promise<string> {
    return await this.#file.update((state) => {
      this.#snapshot = state;
      const existing =
        input.id === undefined ? undefined : state.issues.find((event) => event.id === input.id);
      if (existing !== undefined) {
        if (existing.authorId !== input.authorId) {
          throw new CutwrightError(
            finding(SYNC_EVENT_CONFLICT_CODE, {
              message: `Issue event ${existing.id} was already sent by another author.`,
              data: { id: existing.id },
            }),
          );
        }
        return existing.id;
      }
      const { id: clientId, at, ...rest } = input;
      const id = clientId ?? randomUUID();
      state.issues.push({ ...rest, id, at: at ?? this.#now().toISOString() });
      return id;
    });
  }

  /** Stores one feedback event unless its client id is already stored. */
  async insertFeedbackEvent(input: InsertFeedbackEventInput): Promise<string> {
    return await this.#file.update((state) => {
      this.#snapshot = state;
      const existing =
        input.id === undefined ? undefined : state.feedback.find((event) => event.id === input.id);
      if (existing !== undefined) {
        if (existing.authorId !== input.sessionAuthorId) {
          throw new CutwrightError(
            finding(SYNC_EVENT_CONFLICT_CODE, {
              message: `Feedback event ${existing.id} was already sent by another author.`,
              data: { id: existing.id },
            }),
          );
        }
        return existing.id;
      }
      const { id: clientId, sessionAuthorId, claimedAuthorId, createdAt, text, ...rest } = input;
      const id = clientId ?? randomUUID();
      state.feedback.push({
        ...rest,
        text: text ?? '',
        id,
        authorId: sessionAuthorId,
        ...(claimedAuthorId !== undefined ? { claimedAuthorId } : {}),
        createdAt: createdAt ?? this.#now().toISOString(),
      });
      return id;
    });
  }

  /** Lists stored issue events in acceptance order. */
  listIssueEvents(): readonly StoredIssueEvent[] {
    return [...this.#snapshot.issues];
  }

  /** Lists stored feedback events in acceptance order. */
  listFeedbackEvents(): readonly StoredFeedbackEvent[] {
    return [...this.#snapshot.feedback];
  }
}
