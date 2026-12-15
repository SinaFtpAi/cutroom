import { randomUUID } from 'node:crypto';

import { CutroomError, finding } from '../../../core/src/findings.js';
import {
  ISSUES_ARGUMENT_CODE,
  ISSUE_NEAR_DUPLICATE_THRESHOLD,
  issueEventInputsForFindings,
  issueTitleSimilarity,
  makeIssueEvent,
} from '../../../core/src/issues/events.js';
import type { IssueRecordInput } from '../../../core/src/issues/events.js';
import { ISSUE_REPORT_KINDS } from '../../../schema/src/index.js';
import { InMemoryIssueStore } from './store.js';
import type { IssueStore } from './store.js';
import {
  ISSUE_CLOSED_STATES,
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_JOB_FAILED_CODE,
  ISSUE_MAX_AUTO_FIX_ROUNDS,
  ISSUE_NOT_FOUND_CODE,
  ISSUE_OPEN_STATES,
  ISSUE_OWNER_VERDICT_CODE,
  ISSUE_PRUNE_AFTER_DAYS,
  ISSUE_STATION_ROUND_LIMIT,
  ISSUE_WEEKLY_AUDIT_DAYS,
} from './types.js';
import type {
  AgentReportIssueInput,
  FailedJobIssueInput,
  IssueActor,
  IssueAuditEntry,
  IssueAuditReport,
  IssueEventRow,
  IssueNearDuplicate,
  IssueNotification,
  IssuePatch,
  IssueRecordEventInput,
  IssueRow,
  IssueVerdictInput,
  JudgeFlagAgreedInput,
  MarkFixedInput,
  MergeIssuesInput,
  PersonFlagIssueInput,
  PruneClosedIssuesOptions,
  PruneClosedIssuesResult,
  RecordIssueEventResult,
  StationRoundsExceededInput,
  StillFailingDraftIssueInput,
  SyncedIssueEventInput,
  WeeklyAuditReminderInput,
  WeeklyAuditReminderResult,
} from './types.js';

/** Lowercase SHA-256 shape every issue fingerprint must have. */
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;

/** Table meta key holding the last weekly audit reminder time. */
const WEEKLY_AUDIT_META_KEY = 'issues.weeklyAuditAt';

/** Milliseconds in one day, used for prune and weekly cadence arithmetic. */
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** Open state membership set for fast filtering. */
const OPEN_STATE_SET = new Set<string>(ISSUE_OPEN_STATES);

/** Closed state membership set for pruning. */
const CLOSED_STATE_SET = new Set<string>(ISSUE_CLOSED_STATES);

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
 * Builds one registered finding error for refusal paths in the issue
 * table.
 *
 * @param code - Registered finding code.
 * @param message - What is wrong, in plain words.
 * @param hint - Exact fix for the caller.
 * @param data - Optional machine-readable detail.
 * @returns The error to throw.
 */
function issueError(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutroomError {
  return new CutroomError(
    finding(code, {
      message,
      hint,
      ...(data === undefined ? {} : { data }),
    }),
  );
}

/**
 * Builds the CR-E9802 error for an invalid issue operation or verdict.
 *
 * @param message - What is wrong with the request.
 * @param hint - Exact fix.
 * @param data - Optional detail for the finding.
 * @returns The error to throw.
 */
function invalidIssueRequest(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutroomError {
  return issueError(ISSUE_INVALID_VERDICT_CODE, message, hint, data);
}

/**
 * Builds the CR-E9801 error for a missing issue or primary target.
 *
 * @param id - Missing id.
 * @param kind - What kind of record was looked up.
 * @returns The error to throw.
 */
function issueNotFound(id: string, kind: 'issue' | 'primary issue'): CutroomError {
  return issueError(
    ISSUE_NOT_FOUND_CODE,
    `No ${kind} has id '${id}'.`,
    'Run cutroom issues audit or cutroom issues list to see the existing issue ids.',
    { id },
  );
}

/**
 * Returns the later of two ISO timestamps.
 *
 * @param first - One ISO timestamp.
 * @param second - Another ISO timestamp.
 * @returns The later timestamp.
 */
function maxIso(first: string, second: string): string {
  return first >= second ? first : second;
}

/**
 * Returns the earlier of two ISO timestamps.
 *
 * @param first - One ISO timestamp.
 * @param second - Another ISO timestamp.
 * @returns The earlier timestamp.
 */
function minIso(first: string, second: string): string {
  return first <= second ? first : second;
}

/**
 * Tests whether an actor holds the owner role, the only role allowed to
 * decide an idea issue (factory section 7, constitution C14).
 *
 * @param actor - Account recording a verdict.
 * @returns True for an owner or instance admin flagged as owner.
 */
function actorIsOwner(actor: IssueActor): boolean {
  return actor.isOwner === true || actor.role === 'owner';
}

/**
 * Validates a nonnegative whole number input and refuses anything else
 * with CR-E9802 before it can distort counts or audit triggers.
 *
 * @param value - Number to check.
 * @param label - Field name shown in the message.
 * @param hint - Exact fix.
 * @returns The validated number.
 */
function nonNegativeInteger(value: number, label: string, hint: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw invalidIssueRequest(
      `The ${label} must be a whole number at or above 0; got ${String(value)}.`,
      hint,
      { [label]: value },
    );
  }
  return value;
}

/**
 * Extracts the `code` and `nodeKind` needed for a compact issue summary
 * from an event input.
 *
 * @param issue - Stored issue row.
 * @param input - Event input that may refine the earliest summary.
 * @returns Patch fields for an earlier event.
 */
function earliestEventPatch(issue: IssueRow, input: IssueRecordEventInput): IssuePatch {
  return {
    title: input.title ?? input.text,
    code: input.code ?? issue.code,
    nodeKind: input.nodeKind ?? issue.nodeKind,
    presetFamily: input.presetFamily ?? issue.presetFamily,
  };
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
  /** Where issue rows and events are stored. */
  readonly #store: IssueStore;

  /** Clock used when a caller does not pass a time. */
  readonly #now: () => Date;

  /** Event id factory. */
  readonly #idFactory: () => string;

  /** Issue id factory. */
  readonly #issueIdFactory: () => string;

  /**
   * @param options - Store, clock and id factory knobs.
   */
  constructor(options: IssueTableOptions = {}) {
    this.#store = options.store ?? new InMemoryIssueStore();
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#issueIdFactory = options.issueIdFactory ?? this.#idFactory;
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
   * @throws {CutroomError} CR-E4703 when the event fails the section 16
   *   schema; CR-E9802 when a supplied fingerprint is malformed.
   */
  async recordEvent(input: IssueRecordEventInput): Promise<RecordIssueEventResult> {
    const id = input.id ?? this.#idFactory();
    const at = input.at ?? this.#now().toISOString();
    const existingEvent = await this.#store.getEvent(id);
    if (existingEvent !== undefined) {
      const existingIssue = await this.#store.getIssue(existingEvent.issueId);
      if (existingIssue === undefined) {
        throw issueNotFound(existingEvent.issueId, 'issue');
      }
      return {
        issue: existingIssue,
        event: existingEvent,
        createdIssue: false,
        createdEvent: false,
        reopenedAsRegressed: false,
      };
    }
    const recordInput: IssueRecordInput = {
      source: input.source,
      kind: input.kind,
      text: input.text,
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
      ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
      ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
      ...(input.editId === undefined ? {} : { edit: input.editId }),
      ...(input.runId === undefined ? {} : { run: input.runId }),
      ...(input.frame === undefined ? {} : { frame: input.frame }),
      ...(input.data === undefined ? {} : { data: { ...input.data } }),
    };
    const built = makeIssueEvent(recordInput, { id, at });
    let fingerprint = built.fingerprint;
    if (input.fingerprint !== undefined) {
      if (!FINGERPRINT_PATTERN.test(input.fingerprint)) {
        throw issueError(
          ISSUES_ARGUMENT_CODE,
          'The issue event fingerprint must be 64 lowercase hex characters.',
          'Let Cutroom compute the fingerprint from the event, or pass a valid SHA-256 hex digest.',
          { fingerprint: input.fingerprint },
        );
      }
      fingerprint = input.fingerprint;
    }

    const existingIssue = await this.#store.findIssueByFingerprint(fingerprint);
    const eventBase: Omit<IssueEventRow, 'issueId'> = {
      id,
      source: built.source,
      kind: built.kind,
      editId: input.editId ?? null,
      runId: input.runId ?? null,
      frame: input.frame ?? null,
      stillMedia: input.stillMedia ?? null,
      text: built.text,
      data: structuredClone(built.data),
      at: built.at,
    };
    const event: IssueEventRow = { ...eventBase, issueId: existingIssue?.id ?? '' };

    if (existingIssue === undefined) {
      const created = await this.#store.insertIssue({
        id: this.#issueIdFactory(),
        fingerprint,
        title: input.title ?? built.text,
        code: input.code ?? null,
        nodeKind: input.nodeKind ?? null,
        presetFamily: input.presetFamily ?? null,
        state: 'open',
        count: 1,
        firstSeen: built.at,
        lastSeen: built.at,
        verdictBy: null,
        verdictNote: null,
        fixCommit: null,
        fixTest: null,
        duplicateOf: null,
      });
      const storedEvent = await this.#store.insertEvent({ ...event, issueId: created.id });
      return {
        issue: created,
        event: storedEvent,
        createdIssue: true,
        createdEvent: true,
        reopenedAsRegressed: false,
      };
    }

    const reopenedAsRegressed = existingIssue.state === 'fixed';
    const isEarlier = built.at < existingIssue.firstSeen;
    const patch: IssuePatch = {
      count: existingIssue.count + 1,
      firstSeen: minIso(existingIssue.firstSeen, built.at),
      lastSeen: maxIso(existingIssue.lastSeen, built.at),
      state: reopenedAsRegressed ? 'regressed' : existingIssue.state,
      ...(isEarlier ? earliestEventPatch(existingIssue, input) : {}),
    };
    const updated = await this.#store.updateIssue(existingIssue.id, patch);
    if (updated === undefined) {
      throw issueNotFound(existingIssue.id, 'issue');
    }
    const storedEvent = await this.#store.insertEvent({ ...event, issueId: updated.id });
    return {
      issue: updated,
      event: storedEvent,
      createdIssue: false,
      createdEvent: true,
      reopenedAsRegressed,
    };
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
    return this.recordEvent({
      id: input.id,
      source: input.source ?? 'sync',
      kind: input.kind,
      text: input.text,
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
      ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
      ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.frame === undefined ? {} : { frame: input.frame }),
      ...(input.stillMedia === undefined ? {} : { stillMedia: input.stillMedia }),
      ...(input.at === undefined ? {} : { at: input.at }),
      data: {
        ...(input.data ?? {}),
        ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
      },
    });
  }

  /**
   * Records one finally failed job (after its retries ran out) as a
   * crash event grouped by job kind and normalised reason.
   *
   * @param input - Failed job fields.
   * @returns The recording result.
   */
  recordFailedJob(input: FailedJobIssueInput): Promise<RecordIssueEventResult> {
    const attempts = nonNegativeInteger(
      input.attempts,
      'attempts',
      'Pass the job attempts count from the job row.',
    );
    return this.recordEvent({
      source: 'run',
      kind: 'crash',
      text: input.reason,
      title: `Job failed after ${String(attempts)} attempts: ${input.jobKind}`,
      code: input.code ?? ISSUE_JOB_FAILED_CODE,
      nodeKind: input.jobKind,
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.at === undefined ? {} : { at: input.at }),
      data: { jobId: input.jobId, jobKind: input.jobKind, attempts },
    });
  }

  /**
   * Records the failing findings of a draft that still fails after the
   * agent's 2 automatic fix rounds, one event per finding code. Below
   * the 2-round threshold nothing is recorded.
   *
   * @param input - Draft, station, rounds and failing findings.
   * @returns One recording result per event recorded; empty before the threshold.
   * @throws {CutroomError} CR-E9802 when rounds is not a nonnegative integer.
   */
  async recordStillFailingDraft(
    input: StillFailingDraftIssueInput,
  ): Promise<RecordIssueEventResult[]> {
    const rounds = nonNegativeInteger(
      input.rounds,
      'rounds',
      'Pass the rounds count recorded on the station row.',
    );
    if (rounds < ISSUE_MAX_AUTO_FIX_ROUNDS || input.findings.length === 0) {
      return [];
    }
    const eventInputs = issueEventInputsForFindings(input.findings, {
      source: 'qa',
      kind: 'wrong',
      ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
      ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
      ...(input.editId === undefined ? {} : { edit: input.editId }),
      ...(input.runId === undefined ? {} : { run: input.runId }),
    });
    const recorded: RecordIssueEventResult[] = [];
    for (const eventInput of eventInputs) {
      const result = await this.recordEvent({
        source: eventInput.source,
        kind: eventInput.kind,
        text: eventInput.text,
        ...(eventInput.code === undefined ? {} : { code: eventInput.code }),
        ...(eventInput.nodeKind === undefined ? {} : { nodeKind: eventInput.nodeKind }),
        ...(eventInput.nodeVersion === undefined ? {} : { nodeVersion: eventInput.nodeVersion }),
        ...(eventInput.presetFamily === undefined ? {} : { presetFamily: eventInput.presetFamily }),
        ...(eventInput.edit === undefined ? {} : { editId: eventInput.edit }),
        ...(eventInput.run === undefined ? {} : { runId: eventInput.run }),
        ...(eventInput.frame === undefined ? {} : { frame: eventInput.frame }),
        ...(input.at === undefined ? {} : { at: input.at }),
        data: {
          ...(eventInput.data ?? {}),
          station: input.station,
          rounds,
          ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
        },
      });
      recorded.push(result);
    }
    return recorded;
  }

  /**
   * Records a judge flag when the approver's decision agreed with it; a
   * flag the approver rejected is feedback for the judge, not an issue.
   *
   * @param input - Judge problem and whether the approver agreed.
   * @returns The recording result, or null when the approver disagreed.
   */
  recordJudgeFlagAgreed(input: JudgeFlagAgreedInput): Promise<RecordIssueEventResult | null> {
    if (!input.agreedWithApprover) {
      return Promise.resolve(null);
    }
    return this.recordEvent({
      source: 'judge',
      kind: 'wrong',
      text: input.problem.text,
      ...(input.problem.code === undefined ? {} : { code: input.problem.code }),
      ...(input.problem.nodeKind === undefined ? {} : { nodeKind: input.problem.nodeKind }),
      ...(input.problem.presetFamily === undefined
        ? {}
        : { presetFamily: input.problem.presetFamily }),
      ...(input.problem.frame === undefined ? {} : { frame: input.problem.frame }),
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.at === undefined ? {} : { at: input.at }),
      data: {
        station: input.station,
        agreedWithApprover: true,
        ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
        ...(input.problem.rule === undefined ? {} : { rule: input.problem.rule }),
      },
    });
  }

  /**
   * Records a station that took more than 3 revision rounds as a slowed
   * event; the threshold itself is not an issue.
   *
   * @param input - Station and revision rounds.
   * @returns The recording result, or null at or below the threshold.
   * @throws {CutroomError} CR-E9802 when rounds is not a nonnegative integer.
   */
  recordStationRoundsExceeded(
    input: StationRoundsExceededInput,
  ): Promise<RecordIssueEventResult | null> {
    const rounds = nonNegativeInteger(
      input.rounds,
      'rounds',
      'Pass the rounds count recorded on the station row.',
    );
    if (rounds <= ISSUE_STATION_ROUND_LIMIT) {
      return Promise.resolve(null);
    }
    return this.recordEvent({
      source: 'run',
      kind: 'slowed',
      text: `Station ${input.station} took ${String(rounds)} revision rounds.`,
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.at === undefined ? {} : { at: input.at }),
      data: {
        station: input.station,
        rounds,
        ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
      },
    });
  }

  /**
   * Records an agent's `report` call through MCP as an agent event.
   *
   * @param input - Agent report fields.
   * @returns The recording result.
   */
  recordAgentReport(input: AgentReportIssueInput): Promise<RecordIssueEventResult> {
    return this.recordEvent({
      source: 'agent',
      kind: input.kind,
      text: input.text,
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.frame === undefined ? {} : { frame: input.frame }),
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
      ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
      ...(input.data === undefined ? {} : { data: input.data }),
      ...(input.at === undefined ? {} : { at: input.at }),
    });
  }

  /**
   * Records the app's "flag a problem" button on any frame as a person
   * event, with the frame and still media when the app sent them.
   *
   * @param input - Person flag fields.
   * @returns The recording result.
   */
  recordPersonFlag(input: PersonFlagIssueInput): Promise<RecordIssueEventResult> {
    return this.recordEvent({
      source: 'person',
      kind: input.kind ?? 'wrong',
      text: input.text,
      ...(input.editId === undefined ? {} : { editId: input.editId }),
      ...(input.frame === undefined ? {} : { frame: input.frame }),
      ...(input.stillMedia === undefined ? {} : { stillMedia: input.stillMedia }),
      ...(input.data === undefined ? {} : { data: input.data }),
      ...(input.at === undefined ? {} : { at: input.at }),
    });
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
   * @throws {CutroomError} CR-E9801 when the issue or duplicate target is
   *   missing; CR-E9802 for an incomplete verdict; CR-E9803 when a
   *   non-owner decides an idea issue.
   */
  async verdict(issueId: string, input: IssueVerdictInput): Promise<IssueRow> {
    const issue = await this.#store.getIssue(issueId);
    if (issue === undefined) {
      throw issueNotFound(issueId, 'issue');
    }
    if (input.actor.userId.trim() === '') {
      throw invalidIssueRequest(
        'An issue verdict needs the account id of the person who recorded it.',
        'Pass the signed-in account id as the verdict actor.',
      );
    }
    const events = await this.#store.listEventsForIssue(issueId);
    const isIdea = events.some((event) => event.kind === 'idea');
    if (isIdea && !actorIsOwner(input.actor)) {
      throw issueError(
        ISSUE_OWNER_VERDICT_CODE,
        `Issue ${issueId} is an idea and needs the owner's verdict.`,
        'Ask a project owner to decide this idea; agents never apply ideas alone.',
        { issueId },
      );
    }
    const note = input.note?.trim();
    switch (input.verdict) {
      case 'fix':
        return await this.#updateExisting(issueId, {
          state: 'fix',
          verdictBy: input.actor.userId,
          verdictNote: note === undefined || note === '' ? null : note,
          fixCommit: null,
          fixTest: null,
          duplicateOf: null,
        });
      case 'wontfix': {
        if (note === undefined || note === '') {
          throw invalidIssueRequest(
            'A wontfix verdict needs a reason.',
            'Pass a plain reason with the verdict so the audit keeps why it was closed.',
            { issueId },
          );
        }
        return await this.#updateExisting(issueId, {
          state: 'wontfix',
          verdictBy: input.actor.userId,
          verdictNote: note,
          fixCommit: null,
          fixTest: null,
          duplicateOf: null,
        });
      }
      case 'needs-info':
        return await this.#updateExisting(issueId, {
          state: 'needs-info',
          verdictBy: input.actor.userId,
          verdictNote: note === undefined || note === '' ? null : note,
          fixCommit: null,
          fixTest: null,
          duplicateOf: null,
        });
      case 'duplicate':
        return await this.#markDuplicate(issue, input);
      case 'fixed': {
        const fixCommit = input.fixCommit?.trim() ?? '';
        const fixTest = input.fixTest?.trim() ?? '';
        if (fixCommit === '' || fixTest === '') {
          throw invalidIssueRequest(
            'Marking an issue fixed needs both a commit and a regression test path.',
            'Pass the commit SHA and the test path that guards the fix.',
            { issueId, fixCommit, fixTest },
          );
        }
        return await this.#updateExisting(issueId, {
          state: 'fixed',
          verdictBy: input.actor.userId,
          verdictNote: note === undefined || note === '' ? null : note,
          fixCommit,
          fixTest,
          duplicateOf: null,
        });
      }
      default: {
        const unknownVerdict: never = input.verdict;
        throw invalidIssueRequest(
          `Unknown issue verdict '${String(unknownVerdict)}'.`,
          'Use one of fix, wontfix, duplicate, needs-info or fixed.',
        );
      }
    }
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
    return this.verdict(sourceId, {
      verdict: 'duplicate',
      duplicateOf: targetId,
      actor: input.actor,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
  }

  /**
   * Returns one issue row by id.
   *
   * @param issueId - Issue id to read.
   * @returns The issue row, or undefined when unknown.
   */
  getIssue(issueId: string): Promise<IssueRow | undefined> {
    return this.#store.getIssue(issueId);
  }

  /**
   * Lists every issue row in insertion order.
   *
   * @returns Copies of the issue rows.
   */
  listIssues(): Promise<IssueRow[]> {
    return this.#store.listIssues();
  }

  /**
   * Lists events of one issue, or every event when no issue id is given.
   *
   * @param issueId - Issue whose events to list, optional.
   * @returns Copies of the matching events.
   */
  listEvents(issueId?: string): Promise<IssueEventRow[]> {
    return issueId === undefined
      ? this.#store.listEvents()
      : this.#store.listEventsForIssue(issueId);
  }

  /**
   * Builds the audit report: open issues grouped by fingerprint and
   * ordered regressed first, then count descending, then last seen
   * descending, each with its near-duplicate open groups and idea flag.
   *
   * @param now - Clock override for the generated timestamp.
   * @returns The ordered audit report.
   */
  async audit(now: Date = this.#now()): Promise<IssueAuditReport> {
    const issues = await this.#store.listIssues();
    const openIssues = issues.filter((issue) => OPEN_STATE_SET.has(issue.state));
    const entries: IssueAuditEntry[] = [];
    for (const issue of openIssues) {
      const events = await this.#store.listEventsForIssue(issue.id);
      const isIdea = events.some((event) => event.kind === 'idea');
      entries.push({
        issue,
        isIdea,
        needsOwnerVerdict: isIdea,
        nearDuplicates: [],
      });
    }
    const withNearDuplicates = entries.map((entry) => {
      const pairs: IssueNearDuplicate[] = [];
      for (const other of entries) {
        if (other.issue.fingerprint === entry.issue.fingerprint) {
          continue;
        }
        const ratio = issueTitleSimilarity(entry.issue.title, other.issue.title);
        if (ratio >= ISSUE_NEAR_DUPLICATE_THRESHOLD) {
          pairs.push({ fingerprint: other.issue.fingerprint, ratio });
        }
      }
      pairs.sort(
        (left, right) =>
          right.ratio - left.ratio ||
          (left.fingerprint < right.fingerprint
            ? -1
            : left.fingerprint > right.fingerprint
              ? 1
              : 0),
      );
      return { ...entry, nearDuplicates: pairs };
    });
    withNearDuplicates.sort((left, right) => {
      const leftRegressed = left.issue.state === 'regressed';
      const rightRegressed = right.issue.state === 'regressed';
      if (leftRegressed !== rightRegressed) {
        return leftRegressed ? -1 : 1;
      }
      if (left.issue.count !== right.issue.count) {
        return right.issue.count - left.issue.count;
      }
      if (left.issue.lastSeen !== right.issue.lastSeen) {
        return left.issue.lastSeen < right.issue.lastSeen ? 1 : -1;
      }
      return left.issue.fingerprint < right.issue.fingerprint
        ? -1
        : left.issue.fingerprint > right.issue.fingerprint
          ? 1
          : 0;
    });
    return {
      generatedAt: now.toISOString(),
      openCount: withNearDuplicates.length,
      regressedCount: withNearDuplicates.filter((entry) => entry.issue.state === 'regressed')
        .length,
      entries: withNearDuplicates,
    };
  }

  /**
   * Prunes event detail of closed issues whose last seen time is older
   * than 90 days, keeping their summary row; open issues and recent
   * closed issues keep their events.
   *
   * @param options - Clock and retention override.
   * @returns The pruned issue ids and removed event count.
   * @throws {CutroomError} CR-E9802 when retentionDays is negative or fractional.
   */
  async pruneClosedIssues(
    options: PruneClosedIssuesOptions = {},
  ): Promise<PruneClosedIssuesResult> {
    const retentionDays = nonNegativeInteger(
      options.retentionDays ?? ISSUE_PRUNE_AFTER_DAYS,
      'retentionDays',
      'Pass a whole number of days at or above 0.',
    );
    const now = options.now ?? this.#now();
    const cutoff = now.getTime() - retentionDays * MILLISECONDS_PER_DAY;
    const issues = await this.#store.listIssues();
    const prunedIssueIds: string[] = [];
    let removedEventCount = 0;
    for (const issue of issues) {
      if (!CLOSED_STATE_SET.has(issue.state)) {
        continue;
      }
      if (Date.parse(issue.lastSeen) >= cutoff) {
        continue;
      }
      removedEventCount += await this.#store.deleteEventsForIssue(issue.id);
      prunedIssueIds.push(issue.id);
    }
    prunedIssueIds.sort();
    return { prunedIssueIds, removedEventCount };
  }

  /**
   * Builds the weekly audit reminder for the owners: at most one
   * reminder every 7 days, one notification per unique owner, carrying
   * the open and regressed counts.
   *
   * @param input - Owner ids, clock and optional force flag.
   * @returns Whether a reminder was due, the report and notifications.
   */
  async weeklyAuditReminder(input: WeeklyAuditReminderInput): Promise<WeeklyAuditReminderResult> {
    const now = input.now ?? this.#now();
    const report = await this.audit(now);
    const lastReminder = await this.#store.getMeta(WEEKLY_AUDIT_META_KEY);
    let due = input.force === true || lastReminder === undefined;
    if (!due && lastReminder !== undefined) {
      const lastReminderMs = Date.parse(lastReminder);
      due =
        Number.isNaN(lastReminderMs) ||
        now.getTime() - lastReminderMs >= ISSUE_WEEKLY_AUDIT_DAYS * MILLISECONDS_PER_DAY;
    }
    if (!due) {
      return { due: false, report, notifications: [] };
    }
    const uniqueOwners = [...new Set(input.ownerIds.filter((ownerId) => ownerId.trim() !== ''))];
    if (uniqueOwners.length === 0) {
      // No owner to notify yet: do not stamp the week, so the next call
      // with an owner list still sends this week's reminder.
      return { due: false, report, notifications: [] };
    }
    const createdAt = now.toISOString();
    const text =
      `Weekly issue audit: ${String(report.openCount)} open, ` +
      `${String(report.regressedCount)} regressed. Run cutroom issues audit.`;
    const notifications: IssueNotification[] = uniqueOwners.map((userId) => ({
      userId,
      kind: 'issues.audit',
      ref: 'issues:audit',
      text,
      createdAt,
    }));
    await this.#store.setMeta(WEEKLY_AUDIT_META_KEY, createdAt);
    return { due: true, report, notifications };
  }

  /**
   * Updates one existing issue or throws CR-E9801 when it vanished.
   *
   * @param issueId - Issue to update.
   * @param patch - Fields to set.
   * @returns The updated row.
   */
  async #updateExisting(issueId: string, patch: IssuePatch): Promise<IssueRow> {
    const updated = await this.#store.updateIssue(issueId, patch);
    if (updated === undefined) {
      throw issueNotFound(issueId, 'issue');
    }
    return updated;
  }

  /**
   * Applies a duplicate verdict: checks the primary target, links the
   * duplicate, and folds the duplicate's count, seen times and events
   * into the primary so the audit shows one combined issue.
   *
   * @param issue - Duplicate issue row.
   * @param input - Verdict input carrying the primary id.
   * @returns The updated duplicate row.
   */
  async #markDuplicate(issue: IssueRow, input: IssueVerdictInput): Promise<IssueRow> {
    const primaryId = input.duplicateOf?.trim() ?? '';
    if (primaryId === '' || primaryId === issue.id) {
      throw invalidIssueRequest(
        'A duplicate verdict needs the id of a different primary issue.',
        'Pass --duplicate-of with the id of the issue this one duplicates.',
        { issueId: issue.id, duplicateOf: primaryId },
      );
    }
    const primary = await this.#store.getIssue(primaryId);
    if (primary === undefined) {
      throw issueNotFound(primaryId, 'primary issue');
    }
    if (primary.state === 'duplicate') {
      throw invalidIssueRequest(
        `Issue ${primaryId} is itself a duplicate.`,
        'Point the duplicate at the primary issue instead of another duplicate.',
        { issueId: issue.id, duplicateOf: primaryId },
      );
    }
    const note = input.note?.trim();
    const updatedDuplicate = await this.#updateExisting(issue.id, {
      state: 'duplicate',
      verdictBy: input.actor.userId,
      verdictNote: note === undefined || note === '' ? null : note,
      fixCommit: null,
      fixTest: null,
      duplicateOf: primary.id,
    });
    await this.#updateExisting(primary.id, {
      count: primary.count + issue.count,
      firstSeen: minIso(primary.firstSeen, issue.firstSeen),
      lastSeen: maxIso(primary.lastSeen, issue.lastSeen),
    });
    await this.#store.moveEvents(issue.id, primary.id);
    return updatedDuplicate;
  }
}

/**
 * Exported vocabulary of report kinds re-exported so tests and callers
 * importing the issues module do not reach into `@cutroom/schema`.
 */
export const ISSUE_EVENT_KINDS = ISSUE_REPORT_KINDS;
