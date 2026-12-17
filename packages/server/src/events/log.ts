import { CutwrightError, finding } from '@cutwright/core';

import type { StoredStreamEvent, StreamEventInput } from './types.js';

/**
 * The bounded event log (P9.08): every stream event is appended here
 * first, with a monotonic sequence number that doubles as the SSE
 * `id:` and the `Last-Event-ID` resume cursor. The log keeps only the
 * newest {@link EVENT_LOG_MAX_ENTRIES} entries, so resume after a long
 * disconnect reports a gap and the client resyncs from fresh state
 * instead of replaying a partial history.
 *
 * This log lives in one OS process's memory. Two app instances in that
 * process can share the same object, but another process cannot read
 * it, so polling and `LISTEN/NOTIFY` fan out nothing across processes
 * until a database-backed `event_log` reader (D-34) takes this class's
 * append/read shape. The hub depends on that shape, not on where the
 * entries live.
 */

/** Maximum entries the bounded log retains; older entries are pruned. */
export const EVENT_LOG_MAX_ENTRIES = 1000;

/** Finding code for a programmer-sized log bound (invalid request). */
const INVALID_LOG_SIZE_CODE = 'CR-E9505';

/**
 * Result of reading the log after one cursor.
 */
export interface EventLogRead {
  /** Retained events with `seq` greater than the cursor, in order. */
  events: StoredStreamEvent[];
  /**
   * True when the cursor fell behind the retained window (or ahead of
   * the newest entry): the reader missed events and must resync.
   */
  gap: boolean;
  /** Newest sequence number assigned so far (0 when none). */
  latestSeq: number;
}

/**
 * A bounded, append-only sequence of stream events.
 */
export class BoundedEventLog {
  /** Maximum retained entries. */
  readonly #maxEntries: number;

  /** Retained entries, oldest first. */
  readonly #entries: StoredStreamEvent[] = [];

  /** Newest sequence number ever assigned; never reused after pruning. */
  #latestSeq = 0;

  /**
   * @param maxEntries - Retained-entry bound; must be a positive integer.
   * @throws {CutwrightError} `CR-E9505` when the bound is not positive.
   */
  constructor(maxEntries: number = EVENT_LOG_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new CutwrightError(
        finding(INVALID_LOG_SIZE_CODE, {
          message: `Event log bound must be a positive integer, got ${String(maxEntries)}.`,
        }),
      );
    }
    this.#maxEntries = maxEntries;
  }

  /** Number of retained entries. */
  get size(): number {
    return this.#entries.length;
  }

  /** Newest sequence number assigned so far (0 when none). */
  get latestSeq(): number {
    return this.#latestSeq;
  }

  /** Oldest retained sequence number (`latestSeq + 1` when empty). */
  get oldestSeq(): number {
    return this.#entries[0]?.seq ?? this.#latestSeq + 1;
  }

  /**
   * Appends one event, assigns the next sequence number and prunes the
   * entries beyond the bound from the front.
   *
   * @param input - Routing metadata plus payload.
   * @param atIso - Append time as ISO 8601 (the hub's clock); defaults to now.
   * @returns The stored entry, sequence number included.
   */
  append(input: StreamEventInput, atIso: string = new Date().toISOString()): StoredStreamEvent {
    this.#latestSeq += 1;
    const stored: StoredStreamEvent = { ...input, seq: this.#latestSeq, at: atIso };
    this.#entries.push(stored);
    while (this.#entries.length > this.#maxEntries) {
      this.#entries.shift();
    }
    return stored;
  }

  /**
   * Reads every retained event after `afterSeq`, and says whether the
   * cursor missed pruned events (gap) so the caller can resync.
   *
   * @param afterSeq - Resume cursor; 0 means "from the oldest retained".
   * @returns The retained events after the cursor, the gap flag and the newest seq.
   */
  readAfter(afterSeq: number): EventLogRead {
    const gap = afterSeq > this.#latestSeq || afterSeq + 1 < this.oldestSeq;
    return {
      events: this.#entries.filter((stored) => stored.seq > afterSeq),
      gap,
      latestSeq: this.#latestSeq,
    };
  }
}
