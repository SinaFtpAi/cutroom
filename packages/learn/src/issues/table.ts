import { randomUUID } from 'node:crypto';

import { buildIssueAuditReport } from './audit.js';
import type {
  IssueAuditReport,
  PruneClosedIssuesOptions,
  PruneClosedIssuesResult,
  WeeklyAuditReminderInput,
  WeeklyAuditReminderResult,
} from './audit-types.js';
import type { IssueTableDeps } from './deps.js';
import { recordIssueEvent, recordSyncedIssueEvent } from './ingest.js';
import type {
  AgentReportIssueInput,
  FailedJobIssueInput,
  IssueRecordEventInput,
  IssueVerdictInput,
  JudgeFlagAgreedInput,
  MarkFixedInput,
  MergeIssuesInput,
  PersonFlagIssueInput,
  StationRoundsExceededInput,
  StillFailingDraftIssueInput,
  SyncedIssueEventInput,
} from './inputs.js';
import {
  buildWeeklyAuditReminder,
  pruneClosedIssues as pruneClosedIssueEvents,
} from './maintenance.js';
import type { IssueEventRow, IssueRow, RecordIssueEventResult } from './rows.js';
import {
  recordAgentReportEvent,
  recordFailedJobEvent,
  recordJudgeFlagAgreedEvent,
  recordPersonFlagEvent,
  recordStationRoundsExceededEvent,
  recordStillFailingDraftEvents,
} from './sources.js';
import { InMemoryIssueStore } from './memory-store.js';
import type { IssueStore } from './store.js';
import { applyIssueVerdict, mergeIssueInto } from './verdicts.js';

/**
 * Knobs for {@link IssueTable}: persistence, clock and id factories.
 * Every field has a safe default, so tests pin only what they need.
 */
export interface IssueTableOptions {
  /** Persistence; a fresh in-memory store when unset. */
  store?: IssueStore;
  /** Clock for stamped event times and weekly cadence. */
  now?: () => Date;
  /** Event id factory; defaults to random UUIDs. */
  idFactory?: () => string;
  /** Issue id factory; defaults to {@link idFactory}. */
  issueIdFactory?: () => string;
}

/**
 * The `issues` and `issue_events` table logic (P13.03, F-132): ingests
 * automatic and synced issue events, upserts fingerprint groups with
 * counts and first/last seen, records automatic events from failed jobs,
 * stuck drafts, judge flags, station rounds, agent reports and app
 * flags, applies verdicts with the fixed guard, reopens a recurring
 * fixed fingerprint as regressed, reports near-duplicates, prunes old
 * closed event detail and builds the weekly owner audit reminder.
 */
export class IssueTable {
  /** Shared dependencies handed to the split feature modules. */
  readonly #deps: IssueTableDeps;

  /**
   * @param options - Store, clock and id factory knobs.
   */
  constructor(options: IssueTableOptions = {}) {
    const idFactory = options.idFactory ?? randomUUID;
    this.#deps = {
      store: options.store ?? new InMemoryIssueStore(),
      now: options.now ?? ((): Date => new Date()),
      idFactory,
      issueIdFactory: options.issueIdFactory ?? idFactory,
    };
  }

  /**
   * Records one issue event and upserts its fingerprint group: a new
   * fingerprint creates an open issue, a repeat increments the count and
   * refreshes last seen, and a repeat of a `fixed` fingerprint reopens
   * the issue as `regressed`. A repeated event id is idempotent and
   * changes no count.
   *
   * @param input - Event fields supplied by the caller.
   * @returns The issue group, stored event and whether each was created.
   * @throws {IssueError} CR-E4703 when the event fails the section 16
   *   schema; CR-E9808 when a supplied fingerprint is malformed.
   */
  recordEvent(input: IssueRecordEventInput): Promise<RecordIssueEventResult> {
    return recordIssueEvent(this.#deps, input);
  }

  /**
   * Ingests one already-validated P9.12 standalone issue event into the
   * same table. A repeated event id keeps the first event and reports
   * `createdEvent: false`, so a resent sync batch is idempotent.
   *
   * @param input - The synced event with its client id and fields.
   * @returns The recording result.
   */
  ingestSyncedEvent(input: SyncedIssueEventInput): Promise<RecordIssueEventResult> {
    return recordSyncedIssueEvent(this.#deps, input);
  }

  /**
   * Records one finally failed job (after its retries ran out) as a
   * crash event grouped by job kind and normalised reason.
   *
   * @param input - Failed job fields.
   * @returns The recording result.
   */
  recordFailedJob(input: FailedJobIssueInput): Promise<RecordIssueEventResult> {
    return recordFailedJobEvent((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records the failing findings of a draft that still fails after the
   * agent's 2 automatic fix rounds, one event per finding code. Below
   * the 2-round threshold nothing is recorded.
   *
   * @param input - Draft, station, rounds and failing findings.
   * @returns One recording result per event recorded; empty before the threshold.
   * @throws {IssueError} CR-E9808 when rounds is not a nonnegative integer.
   */
  recordStillFailingDraft(input: StillFailingDraftIssueInput): Promise<RecordIssueEventResult[]> {
    return recordStillFailingDraftEvents((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records a judge flag when the approver's decision agreed with it; a
   * flag the approver rejected is feedback for the judge, not an issue.
   *
   * @param input - Judge problem and whether the approver agreed.
   * @returns The recording result, or null when the approver disagreed.
   */
  recordJudgeFlagAgreed(input: JudgeFlagAgreedInput): Promise<RecordIssueEventResult | null> {
    return recordJudgeFlagAgreedEvent((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records a station that took more than 3 revision rounds as a slowed
   * event; the threshold itself is not an issue.
   *
   * @param input - Station and revision rounds.
   * @returns The recording result, or null at or below the threshold.
   * @throws {IssueError} CR-E9808 when rounds is not a nonnegative integer.
   */
  recordStationRoundsExceeded(
    input: StationRoundsExceededInput,
  ): Promise<RecordIssueEventResult | null> {
    return recordStationRoundsExceededEvent((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records an agent's `report` call through MCP as an agent event.
   *
   * @param input - Agent report fields.
   * @returns The recording result.
   */
  recordAgentReport(input: AgentReportIssueInput): Promise<RecordIssueEventResult> {
    return recordAgentReportEvent((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records the app's "flag a problem" button on any frame as a person
   * event, with the frame and still media when the app sent them.
   *
   * @param input - Person flag fields.
   * @returns The recording result.
   */
  recordPersonFlag(input: PersonFlagIssueInput): Promise<RecordIssueEventResult> {
    return recordPersonFlagEvent((eventInput) => this.recordEvent(eventInput), input);
  }

  /**
   * Records one verdict or closing decision on an issue. `wontfix`
   * requires a reason, `duplicate` requires a different existing
   * primary, `fixed` requires a commit and a regression test path, and
   * an `idea` issue always needs an owner's verdict.
   *
   * @param issueId - Issue to decide.
   * @param input - Verdict, actor and required extras.
   * @returns The updated issue row.
   * @throws {IssueError} CR-E9807 when the issue or duplicate target is
   *   missing; CR-E9808 for an incomplete verdict; CR-E9809 when a
   *   non-owner decides an idea issue.
   */
  verdict(issueId: string, input: IssueVerdictInput): Promise<IssueRow> {
    return applyIssueVerdict(this.#deps.store, issueId, input);
  }

  /**
   * Convenience wrapper for the `fixed` closing decision with its
   * required commit and regression test inputs.
   *
   * @param issueId - Issue that was fixed.
   * @param input - Actor, commit, test path and optional note.
   * @returns The updated issue row.
   */
  markFixed(issueId: string, input: MarkFixedInput): Promise<IssueRow> {
    return this.verdict(issueId, {
      verdict: 'fixed',
      actor: input.actor,
      fixCommit: input.fixCommit,
      fixTest: input.fixTest,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
  }

  /**
   * Marks one issue a duplicate of another and moves its events and
   * count into the primary issue.
   *
   * @param sourceId - Duplicate issue to close.
   * @param targetId - Existing primary issue.
   * @param input - Actor and optional merge note.
   * @returns The updated duplicate row.
   */
  mergeIssues(sourceId: string, targetId: string, input: MergeIssuesInput): Promise<IssueRow> {
    return mergeIssueInto(this.#deps.store, sourceId, targetId, input);
  }

  /**
   * Returns one issue row by id.
   *
   * @param issueId - Issue id to read.
   * @returns The issue row, or undefined when unknown.
   */
  getIssue(issueId: string): Promise<IssueRow | undefined> {
    return this.#deps.store.getIssue(issueId);
  }

  /**
   * Lists every issue row in insertion order.
   *
   * @returns Copies of the issue rows.
   */
  listIssues(): Promise<IssueRow[]> {
    return this.#deps.store.listIssues();
  }

  /**
   * Lists events of one issue, or every event when no issue id is given.
   *
   * @param issueId - Issue whose events to list, optional.
   * @returns Copies of the matching events.
   */
  listEvents(issueId?: string): Promise<IssueEventRow[]> {
    return issueId === undefined
      ? this.#deps.store.listEvents()
      : this.#deps.store.listEventsForIssue(issueId);
  }

  /**
   * Builds the audit report: open issues grouped by fingerprint and
   * ordered regressed first, then count descending, then last seen
   * descending, each with its near-duplicate open groups and idea flag.
   *
   * @param now - Clock override for the generated timestamp.
   * @returns The ordered audit report.
   */
  audit(now: Date = this.#deps.now()): Promise<IssueAuditReport> {
    return buildIssueAuditReport(this.#deps.store, now);
  }

  /**
   * Prunes event detail of closed issues whose last seen time is older
   * than 90 days, keeping their summary row; open issues and recent
   * closed issues keep their events.
   *
   * @param options - Clock and retention override.
   * @returns The pruned issue ids and removed event count.
   * @throws {IssueError} CR-E9808 when retentionDays is negative or fractional.
   */
  pruneClosedIssues(options: PruneClosedIssuesOptions = {}): Promise<PruneClosedIssuesResult> {
    return pruneClosedIssueEvents(this.#deps.store, options.now ?? this.#deps.now(), options);
  }

  /**
   * Builds the weekly audit reminder for the owners: at most one
   * reminder every 7 days, one notification per unique owner, carrying
   * the open and regressed counts.
   *
   * @param input - Owner ids, clock and optional force flag.
   * @returns Whether a reminder was due, the report and notifications.
   */
  weeklyAuditReminder(input: WeeklyAuditReminderInput): Promise<WeeklyAuditReminderResult> {
    return buildWeeklyAuditReminder(this.#deps.store, input.now ?? this.#deps.now(), input);
  }
}
