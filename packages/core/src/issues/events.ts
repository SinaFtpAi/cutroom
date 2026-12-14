import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { IssueEventSchema } from '@cutroom/schema';
import type { IssueEvent, IssueEventSource, IssueReportKind } from '@cutroom/schema';

import { CutroomError, finding, stripUndefinedValues } from '../findings.js';
import type { Finding } from '../findings.js';
import { fingerprintIssue } from './fingerprint.js';
import type { IssueFingerprintInput } from './fingerprint.js';

/**
 * Finding code for an issue event the factory rejects (task P7.09,
 * `E47xx` range): a bad kind, an empty text, or a malformed field the
 * section 16 schema refuses.
 */
export const ISSUES_ARGUMENT_CODE = 'CR-E4703' as const;

/**
 * Ratio at or above which two issue titles count as near-duplicates
 * (factory section 7, the `lessons.py` model): display only, no
 * groups merge.
 */
export const ISSUE_NEAR_DUPLICATE_THRESHOLD = 0.8;

/**
 * What a caller supplies when recording one issue event. The factory
 * adds the id, the timestamp and the fingerprint; `nodeVersion` and
 * `presetFamily` feed only the fingerprint and are not stored as
 * event fields (the preset family also lands in `data`).
 *
 * This is the recorder's input. The agent `report` contract is the
 * separate `IssueEventInput` in `extensions/agent.ts`; the server
 * completes that one into this shape with `source: 'agent'`.
 */
export interface IssueRecordInput {
  /** Where the event comes from (run, qa, judge, agent, person, sync). */
  source: IssueEventSource;
  /** Event kind (a kit report kind, or `crash` for a thrown failure). */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Finding code of the failure, when it has one. */
  code?: string;
  /** Graph node kind that failed, when known. */
  nodeKind?: string;
  /** Version of the node kind; fingerprint input only. */
  nodeVersion?: string;
  /** Preset family `<creator>/<kind>`; fingerprint input, kept in `data`. */
  presetFamily?: string;
  /** Edit folder or edit id the event belongs to, when known. */
  edit?: string;
  /** Run id the event belongs to, when known. */
  run?: string;
  /** Timeline frame the event points at, when known. */
  frame?: number;
  /** Open detail record; defaults to an empty record. */
  data?: Record<string, unknown>;
  /** ISO timestamp a sync already stamped, when re-recording an event. */
  pushedAt?: string;
}

/**
 * Receiver for recorded issue events: the executor hands each event
 * it records to the sink it was given, so issue capture never owns
 * the run's filesystem decisions (the caller binds the sink to the
 * workspace store).
 */
export interface IssueEventSink {
  /**
   * Records one issue event.
   *
   * @param event - The event to record.
   */
  record(event: IssueEvent): Promise<void>;
}

/**
 * Builds the CR-E4703 error for one rejected event input.
 *
 * @param message - What is wrong with the input, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function issueArgumentError(message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding(ISSUES_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds one complete issue event from caller input: mints an id,
 * stamps the recording time, fingerprints the failure (section 16),
 * and validates the result through the section 16 schema before
 * anyone trusts it. The preset family rides in `data` (the event
 * shape has no field for it), preserving the fingerprint input for
 * later grouping.
 *
 * @param input - Event fields the caller knows.
 * @param options - Id and timestamp overrides; tests pass fixed values.
 * @returns The complete validated event.
 * @throws {CutroomError} CR-E4703 when the input does not satisfy the
 *   section 16 schema (an unknown kind, an empty text, a bad frame).
 */
export function makeIssueEvent(
  input: IssueRecordInput,
  options: { id?: string; at?: string } = {},
): IssueEvent {
  const fingerprintInput: IssueFingerprintInput = {
    message: input.text,
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
  };
  const data: Record<string, unknown> = {
    ...(input.data ?? {}),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
  };
  const candidate: Record<string, unknown> = {
    id: options.id ?? randomUUID(),
    fingerprint: fingerprintIssue(fingerprintInput),
    source: input.source,
    kind: input.kind,
    text: input.text,
    data,
    at: options.at ?? new Date().toISOString(),
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.edit === undefined ? {} : { edit: input.edit }),
    ...(input.run === undefined ? {} : { run: input.run }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    ...(input.pushedAt === undefined ? {} : { pushedAt: input.pushedAt }),
  };
  const parsed = IssueEventSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const issuePath = firstIssue?.path.join('.') ?? 'event';
    throw issueArgumentError(
      `The issue event is invalid at ${issuePath}: ${firstIssue?.message ?? 'unknown problem'}.`,
      { path: issuePath },
    );
  }
  // Zod spells absent optionals as undefined; strip them so the event
  // carries only the fields that were actually set (exact optionals).
  return stripUndefinedValues(parsed.data) as IssueEvent;
}

/**
 * Context shared by every event converted from one run's findings.
 */
export interface IssueFindingContext {
  /** Source stamped on every converted event. */
  source: IssueEventSource;
  /** Kind stamped on every converted event. */
  kind: IssueReportKind;
  /** Node kind, when the findings all come from that kind. */
  nodeKind?: string;
  /** Node kind version, when known; fingerprint input only. */
  nodeVersion?: string;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily?: string;
  /** Edit folder the findings belong to, when known. */
  edit?: string;
  /** Run id the findings belong to, when known. */
  run?: string;
}

/**
 * Converts one finding into one issue event input: the code and
 * message come from the finding, the frame from its location when
 * the context gives none, and the finding's own data plus its hint
 * ride in `data` so the event keeps the exact fix.
 *
 * @param findingItem - Finding to convert.
 * @param context - Shared source, kind and run context.
 * @returns The event input for this finding.
 */
export function issueEventInputForFinding(
  findingItem: Finding,
  context: IssueFindingContext,
): IssueRecordInput {
  const frame = findingItem.location?.frame;
  return {
    source: context.source,
    kind: context.kind,
    text: findingItem.message,
    code: findingItem.code,
    ...(context.nodeKind === undefined ? {} : { nodeKind: context.nodeKind }),
    ...(context.nodeVersion === undefined ? {} : { nodeVersion: context.nodeVersion }),
    ...(context.presetFamily === undefined ? {} : { presetFamily: context.presetFamily }),
    ...(context.edit === undefined ? {} : { edit: context.edit }),
    ...(context.run === undefined ? {} : { run: context.run }),
    ...(frame === undefined ? {} : { frame }),
    data: {
      ...(findingItem.data ?? {}),
      hint: findingItem.hint,
      ...(findingItem.location === undefined ? {} : { location: findingItem.location }),
    },
  };
}

/**
 * Converts a run's findings into issue event inputs, one per finding
 * code (task P7.09 step 4): when several occurrences share a code,
 * the first occurrence carries the event, and later ones fold into
 * it instead of flooding the store.
 *
 * @param findings - Findings of one run, in collection order.
 * @param context - Shared source, kind and run context.
 * @returns One event input per distinct code, in first-seen order.
 */
export function issueEventInputsForFindings(
  findings: readonly Finding[],
  context: IssueFindingContext,
): IssueRecordInput[] {
  const seenCodes = new Set<string>();
  const inputs: IssueRecordInput[] = [];
  for (const findingItem of findings) {
    if (seenCodes.has(findingItem.code)) {
      continue;
    }
    seenCodes.add(findingItem.code);
    inputs.push(issueEventInputForFinding(findingItem, context));
  }
  return inputs;
}

/**
 * One fingerprint group: every event sharing one fingerprint, with
 * its count and first/last seen times (factory section 7 step 2).
 * `title` is the earliest event's text. Near-duplicate groups (title
 * similarity at or above {@link ISSUE_NEAR_DUPLICATE_THRESHOLD}) are
 * named so a reader can merge them by hand; grouping never merges.
 */
export interface IssueGroup {
  /** Fingerprint every event in the group shares. */
  fingerprint: string;
  /** Earliest event's text. */
  title: string;
  /** Finding code of the group, when any event carries one. */
  code?: string;
  /** Node kind of the group, when any event carries one. */
  nodeKind?: string;
  /** Preset family of the group, when any event recorded one in `data`. */
  presetFamily?: string;
  /** Number of events in the group. */
  count: number;
  /** Timestamp of the earliest event. */
  firstSeen: string;
  /** Timestamp of the latest event. */
  lastSeen: string;
  /** Distinct edit folders or ids the events name, sorted. */
  edits: string[];
  /** Near-duplicate groups by title similarity, best ratio first. */
  nearDuplicates: readonly { fingerprint: string; ratio: number }[];
}

/**
 * Builds the boundary schema for one {@link IssueGroup}, for
 * validating `cutroom issues list --json` output (task P7.09 done
 * criteria). The core grouping code builds plain values; this schema
 * is the contract consumers check.
 */
export const IssueGroupSchema = z.strictObject({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().min(1),
  code: z
    .string()
    .regex(/^CR-[EWI]\d{4}$/)
    .optional(),
  nodeKind: z.string().min(1).optional(),
  presetFamily: z.string().min(1).optional(),
  count: z.number().int().positive(),
  firstSeen: z.string().min(1),
  lastSeen: z.string().min(1),
  edits: z.array(z.string().min(1)),
  nearDuplicates: z.array(
    z.strictObject({
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      ratio: z.number().min(0).max(1),
    }),
  ),
});

/**
 * Normalises one title for similarity comparison the way
 * `lessons.py` does: lowercase, then collapse every whitespace run
 * to one space.
 *
 * @param title - Title to normalise.
 * @returns The normalised title.
 */
function normaliseTitle(title: string): string {
  return title.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * One longest contiguous match between two title ranges: start
 * indexes into each title and the match length.
 */
interface TitleMatch {
  firstStart: number;
  secondStart: number;
  length: number;
}

/**
 * Finds the longest contiguous block shared by two title ranges
 * (the core of difflib's SequenceMatcher, dynamic programming over
 * the shorter window). Ties keep the earliest block in the first
 * title, then the earliest in the second, matching difflib.
 *
 * @param firstTitle - First normalised title.
 * @param secondTitle - Second normalised title.
 * @param firstLow - First window start (inclusive).
 * @param firstHigh - First window end (exclusive).
 * @param secondLow - Second window start (inclusive).
 * @param secondHigh - Second window end (exclusive).
 * @returns The longest shared block, length 0 when there is none.
 */
function longestTitleMatch(
  firstTitle: string,
  secondTitle: string,
  firstLow: number,
  firstHigh: number,
  secondLow: number,
  secondHigh: number,
): TitleMatch {
  let best: TitleMatch = { firstStart: firstLow, secondStart: secondLow, length: 0 };
  // Row of longest common suffix lengths ending at the previous
  // first-title character, keyed by second-title index.
  let previousRow = new Map<number, number>();
  for (let firstIndex = firstLow; firstIndex < firstHigh; firstIndex += 1) {
    const currentRow = new Map<number, number>();
    for (let secondIndex = secondLow; secondIndex < secondHigh; secondIndex += 1) {
      if (firstTitle[firstIndex] !== secondTitle[secondIndex]) {
        continue;
      }
      const length = (previousRow.get(secondIndex - 1) ?? 0) + 1;
      currentRow.set(secondIndex, length);
      if (length > best.length) {
        best = {
          firstStart: firstIndex - length + 1,
          secondStart: secondIndex - length + 1,
          length,
        };
      }
    }
    previousRow = currentRow;
  }
  return best;
}

/**
 * Counts the matched characters between two title ranges the way
 * difflib's matching blocks do: the longest shared block, plus the
 * matches in the ranges before and after it.
 *
 * @param firstTitle - First normalised title.
 * @param secondTitle - Second normalised title.
 * @param firstLow - First window start (inclusive).
 * @param firstHigh - First window end (exclusive).
 * @param secondLow - Second window start (inclusive).
 * @param secondHigh - Second window end (exclusive).
 * @returns The number of matched characters.
 */
function countTitleMatches(
  firstTitle: string,
  secondTitle: string,
  firstLow: number,
  firstHigh: number,
  secondLow: number,
  secondHigh: number,
): number {
  const match = longestTitleMatch(
    firstTitle,
    secondTitle,
    firstLow,
    firstHigh,
    secondLow,
    secondHigh,
  );
  if (match.length === 0) {
    return 0;
  }
  const beforeCount = countTitleMatches(
    firstTitle,
    secondTitle,
    firstLow,
    match.firstStart,
    secondLow,
    match.secondStart,
  );
  const afterCount = countTitleMatches(
    firstTitle,
    secondTitle,
    match.firstStart + match.length,
    firstHigh,
    match.secondStart + match.length,
    secondHigh,
  );
  return match.length + beforeCount + afterCount;
}

/**
 * Scores two issue titles by SequenceMatcher-style similarity (the
 * `lessons.py` near-duplicate model, factory section 7): twice the
 * matched characters over the combined length, after lowercasing
 * and collapsing whitespace. Identical titles score 1; two empty
 * titles score 1; one empty title scores 0.
 *
 * @param firstTitle - First issue title.
 * @param secondTitle - Second issue title.
 * @returns The similarity ratio between 0 and 1.
 */
export function issueTitleSimilarity(firstTitle: string, secondTitle: string): number {
  const first = normaliseTitle(firstTitle);
  const second = normaliseTitle(secondTitle);
  const totalLength = first.length + second.length;
  if (totalLength === 0) {
    return 1;
  }
  if (first.length === 0 || second.length === 0) {
    return 0;
  }
  const matches = countTitleMatches(first, second, 0, first.length, 0, second.length);
  return (2 * matches) / totalLength;
}

/**
 * Groups issue events by fingerprint (factory section 7 step 2):
 * one group per fingerprint with its count, first and last seen
 * times, affected edits, and the first code, node kind and preset
 * family any event in the group carries. Groups sort by count
 * descending, then first seen, then fingerprint, so the most
 * repeated issue leads. Near-duplicate groups (title similarity at
 * or above {@link ISSUE_NEAR_DUPLICATE_THRESHOLD}) are named on each
 * group; nothing merges.
 *
 * @param events - Events to group, in any order.
 * @returns The groups, most repeated first.
 */
export function groupIssueEvents(events: readonly IssueEvent[]): IssueGroup[] {
  const eventsByFingerprint = new Map<string, IssueEvent[]>();
  for (const event of events) {
    const groupEvents = eventsByFingerprint.get(event.fingerprint) ?? [];
    groupEvents.push(event);
    eventsByFingerprint.set(event.fingerprint, groupEvents);
  }
  const groups: IssueGroup[] = [];
  for (const [fingerprint, groupEvents] of eventsByFingerprint) {
    const sortedEvents = [...groupEvents].sort((left, right) =>
      left.at < right.at ? -1 : left.at > right.at ? 1 : 0,
    );
    const [earliestEvent] = sortedEvents;
    if (earliestEvent === undefined) {
      continue;
    }
    const latestEvent = sortedEvents[sortedEvents.length - 1] ?? earliestEvent;
    const firstWithCode = sortedEvents.find((event) => event.code !== undefined);
    const firstWithNodeKind = sortedEvents.find((event) => event.nodeKind !== undefined);
    const presetFamilyEvent = sortedEvents.find(
      (event) => typeof event.data.presetFamily === 'string',
    );
    const presetFamilyValue = presetFamilyEvent?.data.presetFamily;
    const edits = [
      ...new Set(
        sortedEvents
          .map((event) => event.edit)
          .filter((edit): edit is string => edit !== undefined),
      ),
    ].sort();
    groups.push({
      fingerprint,
      title: earliestEvent.text,
      ...(firstWithCode?.code === undefined ? {} : { code: firstWithCode.code }),
      ...(firstWithNodeKind?.nodeKind === undefined
        ? {}
        : { nodeKind: firstWithNodeKind.nodeKind }),
      ...(typeof presetFamilyValue === 'string' && presetFamilyValue !== ''
        ? { presetFamily: presetFamilyValue }
        : {}),
      count: sortedEvents.length,
      firstSeen: earliestEvent.at,
      lastSeen: latestEvent.at,
      edits,
      nearDuplicates: [],
    });
  }
  // Fill near-duplicates after every title is known: each pair at or
  // above the threshold names the other group, best ratio first.
  for (const group of groups) {
    const pairs: { fingerprint: string; ratio: number }[] = [];
    for (const otherGroup of groups) {
      if (otherGroup.fingerprint === group.fingerprint) {
        continue;
      }
      const ratio = issueTitleSimilarity(group.title, otherGroup.title);
      if (ratio >= ISSUE_NEAR_DUPLICATE_THRESHOLD) {
        pairs.push({ fingerprint: otherGroup.fingerprint, ratio });
      }
    }
    pairs.sort(
      (left, right) =>
        right.ratio - left.ratio ||
        (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0),
    );
    group.nearDuplicates = pairs;
  }
  groups.sort(
    (left, right) =>
      right.count - left.count ||
      (left.firstSeen < right.firstSeen ? -1 : left.firstSeen > right.firstSeen ? 1 : 0) ||
      (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0),
  );
  return groups;
}
