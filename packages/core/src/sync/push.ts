import { mkdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from '../findings.js';
import { FileLocks } from '../locks.js';
import type { LockHandle } from '../locks.js';

import {
  FEEDBACK_FILE_NAME,
  FORMATS_FILE_NAME,
  FeedbackSyncEventSchema,
  ISSUES_FILE_NAME,
  IssueSyncEventSchema,
  PulledFormatSchema,
  SYNC_BATCH_SIZE,
  SYNC_FILE_CORRUPT_CODE,
  SYNC_SERVER_REJECTED_CODE,
} from './events.js';
import type { FeedbackSyncEvent, IssueSyncEvent, PulledFormat } from './events.js';

/**
 * The network side of a sync, injected so the file and batching logic
 * stays testable without a server (and the CLI owns the real `fetch`).
 * Each `post*` resolves only on a 2xx answer; rejecting means the event
 * was not accepted and its batch stays unmarked.
 */
export interface SyncTransport {
  /**
   * Posts one issue event to the server (`POST /api/issue-events`).
   *
   * @param event - The event line being pushed, `pushedAt` still absent.
   * @param signal - Abort signal for the push run.
   */
  postIssueEvent(event: IssueSyncEvent, signal?: AbortSignal): Promise<void>;
  /**
   * Posts one feedback event to the server (`POST /api/feedback-events`).
   *
   * @param event - The event line being pushed, `pushedAt` still absent.
   * @param signal - Abort signal for the push run.
   */
  postFeedbackEvent(event: FeedbackSyncEvent, signal?: AbortSignal): Promise<void>;
  /**
   * Fetches the format list for `sync pull` (`GET /api/formats`).
   *
   * @param signal - Abort signal for the pull run.
   * @returns The unvalidated envelope result payload.
   */
  listFormats(signal?: AbortSignal): Promise<unknown>;
}

/** Options for {@link pushSyncEvents}. */
export interface SyncPushOptions {
  /** Workspace folder holding `.cutwright/issues.jsonl` and `feedback.jsonl`. */
  workspaceDir: string;
  /** Network side of the push; resolves only on a 2xx answer. */
  transport: SyncTransport;
  /** Events per batch before marking. Default {@link SYNC_BATCH_SIZE} (200). */
  batchSize?: number;
  /** Clock for the `pushedAt` stamps; defaults to the wall clock. */
  now?: () => Date;
  /** Aborted to stop between posts; marked batches stay marked. */
  signal?: AbortSignal;
}

/** What one push run sent, by file. */
export interface SyncPushReport {
  /** Issue events accepted and marked by this run. */
  issuesPushed: number;
  /** Feedback events accepted and marked by this run. */
  feedbackPushed: number;
  /** Batches acknowledged (and therefore marked) across both files. */
  batches: number;
}

/** Options for {@link pullSyncFormats}. */
export interface SyncPullOptions {
  /** Workspace folder receiving `.cutwright/formats.json`. */
  workspaceDir: string;
  /** Network side of the pull. */
  transport: SyncTransport;
  /** Aborted to stop before writing anything. */
  signal?: AbortSignal;
}

/** What one pull run wrote. */
export interface SyncPullReport {
  /** Formats written to the read-only pull file. */
  formatsWritten: number;
  /** File name written, relative to the workspace `.cutwright` folder. */
  fileName: typeof FORMATS_FILE_NAME;
}

/** The workspace `.cutwright` folder path for one sync file. */
function syncFilePath(workspaceDir: string, fileName: string): string {
  return join(workspaceDir, '.cutwright', fileName);
}

/**
 * Builds the corrupt-sync-file error for one bad line (CR-E9514), naming
 * the file and line so the user can fix exactly that line (C4).
 *
 * @param filePath - The sync file that failed to parse.
 * @param lineNumber - 1-based line number of the bad line.
 * @param detail - Why the line was refused (parse or schema message).
 * @returns The error to throw.
 */
function corruptSyncFileError(
  filePath: string,
  lineNumber: number,
  detail: string,
): CutwrightError {
  return new CutwrightError(
    finding(SYNC_FILE_CORRUPT_CODE, {
      message: `The sync file at ${filePath} line ${String(lineNumber)} is not a valid event: ${detail}`,
      location: { file: filePath, line: lineNumber },
    }),
  );
}

/**
 * Builds the server-refused error (CR-E9513) for a failed post or pull.
 * The underlying transport error text is kept in the message: fetch
 * failures name the address and status, never any credential.
 *
 * @param action - What was being sent, for example `issue events`.
 * @param error - The thrown transport error.
 * @returns The error to throw.
 */
function serverRejectedError(action: string, error: unknown): CutwrightError {
  if (error instanceof CutwrightError && error.finding.code === SYNC_SERVER_REJECTED_CODE) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new CutwrightError(
    finding(SYNC_SERVER_REJECTED_CODE, {
      message: `The server did not accept the ${action}: ${detail}`,
      data: { action },
    }),
  );
}

/**
 * Reads and validates every line of one sync file. A missing file is an
 * empty list (a workspace that never recorded events has nothing to
 * push); a malformed line fails the whole push before any post, so one
 * bad line can never be silently skipped while its neighbours are sent.
 *
 * @param filePath - Absolute path of the JSONL sync file.
 * @param schema - Boundary schema for one event line.
 * @returns The parsed events in file order.
 * @throws {CutwrightError} CR-E9514 on the first malformed line.
 */
async function readSyncEvents<EventType>(
  filePath: string,
  schema: z.ZodType<EventType>,
): Promise<{ events: EventType[]; rawById: Map<string, Record<string, unknown>> }> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], rawById: new Map() };
    }
    throw new CutwrightError(
      finding(SYNC_FILE_CORRUPT_CODE, {
        message: `The sync file at ${filePath} could not be read.`,
        location: { file: filePath },
      }),
    );
  }
  const events: EventType[] = [];
  // Raw lines by event id: normalization for the wire must not rewrite
  // the file in wire shape, or the standalone stores (which read the
  // original `edit`/`at` fields) would reject their own file after a
  // push. The rewrite in `writeSyncEvents` replays these raw lines and
  // changes only `pushedAt`.
  const rawById = new Map<string, Record<string, unknown>>();
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      continue;
    }
    const lineNumber = index + 1;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw corruptSyncFileError(filePath, lineNumber, detail);
    }
    const parsed = schema.safeParse(parsedJson);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => [...issue.path.map(String), issue.message].join(' '))
        .join('; ');
      throw corruptSyncFileError(filePath, lineNumber, detail);
    }
    events.push(parsed.data);
    if (
      typeof parsedJson === 'object' &&
      parsedJson !== null &&
      typeof (parsedJson as Record<string, unknown>).id === 'string'
    ) {
      rawById.set((parsedJson as Record<string, unknown>).id as string, {
        ...(parsedJson as Record<string, unknown>),
      });
    }
  }
  return { events, rawById };
}

/**
 * Serializes one event for the rewrite: the raw line it was read from
 * with only `pushedAt` updated, so a normalized wire event never
 * overwrites the standalone shape on disk (audit B1/B2). Events with
 * no raw line (minted by this process) serialize as themselves.
 *
 * @param event - The normalized event, carrying any new `pushedAt`.
 * @param rawById - Raw lines by event id from the latest read.
 * @returns The JSON value to write.
 */
function serializeSyncEvent(
  event: MarkableEvent,
  rawById: ReadonlyMap<string, Record<string, unknown>>,
): unknown {
  const rawLine = rawById.get(event.id);
  if (rawLine === undefined) {
    return event;
  }
  const line: Record<string, unknown> = { ...rawLine };
  if (event.pushedAt === undefined) {
    delete line.pushedAt;
  } else {
    line.pushedAt = event.pushedAt;
  }
  return line;
}

/**
 * Merges the events currently on disk with the push snapshot `known`.
 * A report or picks writer can append a line while a post is in flight,
 * after the snapshot was read: rewriting the snapshot alone would erase
 * that line and it would never be sent. On-disk order wins (appenders
 * only add at the end, so appended lines keep their place), `pushedAt`
 * stamps already handed out by this push are applied to the on-disk
 * copies by event id, and snapshot lines missing from disk are appended
 * in snapshot order so nothing this push read is ever dropped.
 *
 * @param onDisk - Events re-read from the sync file just before rename.
 * @param known - Events this push knows about, with their stamps.
 * @returns The merged event list to write, in file order.
 */
function mergeAppendedEvents<EventType extends MarkableEvent>(
  onDisk: readonly EventType[],
  known: readonly EventType[],
): EventType[] {
  const knownById = new Map(known.map((event) => [event.id, event]));
  const merged = onDisk.map((event) => {
    const snapshot = knownById.get(event.id);
    if (snapshot?.pushedAt !== undefined) {
      event.pushedAt = snapshot.pushedAt;
    }
    return event;
  });
  const onDiskIds = new Set(onDisk.map((event) => event.id));
  for (const event of known) {
    if (!onDiskIds.has(event.id)) {
      merged.push(event);
    }
  }
  return merged;
}

/**
 * Whether two event lists hold the same ids in the same order with the
 * same `pushedAt` stamps. Content beyond id and stamp is not compared:
 * an appending writer never edits an existing line, so a difference in
 * ids or stamps is exactly the signal that the temp file is stale.
 *
 * @param left - First event list.
 * @param right - Second event list.
 * @returns True when ids and stamps match position for position.
 */
function hasSameIdsAndStamps<EventType extends MarkableEvent>(
  left: readonly EventType[],
  right: readonly EventType[],
): boolean {
  const signature = (events: readonly EventType[]): string =>
    JSON.stringify(events.map((event) => [event.id, event.pushedAt ?? null]));
  return signature(left) === signature(right);
}

/**
 * Writes event lines to the temp path that a later rename moves over
 * the destination. Split from the rename so the caller can re-read the
 * destination and merge appended lines before that rename lands.
 *
 * @param temporaryPath - Temp file path next to the destination.
 * @param events - Event lines to write, in file order.
 */
async function writeSyncTempFile(temporaryPath: string, events: readonly unknown[]): Promise<void> {
  const text = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(temporaryPath, text, 'utf8');
}

/**
 * Rewrites one sync file with every event (pushed and unsent) through a
 * temp file renamed over the destination, so a kill mid-write leaves
 * either the old file or the new one, never a truncated JSONL (the
 * run-state pattern of `saveRunState`). The destination is re-read after
 * the temp file is written and merged with the snapshot
 * ({@link mergeAppendedEvents}) before the rename: a line appended by
 * another writer while a post was in flight therefore survives the
 * rewrite unmarked instead of being overwritten unsent.
 *
 * @param filePath - Destination sync file.
 * @param events - Every event line the push read, with batch stamps set.
 * @param schema - Boundary schema for one event line, for the re-read.
 * @throws {CutwrightError} CR-E9514 when the rewrite cannot be written, or
 *   when the re-read finds a corrupt line (its own CR-E9514 detail wins).
 */
async function writeSyncEvents<EventType extends MarkableEvent>(
  filePath: string,
  events: readonly EventType[],
  schema: z.ZodType<EventType>,
  rawById: ReadonlyMap<string, Record<string, unknown>>,
  lockPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const temporaryPath = `${filePath}.tmp`;
  let lockHandle: LockHandle | undefined;
  try {
    // Audit M2: hold the same store lock the appenders use
    // (`.cutwright/issues.lock` / `feedback.lock` through `FileLocks`)
    // around the re-read, merge and rename. Without it an append that
    // lands after the re-read but before the rename is overwritten by
    // the rename and its line is lost unsent. The lock is taken only
    // here, never during a post, so a transport that appends through
    // a store cannot deadlock against this rewrite.
    const locks = new FileLocks({ heavyLockPath: lockPath });
    lockHandle = await locks.acquireHeavy(signal ?? new AbortController().signal);
    await mkdir(dirname(filePath), { recursive: true });
    let eventsToWrite: EventType[] = [...events];
    let rawByIdToWrite = new Map(rawById);
    let tempIsCurrent = false;
    // A few re-reads at most: each pass rewrites the temp file from the
    // merged list, so an active appender converges instead of looping
    // this push forever. The rename follows the last check immediately.
    for (let attempt = 0; attempt < 3 && !tempIsCurrent; attempt += 1) {
      await writeSyncTempFile(
        temporaryPath,
        eventsToWrite.map((event) => serializeSyncEvent(event, rawByIdToWrite)),
      );
      const onDiskRead = await readSyncEvents<EventType>(filePath, schema);
      const merged = mergeAppendedEvents(onDiskRead.events, eventsToWrite);
      // Prefer the freshest raw line per event (an appended line exists
      // only in the re-read); snapshot raw lines stay as fallback.
      const mergedRawById = new Map<string, Record<string, unknown>>();
      for (const event of merged) {
        const rawLine = onDiskRead.rawById.get(event.id) ?? rawByIdToWrite.get(event.id);
        if (rawLine !== undefined) {
          mergedRawById.set(event.id, rawLine);
        }
      }
      rawByIdToWrite = mergedRawById;
      if (hasSameIdsAndStamps(merged, eventsToWrite)) {
        tempIsCurrent = true;
      } else {
        eventsToWrite = merged;
      }
    }
    if (!tempIsCurrent) {
      await writeSyncTempFile(
        temporaryPath,
        eventsToWrite.map((event) => serializeSyncEvent(event, rawByIdToWrite)),
      );
    }
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    // A corrupt re-read already carries CR-E9514 with its line detail;
    // keep it instead of masking it as a generic rewrite failure.
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
      finding(SYNC_FILE_CORRUPT_CODE, {
        message: `The sync file at ${filePath} could not be rewritten after pushing.`,
        location: { file: filePath },
      }),
    );
  } finally {
    await lockHandle?.release().catch(() => undefined);
  }
}

/** One event ready to mark: the sync shapes all carry an id and a stamp. */
interface MarkableEvent {
  /** Event id the server dedupes on; the merge key for appended lines. */
  id: string;
  /**
   * Receipt stamp set by the push after the server accepted the batch.
   * The `| undefined` is explicit so the parsed zod outputs (which carry
   * it) satisfy this shape under `exactOptionalPropertyTypes`.
   */
  pushedAt?: string | undefined;
}

/**
 * Posts the unsent events of one file in batches, marking each batch
 * `pushedAt` on disk only after every post in it resolved (2xx). A
 * failed post stops the run with earlier batches already persisted, so
 * the next push resends only from the unacknowledged batch onward; the
 * server dedupes the overlap by event id.
 *
 * @param args - File path, parsed events, its schema, batch size, poster
 *   and clock.
 * @returns How many events this call marked and how many batches it closed.
 * @throws {CutwrightError} CR-E9513 on the first refused or aborted post.
 */
async function pushBatches<EventType extends MarkableEvent>(args: {
  filePath: string;
  lockPath: string;
  events: EventType[];
  rawById: ReadonlyMap<string, Record<string, unknown>>;
  schema: z.ZodType<EventType>;
  action: string;
  batchSize: number;
  nowIso: string;
  signal?: AbortSignal;
  post: (event: EventType) => Promise<void>;
}): Promise<{ pushed: number; batches: number }> {
  const unsent = args.events.filter((event) => event.pushedAt === undefined);
  let pushed = 0;
  let batches = 0;
  for (let start = 0; start < unsent.length; start += args.batchSize) {
    const batch = unsent.slice(start, start + args.batchSize);
    for (const event of batch) {
      if (args.signal?.aborted === true) {
        throw serverRejectedError(args.action, new Error('push interrupted'));
      }
      try {
        await args.post(event);
      } catch (error) {
        throw serverRejectedError(args.action, error);
      }
    }
    // The whole batch was accepted: stamp it and persist before moving
    // on, so an interruption from here resends at most the next batch.
    for (const event of batch) {
      event.pushedAt = args.nowIso;
    }
    await writeSyncEvents(
      args.filePath,
      args.events,
      args.schema,
      args.rawById,
      args.lockPath,
      args.signal,
    );
    pushed += batch.length;
    batches += 1;
  }
  return { pushed, batches };
}

/**
 * Pushes every unsent issue and feedback event of a workspace to the
 * server, in batches of {@link SYNC_BATCH_SIZE} (task P9.12): issues
 * first, then feedback, each batch marked `pushedAt` only after the
 * server answered 2xx for every event in it. A second push with
 * nothing new sends nothing.
 *
 * @param options - Workspace, transport, batch size, clock and signal.
 * @returns What this run pushed, by file.
 * @throws {CutwrightError} CR-E9514 on a corrupt sync file, CR-E9513 when
 *   the server refuses a batch (already-marked batches stay marked).
 */
export async function pushSyncEvents(options: SyncPushOptions): Promise<SyncPushReport> {
  const batchSize = options.batchSize ?? SYNC_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new CutwrightError(
      finding(SYNC_SERVER_REJECTED_CODE, {
        message: `Sync batch size must be a positive whole number; got ${String(batchSize)}.`,
      }),
    );
  }
  const nowIso = (options.now ?? ((): Date => new Date()))().toISOString();
  const signalPart = options.signal !== undefined ? { signal: options.signal } : {};

  const issuesPath = syncFilePath(options.workspaceDir, ISSUES_FILE_NAME);
  const issuesRead = await readSyncEvents<IssueSyncEvent>(issuesPath, IssueSyncEventSchema);
  const issuesResult = await pushBatches<IssueSyncEvent>({
    filePath: issuesPath,
    lockPath: syncFilePath(options.workspaceDir, 'issues.lock'),
    events: issuesRead.events,
    rawById: issuesRead.rawById,
    schema: IssueSyncEventSchema,
    action: 'issue events',
    batchSize,
    nowIso,
    ...signalPart,
    post: (event) => options.transport.postIssueEvent(event, options.signal),
  });

  const feedbackPath = syncFilePath(options.workspaceDir, FEEDBACK_FILE_NAME);
  const feedbackRead = await readSyncEvents<FeedbackSyncEvent>(
    feedbackPath,
    FeedbackSyncEventSchema,
  );
  const feedbackResult = await pushBatches<FeedbackSyncEvent>({
    filePath: feedbackPath,
    lockPath: syncFilePath(options.workspaceDir, 'feedback.lock'),
    events: feedbackRead.events,
    rawById: feedbackRead.rawById,
    schema: FeedbackSyncEventSchema,
    action: 'feedback events',
    batchSize,
    nowIso,
    ...signalPart,
    post: (event) => options.transport.postFeedbackEvent(event, options.signal),
  });

  return {
    issuesPushed: issuesResult.pushed,
    feedbackPushed: feedbackResult.pushed,
    batches: issuesResult.batches + feedbackResult.batches,
  };
}

/**
 * Pulls the server's format list into the workspace as a read-only file
 * (`.cutwright/formats.json`, mode 0444): `sync pull` is the explicit,
 * asked-for fetch of formats, and the local copy is a reference the
 * standalone commands read but never edit through this path. The write
 * is temp-file-plus-rename like the push marking, and a repeated pull
 * replaces the previous read-only file.
 *
 * @param options - Workspace, transport and signal.
 * @returns How many formats were written.
 * @throws {CutwrightError} CR-E9513 when the server refuses or the payload
 *   does not match the format-list shape, CR-E9514 when the local file
 *   cannot be written.
 */
export async function pullSyncFormats(options: SyncPullOptions): Promise<SyncPullReport> {
  if (options.signal?.aborted === true) {
    throw serverRejectedError('formats', new Error('pull interrupted'));
  }
  let payload: unknown;
  try {
    payload = await options.transport.listFormats(options.signal);
  } catch (error) {
    throw serverRejectedError('formats', error);
  }
  const parsed = z.array(PulledFormatSchema).safeParse(payload);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => [...issue.path.map(String), issue.message].join(' '))
      .join('; ');
    throw serverRejectedError('formats', new Error(`malformed format list: ${detail}`));
  }
  const formats: PulledFormat[] = parsed.data;
  const formatsPath = syncFilePath(options.workspaceDir, FORMATS_FILE_NAME);
  const temporaryPath = `${formatsPath}.tmp`;
  try {
    await mkdir(dirname(formatsPath), { recursive: true });
    await writeFile(temporaryPath, `${JSON.stringify(formats, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, formatsPath);
    // Read-only after the rename lands: the pull copy is a reference,
    // and the next pull replaces it by rename rather than by editing.
    await chmod(formatsPath, 0o444);
  } catch {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new CutwrightError(
      finding(SYNC_FILE_CORRUPT_CODE, {
        message: `The pulled formats file at ${formatsPath} could not be written.`,
        location: { file: formatsPath },
      }),
    );
  }
  return { formatsWritten: formats.length, fileName: FORMATS_FILE_NAME };
}
