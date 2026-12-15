import { randomUUID } from 'node:crypto';

import { InMemoryFeedbackEventStore } from './store.js';
import type { FeedbackEventStore } from './store.js';
import { FEEDBACK_STATIONS, FEEDBACK_TOPICS } from './types.js';
import type {
  FeedbackDiffChange,
  FeedbackEventOutcome,
  FeedbackEventRow,
  FeedbackStation,
  FeedbackTopic,
  RecordFeedbackInput,
  RevisionResponseInput,
  StationDecision,
  StationDecisionInput,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
} from './types.js';

/**
 * Knobs for {@link FeedbackEventTable}: persistence, clock and id
 * factory. Every field has a safe default, so tests pin only what they
 * need.
 */
export interface FeedbackEventTableOptions {
  /** Persistence; a fresh in-memory table when unset. */
  store?: FeedbackEventStore;
  /** Clock for recorded events. */
  now?: () => Date;
  /** Id factory for new feedback events. */
  idFactory?: () => string;
}

/**
 * Builds the open `response_diff` document stored on a feedback event
 * (P13.01): which version pair the response moved between and the
 * deterministic leaf changes of that revision. Server direct changes
 * reuse it so the row and its diff carry one shape.
 *
 * @param fromVersionId - Version the response started from.
 * @param toVersionId - Version the response produced.
 * @param changes - Deterministic leaf changes of the response.
 * @returns A plain JSON-compatible response document.
 */
export function buildResponseDiff(
  fromVersionId: string,
  toVersionId: string,
  changes: readonly FeedbackDiffChange[],
): Record<string, unknown> {
  return {
    fromVersionId,
    toVersionId,
    changes: changes.map((change) => ({ ...change })),
  };
}

/**
 * Whether one stored row belongs to the named station of one edit.
 *
 * @param row - Stored feedback row.
 * @param editId - Owning edit id.
 * @param station - Station name.
 * @returns True for the matching station.
 */
function isAtStation(row: FeedbackEventRow, editId: string, station: FeedbackStation): boolean {
  return row.editId === editId && row.station === station;
}

/**
 * Normalizes a free standalone station string into the stored station
 * vocabulary; an unknown station is not a station and reads as null.
 *
 * @param value - Wire station string, when sent.
 * @returns The known station or null.
 */
function normalizeSyncedStation(value: string | undefined): FeedbackStation | null {
  if (value === undefined) {
    return null;
  }
  return (FEEDBACK_STATIONS as readonly string[]).includes(value)
    ? (value as FeedbackStation)
    : null;
}

/**
 * Normalizes a free standalone topic string into the stored topic
 * vocabulary; a free note topic that is not one of the six columns
 * becomes `other` so it stays groupable in learning.
 *
 * @param value - Wire topic string, when sent.
 * @returns The known topic, `other` for an unknown one, or null.
 */
function normalizeSyncedTopic(value: string | undefined): FeedbackTopic | null {
  if (value === undefined) {
    return null;
  }
  return (FEEDBACK_TOPICS as readonly string[]).includes(value)
    ? (value as FeedbackTopic)
    : 'other';
}

/**
 * The `feedback_events` table logic (P13.01, F-130): records one row for
 * every station note, direct change, redo and approval, attaches the
 * agent's spec diff when a revision lands, settles `outcome` when the
 * next decision on the station happens, and ingests synced standalone
 * events (P9.12) into the same rows idempotently by event id.
 *
 * The table is transport-neutral: the station service calls it through
 * its port methods, and the sync path calls {@link ingestSynced}; a
 * PostgreSQL store plugs in through {@link FeedbackEventTableOptions.store}.
 */
export class FeedbackEventTable {
  /** Where rows are stored. */
  readonly #store: FeedbackEventStore;
  /** Clock for recorded events. */
  readonly #now: () => Date;
  /** Id factory for new feedback events. */
  readonly #idFactory: () => string;

  /**
   * @param options - Store, clock and id factory knobs.
   */
  constructor(options: FeedbackEventTableOptions = {}) {
    this.#store = options.store ?? new InMemoryFeedbackEventStore();
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  /**
   * Records one station feedback row, filling defaults and stamping its
   * time and id when the caller did not supply them.
   *
   * @param input - The note, direct change, redo or approval fields.
   * @returns The stored row.
   */
  async record(input: RecordFeedbackInput): Promise<FeedbackEventRow> {
    const range =
      input.range === undefined || input.range === null
        ? null
        : { start: input.range.start, end: input.range.end };
    const row: FeedbackEventRow = {
      id: input.id ?? this.#idFactory(),
      editId: input.editId,
      formatId: input.formatId ?? null,
      station: input.station,
      kind: input.kind,
      authorId: input.authorId,
      range,
      topic: input.topic ?? null,
      text: input.text ?? '',
      responseDiff: input.responseDiff ?? null,
      outcome: input.outcome ?? 'pending',
      createdAt: input.createdAt ?? this.#now().toISOString(),
    };
    const { record } = await this.#store.insertIfAbsent(row);
    return record;
  }

  /**
   * Attaches one landed revision's spec diff to the pending events of
   * its station that still await a response. Approvals and events that
   * already carry a response diff keep theirs, and outcomes stay pending
   * until the next decision on the station settles them.
   *
   * @param input - Revision version pair and leaf changes.
   * @returns How many rows received the response diff.
   */
  async attachRevisionResponse(input: RevisionResponseInput): Promise<number> {
    const responseDiff = buildResponseDiff(input.fromVersionId, input.toVersionId, input.changes);
    let updated = 0;
    for (const row of await this.#store.list()) {
      if (!isAtStation(row, input.editId, input.station)) {
        continue;
      }
      // An approval is not a request waiting for a response, and an
      // event that already carries a diff was answered earlier.
      if (row.outcome !== 'pending' || row.kind === 'approve' || row.responseDiff !== null) {
        continue;
      }
      await this.#store.update(row.id, { responseDiff });
      updated += 1;
    }
    return updated;
  }

  /**
   * Settles earlier pending feedback when a decision happens on its
   * station: approval accepts every pending event (`approved-next`);
   * `request-changes` and `direct-change` mark only already responded
   * events `changed-again`, because unanswered notes still wait for the
   * coming revision or direct change; `redo`, `reopen` and `invalidate`
   * mark every pending event `changed-again`.
   *
   * @param input - Edit, station and decision.
   * @returns How many rows changed outcome.
   */
  async settleDecision(input: StationDecisionInput): Promise<number> {
    let updated = 0;
    for (const row of await this.#store.list()) {
      if (!isAtStation(row, input.editId, input.station) || row.outcome !== 'pending') {
        continue;
      }
      const outcome = nextOutcome(row, input.decision);
      if (outcome === null) {
        continue;
      }
      await this.#store.update(row.id, { outcome });
      updated += 1;
    }
    return updated;
  }

  /**
   * Ingests one already-validated P9.12 standalone feedback event into
   * the same rows as station events. A repeated event id keeps the first
   * row and reports `inserted: false`, so a resent sync batch is
   * idempotent by event id.
   *
   * @param input - The synced event with its verified author.
   * @returns The stored id and whether it was newly inserted.
   */
  async ingestSynced(input: SyncedFeedbackEventInput): Promise<SyncedIngestResult> {
    const row: FeedbackEventRow = {
      id: input.id,
      editId: input.editId ?? null,
      formatId: input.formatId ?? null,
      station: normalizeSyncedStation(input.station),
      kind: input.kind,
      authorId: input.authorId,
      range: input.range === undefined ? null : { start: input.range.start, end: input.range.end },
      topic: normalizeSyncedTopic(input.topic),
      text: input.text ?? '',
      responseDiff: input.responseDiff ?? null,
      outcome: input.outcome ?? 'pending',
      createdAt: input.createdAt ?? this.#now().toISOString(),
    };
    const { record, inserted } = await this.#store.insertIfAbsent(row);
    return { id: record.id, inserted };
  }

  /**
   * Lists every feedback row in write order.
   *
   * @returns A copy of the rows.
   */
  list(): Promise<FeedbackEventRow[]> {
    return this.#store.list();
  }
}

/**
 * The outcome one pending row moves to under a decision, or null when it
 * stays pending. `request-changes` and `direct-change` leave an
 * unanswered event pending for the upcoming response; the other
 * decisions settle every pending row.
 *
 * @param row - Pending row on the decided station.
 * @param decision - Decision that happened.
 * @returns The new outcome, or null to keep it pending.
 */
function nextOutcome(
  row: FeedbackEventRow,
  decision: StationDecision,
): FeedbackEventOutcome | null {
  if (decision === 'approve') {
    return 'approved-next';
  }
  if (decision === 'request-changes' || decision === 'direct-change') {
    return row.responseDiff !== null ? 'changed-again' : null;
  }
  return 'changed-again';
}
