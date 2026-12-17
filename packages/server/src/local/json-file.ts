import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type { z } from 'zod';

import { CutwrightError, finding } from '@cutwright/core';

import { EXPORT_IO_CODE } from '../versions/codes.js';

/**
 * Configuration of one {@link JsonFileStore}: where its JSON file lives,
 * the zod boundary schema to validate on read, and the empty state a
 * missing file reads as so a first local-mode start needs no setup step.
 */
export interface JsonFileStoreOptions<T> {
  /** JSON file path to read and rewrite atomically. */
  filePath: string;
  /** Zod schema validating the complete on-disk state. */
  schema: z.ZodType<T>;
  /** Builds the empty state used when the file does not exist yet. */
  empty: () => T;
  /** Finding code surfaced when the file cannot be read, parsed or written. */
  code?: string;
}

/**
 * Reads one filesystem error code from a caught value.
 *
 * @param error - Caught error.
 * @returns The code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Formats zod issues into one short detail sentence for a corrupt file.
 *
 * @param error - Validation error.
 * @returns Semicolon-separated issue descriptions.
 */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => [...issue.path.map(String), issue.message].join(' '))
    .join('; ');
}

/**
 * A complete JSON document persisted under the local-mode state folder:
 * whole-file atomic rewrites through a sibling temporary file, validated
 * by a zod schema on read, and mutations serialized per resolved path in
 * this process so concurrent HTTP requests cannot overwrite each other.
 */
export class JsonFileStore<T> {
  /** Per-path mutation queues shared by every instance in this process. */
  static readonly #queues = new Map<string, Promise<void>>();

  /** Absolute path of the JSON data file. */
  readonly #filePath: string;

  /** Schema validating the complete document. */
  readonly #schema: z.ZodType<T>;

  /** Builder for a missing file's empty state. */
  readonly #empty: () => T;

  /** Finding code used for file failures. */
  readonly #code: string;

  /**
   * @param options - File path, schema, empty-state builder and finding code.
   */
  constructor(options: JsonFileStoreOptions<T>) {
    this.#filePath = resolve(options.filePath);
    this.#schema = options.schema;
    this.#empty = options.empty;
    this.#code = options.code ?? EXPORT_IO_CODE;
  }

  /** Absolute path of the backing JSON file. */
  get filePath(): string {
    return this.#filePath;
  }

  /**
   * Builds the finding for an unreadable, corrupt or unwritable data file.
   *
   * @param detail - What failed.
   * @param cause - Underlying error.
   * @returns The CutwrightError carrying the finding.
   */
  #fileError(detail: string, cause?: unknown): CutwrightError {
    const built = finding(this.#code, {
      message: `The local store data file at ${this.#filePath} ${detail}.`,
      hint: `Fix or remove the data file at ${this.#filePath}, then restart cutwright serve.`,
      data: { filePath: this.#filePath },
    });
    return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
  }

  /**
   * Reads and validates the whole document; a missing file reads as empty.
   *
   * @returns The parsed state.
   */
  async #read(): Promise<T> {
    let text: string;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') {
        return this.#empty();
      }
      throw this.#fileError('could not be read', error);
    }
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch (error) {
      throw this.#fileError('is not valid JSON', error);
    }
    const parsed = this.#schema.safeParse(json);
    if (!parsed.success) {
      throw this.#fileError(`has an invalid shape (${describeIssues(parsed.error)})`, parsed.error);
    }
    return parsed.data;
  }

  /**
   * Rewrites the whole file through a sibling temp file and a rename so
   * an interrupted write never leaves half a store (C4).
   *
   * @param state - Complete state to persist.
   */
  async #write(state: T): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const tempPath = `${this.#filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await rename(tempPath, this.#filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw this.#fileError('could not be written', error);
    }
  }

  /**
   * Runs one read or read-modify-write serialized per resolved path.
   *
   * @param mutate - Whether to write the state back after the task.
   * @param task - Work over the loaded state.
   * @returns The task result.
   */
  async #withState<R>(mutate: boolean, task: (state: T) => R | Promise<R>): Promise<R> {
    const previous = JsonFileStore.#queues.get(this.#filePath) ?? Promise.resolve();
    const run = previous.then(async () => {
      const state = await this.#read();
      const result = await task(state);
      if (mutate) {
        await this.#write(state);
      }
      return result;
    });
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    JsonFileStore.#queues.set(this.#filePath, tail);
    try {
      return await run;
    } finally {
      if (JsonFileStore.#queues.get(this.#filePath) === tail) {
        JsonFileStore.#queues.delete(this.#filePath);
      }
    }
  }

  /**
   * Reads the current state through the path queue.
   *
   * @param task - Read-only work over the loaded state.
   * @returns The task result.
   */
  read<R>(task: (state: T) => R | Promise<R>): Promise<R> {
    return this.#withState(false, task);
  }

  /**
   * Reads, mutates and atomically writes the current state through the
   * path queue.
   *
   * @param task - Mutation work over the loaded state.
   * @returns The task result.
   */
  update<R>(task: (state: T) => R | Promise<R>): Promise<R> {
    return this.#withState(true, task);
  }
}

/**
 * Replaces one item matched by `same`, preserving its position, or
 * appends it when absent (the Map insertion-order rule local stores use).
 *
 * @param items - Mutable list to update.
 * @param item - Replacement or new item.
 * @param same - Identity predicate comparing an existing item to the new one.
 */
export function upsertBy<T>(
  items: T[],
  item: T,
  same: (existing: T, incoming: T) => boolean,
): void {
  const index = items.findIndex((existing) => same(existing, item));
  if (index >= 0) {
    items[index] = item;
  } else {
    items.push(item);
  }
}
