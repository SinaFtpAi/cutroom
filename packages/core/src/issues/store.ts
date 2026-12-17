import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { IssueEventSchema } from '@cutwright/schema';
import type { IssueEvent } from '@cutwright/schema';

import { writeAllToFileHandle } from '../cache.js';
import { CutwrightError, finding, stripUndefinedValues } from '../findings.js';
import { FileLocks } from '../locks.js';
import type { LockHandle } from '../locks.js';
import { ISSUES_ARGUMENT_CODE } from './events.js';

/**
 * Finding code for an issues file line that cannot be understood:
 * invalid JSON, or a JSON value the section 16 schema refuses (task
 * P7.09, `E47xx` range).
 */
export const ISSUES_CORRUPT_CODE = 'CR-E4701' as const;

/**
 * Finding code for an issues store filesystem operation that failed,
 * including an aborted append or read (task P7.09, `E47xx` range).
 */
export const ISSUES_IO_CODE = 'CR-E4702' as const;

/**
 * Options for the store's long operations: an append or read checks
 * the signal while it waits for the lock or reads the file.
 */
export interface IssueStoreOptions {
  /** Aborts the operation; the store then raises CR-E4702. */
  signal?: AbortSignal;
}

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Tests whether a failure is a missing file, the one outcome reads
 * treat as an empty store instead of an error.
 *
 * @param error - The caught error.
 * @returns True when the error reports `ENOENT`.
 */
function isMissingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'ENOENT';
}

/**
 * Builds the CR-E4701 error for one unreadable issues line.
 *
 * @param message - What is wrong with the line, in plain words.
 * @param data - Machine-readable detail (file, line number).
 * @param cause - Underlying parse failure, when there is one.
 * @returns The error to throw.
 */
function issuesCorruptError(
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(ISSUES_CORRUPT_CODE, { message, data }), options);
}

/**
 * Builds the CR-E4702 error for a failed store filesystem operation.
 *
 * @param message - What the store was trying to do, in plain words.
 * @param cause - The underlying failure.
 * @returns The error to throw.
 */
function issuesIoError(message: string, cause: unknown): CutwrightError {
  if (cause instanceof CutwrightError) {
    return cause;
  }
  return new CutwrightError(finding(ISSUES_IO_CODE, { message }), { cause });
}

/**
 * Append-only issue event store at `<workspace>/.cutwright/issues.jsonl`
 * (task P7.09 step 3): one JSON event per line, appended under a
 * flock on the persistent `issues.lock` inode through the shared
 * {@link FileLocks} protocol, so concurrent appends from several
 * processes serialize and no line is ever interleaved or lost. The
 * whole line (plus its newline) is written while the lock is held
 * and synced before the lock releases, so a reader only ever sees
 * whole lines. The lock file is created once and never unlinked, so
 * every contender always flocks the same inode.
 *
 * Reads treat a missing file as an empty store; a line that cannot
 * be parsed or validated is corruption (CR-E4701 naming the line),
 * never silently skipped, because a torn or foreign line means the
 * record is damaged and the user should know.
 */
export class IssueStore {
  /** Directory that owns `.cutwright`, usually the workspace folder. */
  readonly workspaceDirectory: string;

  /** Absolute path of the append-only events file. */
  readonly filePath: string;

  /** Absolute path of the persistent append lock file. */
  readonly lockPath: string;

  /**
   * Opens the store owned by one workspace directory. Nothing is
   * created on disk until the first append.
   *
   * @param workspaceDirectory - Workspace folder; the store lives at
   *   `<workspaceDirectory>/.cutwright/issues.jsonl`.
   */
  constructor(workspaceDirectory: string) {
    this.workspaceDirectory = resolve(workspaceDirectory);
    this.filePath = join(this.workspaceDirectory, '.cutwright', 'issues.jsonl');
    this.lockPath = join(this.workspaceDirectory, '.cutwright', 'issues.lock');
  }

  /**
   * Appends one event as one line, waiting for the store lock while
   * another process appends. The event is validated through the
   * section 16 schema first, so a malformed event never reaches the
   * file.
   *
   * @param event - Event to append.
   * @param options - Optional abort signal for the lock wait.
   * @throws {CutwrightError} CR-E4703 when the event fails the section
   *   16 schema; CR-E4702 when the lock wait is aborted or the append
   *   fails.
   */
  async append(event: IssueEvent, options?: IssueStoreOptions): Promise<void> {
    await this.appendAll([event], options);
  }

  /**
   * Appends several events under one lock hold, as consecutive
   * lines, so a batch lands together or not at all from a reader's
   * point of view.
   *
   * @param events - Events to append, in order.
   * @param options - Optional abort signal for the lock wait.
   * @throws {CutwrightError} CR-E4702 when the lock wait is aborted or
   *   the append fails (an invalid event is refused by the schema
   *   validation in {@link IssueStore.append} callers; appendAll
   *   validates every event here too and raises CR-E4703).
   */
  async appendAll(events: readonly IssueEvent[], options?: IssueStoreOptions): Promise<void> {
    // Validation happens before the lock: a bad event must fail at
    // once, never after waiting its turn behind other writers.
    const validatedEvents = events.map((event) => this.validateEvent(event));
    if (validatedEvents.length === 0) {
      return;
    }
    const locks = new FileLocks({ heavyLockPath: this.lockPath });
    let lockHandle: LockHandle;
    try {
      lockHandle = await locks.acquireHeavy(options?.signal ?? new AbortController().signal);
    } catch (error) {
      throw issuesIoError('Waiting for the issue store lock failed.', error);
    }
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      const handle = await open(this.filePath, 'a');
      try {
        const text = `${validatedEvents.map((event) => JSON.stringify(event)).join('\n')}\n`;
        await writeAllToFileHandle(handle, Buffer.from(text, 'utf8'));
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw issuesIoError(`Appending to the issue store at ${this.filePath} failed.`, error);
    } finally {
      await lockHandle.release().catch(() => undefined);
    }
  }

  /**
   * Reads every event in append order. A missing file reads as an
   * empty store; blank lines are ignored (a trailing newline always
   * ends the file), and any other unreadable line is corruption.
   *
   * @param options - Optional abort signal checked before the read.
   * @returns Every stored event, in file order.
   * @throws {CutwrightError} CR-E4701 naming the line when a line is
   *   not valid JSON or fails the section 16 schema; CR-E4702 when
   *   the operation is aborted or the file cannot be read.
   */
  async readAll(options?: IssueStoreOptions): Promise<IssueEvent[]> {
    if (options?.signal?.aborted === true) {
      throw issuesIoError(
        'Reading the issue store was aborted before it finished.',
        options.signal.reason,
      );
    }
    let fileText: string;
    try {
      fileText = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) {
        return [];
      }
      throw issuesIoError(`Reading the issue store at ${this.filePath} failed.`, error);
    }
    const events: IssueEvent[] = [];
    const lines = fileText.split('\n');
    for (const [index, line] of lines.entries()) {
      if (line.trim() === '') {
        continue;
      }
      const lineNumber = index + 1;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line) as unknown;
      } catch (error) {
        throw issuesCorruptError(
          `Line ${String(lineNumber)} of ${this.filePath} is not valid JSON.`,
          { file: this.filePath, line: lineNumber },
          error,
        );
      }
      const parsedEvent = IssueEventSchema.safeParse(parsedJson);
      if (!parsedEvent.success) {
        throw issuesCorruptError(
          `Line ${String(lineNumber)} of ${this.filePath} is not a valid issue event.`,
          { file: this.filePath, line: lineNumber },
          parsedEvent.error,
        );
      }
      events.push(stripUndefinedValues(parsedEvent.data) as IssueEvent);
    }
    return events;
  }

  /**
   * Validates one candidate event through the section 16 schema,
   * returning the cleaned event the store writes.
   *
   * @param event - Candidate event.
   * @returns The validated event with absent optionals stripped.
   * @throws {CutwrightError} CR-E4703 when the event fails the schema.
   */
  private validateEvent(event: IssueEvent): IssueEvent {
    const parsed = IssueEventSchema.safeParse(event);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const issuePath = firstIssue?.path.join('.') ?? 'event';
      throw new CutwrightError(
        finding(ISSUES_ARGUMENT_CODE, {
          message: `The issue event is invalid at ${issuePath}: ${firstIssue?.message ?? 'unknown problem'}.`,
          data: { path: issuePath },
        }),
      );
    }
    return stripUndefinedValues(parsed.data) as IssueEvent;
  }
}
