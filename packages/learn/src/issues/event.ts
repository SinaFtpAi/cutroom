import { randomUUID } from 'node:crypto';

import { issueError } from './errors.js';
import type { IssueFinding } from './errors.js';
import { fingerprintIssue } from './fingerprint.js';
import { ISSUES_ARGUMENT_CODE, ISSUE_EVENT_SOURCES, ISSUE_REPORT_KINDS } from './vocabularies.js';
import type { IssueEventSource, IssueReportKind } from './vocabularies.js';

/** Finding code shape on an issue event (`CR-E####`, `CR-W####` or `CR-I####`). */
const FINDING_CODE_PATTERN = /^CR-[EWI]\d{4}$/;

/**
 * One complete issue event built from caller input, mirroring the
 * section 16 `IssueEvent` wire shape so fingerprints and sync payloads
 * stay comparable with `@cutwright/core`.
 */
export interface IssueEvent {
  /** Unique event id; minted when absent. */
  id: string;
  /** SHA-256 fingerprint grouping this event into one issue. */
  fingerprint: string;
  /** Where the event came from. */
  source: IssueEventSource;
  /** What kind of event this is. */
  kind: IssueReportKind;
  /** Finding code of the failure, when known. */
  code?: string;
  /** Graph node kind that failed, when known. */
  nodeKind?: string;
  /** Edit folder or id the event belongs to, when known. */
  edit?: string;
  /** Run id the event belongs to, when known. */
  run?: string;
  /** Timeline frame the event points at, when known. */
  frame?: number;
  /** What happened, in plain words. */
  text: string;
  /** Open detail record for the event. */
  data: Record<string, unknown>;
  /** When the event happened (ISO 8601). */
  at: string;
  /** When a sync sent the event, when set. */
  pushedAt?: string;
}

/**
 * Input fields needed to build one complete issue event.
 */
export interface IssueEventBuildInput {
  /** Where the event came from. */
  source: IssueEventSource;
  /** Event kind. */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Finding code, when the event carries one. */
  code?: string;
  /** Graph node kind that failed, when known. */
  nodeKind?: string;
  /** Node version; fingerprint input only. */
  nodeVersion?: string;
  /** Preset family `<creator>/<kind>`; fingerprint input and data copy. */
  presetFamily?: string;
  /** Edit folder or id, when known. */
  edit?: string;
  /** Run id, when known. */
  run?: string;
  /** Timeline frame, when known. */
  frame?: number;
  /** Open detail record, when known. */
  data?: Readonly<Record<string, unknown>>;
  /** Sync timestamp, when re-recording an event. */
  pushedAt?: string;
}

/**
 * Builds the CR-E4703 error for one rejected event field.
 *
 * @param path - Field path that failed validation.
 * @param detail - What is wrong with the field.
 * @returns The error to throw.
 */
function invalidEvent(path: string, detail: string): Error {
  return issueError(
    ISSUES_ARGUMENT_CODE,
    `The issue event is invalid at ${path}: ${detail}.`,
    'Pass a valid section 16 issue event: a known source and kind, non-empty text, and a whole frame when set.',
    { path },
  );
}

/**
 * Tests whether a value is a non-empty string.
 *
 * @param value - Value to check.
 * @returns True for a string with at least one character.
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Validates the identity and header fields of one event before it is
 * stored or fingerprinted.
 *
 * @param event - Event candidate.
 */
function validateEventHeader(event: IssueEvent): void {
  if (!isNonEmptyString(event.id)) {
    throw invalidEvent('id', 'the id must be a non-empty string');
  }
  if (!/^[0-9a-f]{64}$/u.test(event.fingerprint)) {
    throw invalidEvent('fingerprint', 'the fingerprint must be 64 lowercase hex characters');
  }
  if (!(ISSUE_EVENT_SOURCES as readonly string[]).includes(event.source)) {
    throw invalidEvent('source', `unknown source '${event.source}'`);
  }
  if (!(ISSUE_REPORT_KINDS as readonly string[]).includes(event.kind)) {
    throw invalidEvent('kind', `unknown kind '${event.kind}'`);
  }
  if (!isNonEmptyString(event.at)) {
    throw invalidEvent('at', 'the timestamp must be a non-empty string');
  }
}

/**
 * Validates the optional attributes and body of one event candidate.
 *
 * @param event - Event candidate.
 */
function validateEventFields(event: IssueEvent): void {
  if (event.code !== undefined && !FINDING_CODE_PATTERN.test(event.code)) {
    throw invalidEvent('code', `'${event.code}' is not a finding code`);
  }
  for (const [field, value] of [
    ['nodeKind', event.nodeKind],
    ['edit', event.edit],
    ['run', event.run],
  ] as const) {
    if (value !== undefined && !isNonEmptyString(value)) {
      throw invalidEvent(field, 'the value must not be empty');
    }
  }
  if (event.frame !== undefined && (!Number.isInteger(event.frame) || event.frame < 0)) {
    throw invalidEvent('frame', 'the frame must be a whole number at or above 0');
  }
  if (!isNonEmptyString(event.text)) {
    throw invalidEvent('text', 'the text must not be empty');
  }
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw invalidEvent('data', 'data must be a JSON object');
  }
}

/**
 * Builds one complete issue event from caller input, validates it
 * against the section 16 rules, and fingerprints it.
 *
 * @param input - Event fields supplied by the caller.
 * @param options - Id and timestamp overrides; tests pass fixed values.
 * @returns The validated event.
 * @throws {Error} CR-E4703 when a field fails the section 16 rules.
 */
export function makeIssueEvent(
  input: IssueEventBuildInput,
  options: { id?: string; at?: string } = {},
): IssueEvent {
  const data: Record<string, unknown> = {
    ...(input.data ?? {}),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
  };
  const event: IssueEvent = {
    id: options.id ?? randomUUID(),
    fingerprint: fingerprintIssue({
      message: input.text,
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
      ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
      ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
    }),
    source: input.source,
    kind: input.kind,
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.edit === undefined ? {} : { edit: input.edit }),
    ...(input.run === undefined ? {} : { run: input.run }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    text: input.text,
    data,
    at: options.at ?? new Date().toISOString(),
    ...(input.pushedAt === undefined ? {} : { pushedAt: input.pushedAt }),
  };
  validateEventHeader(event);
  validateEventFields(event);
  return event;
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
  /** Edit id the findings belong to, when known. */
  edit?: string;
  /** Run id the findings belong to, when known. */
  run?: string;
}

/**
 * One event input produced from a finding; mirrors the core helper
 * shape used by automatic issue sources.
 */
export interface IssueFindingEventInput {
  /** Where the event came from. */
  source: IssueEventSource;
  /** Event kind. */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Finding code of the failure. */
  code: string;
  /** Graph node kind, when known. */
  nodeKind?: string;
  /** Node version, when known; fingerprint input only. */
  nodeVersion?: string;
  /** Preset family, when known. */
  presetFamily?: string;
  /** Edit id, when known. */
  edit?: string;
  /** Run id, when known. */
  run?: string;
  /** Timeline frame the finding points at, when known. */
  frame?: number;
  /** Open detail record carrying the finding hint and location. */
  data: Record<string, unknown>;
}

/**
 * Converts one finding into one issue event input: the code and message
 * come from the finding, the frame from its location, and the finding's
 * data plus its hint ride in `data`.
 *
 * @param findingItem - Finding to convert.
 * @param context - Shared source, kind and run context.
 * @returns The event input for this finding.
 */
function issueEventInputForFinding(
  findingItem: IssueFinding,
  context: IssueFindingContext,
): IssueFindingEventInput {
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
 * code: when several occurrences share a code, the first occurrence
 * carries the event and later ones fold into it.
 *
 * @param findings - Findings of one run, in collection order.
 * @param context - Shared source, kind and run context.
 * @returns One event input per distinct code, in first-seen order.
 */
export function issueEventInputsForFindings(
  findings: readonly IssueFinding[],
  context: IssueFindingContext,
): IssueFindingEventInput[] {
  const seenCodes = new Set<string>();
  const inputs: IssueFindingEventInput[] = [];
  for (const findingItem of findings) {
    if (seenCodes.has(findingItem.code)) {
      continue;
    }
    seenCodes.add(findingItem.code);
    inputs.push(issueEventInputForFinding(findingItem, context));
  }
  return inputs;
}
