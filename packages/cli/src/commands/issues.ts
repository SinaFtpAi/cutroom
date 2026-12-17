import { CutwrightError, ISSUES_ARGUMENT_CODE, finding, groupIssueEvents } from '@cutwright/core';
import type { Finding, IssueGroup } from '@cutwright/core';
import type { IssueEvent } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { compareIssueTimestamps } from './issues-time.js';
import { resolveIssueStore } from './issues-store.js';
import type { IssueStoreResolution } from './issues-store.js';

export { issuesAuditCommand } from './issues-audit.js';
export type { IssuesAuditArgs } from './issues-audit.js';
export { issuesCloseCommand } from './issues-close.js';
export type { IssuesCloseArgs } from './issues-close.js';
export {
  IssueAuditEntrySchema,
  IssuesAuditResultSchema,
  IssuesCloseResultSchema,
  IssuesListResultSchema,
  IssueShowResultSchema,
  type IssueAuditEntry,
} from './issues-schemas.js';
export { resolveIssueStore };
export type { IssueStoreResolution };

/**
 * `cutwright issues list` and `cutwright issues show` (P7.09): local
 * workspace issue grouping, fingerprint lookup and event listing.
 */

/**
 * Formats one issue group as its human list lines: fingerprint,
 * count, code and title on one line, then one line per
 * near-duplicate group under it.
 *
 * @param group - Group to format.
 * @returns The group's human lines.
 */
function formatIssueGroup(group: IssueGroup): string[] {
  const codePart = group.code === undefined ? '' : ` ${group.code}`;
  const lines = [
    `${group.fingerprint.slice(0, 12)}  x${String(group.count)}${codePart}  ${group.title}  ` +
      `(first ${group.firstSeen}, last ${group.lastSeen})`,
  ];
  for (const pair of group.nearDuplicates) {
    lines.push(
      `  near-duplicate of ${pair.fingerprint.slice(0, 12)} (ratio ${pair.ratio.toFixed(2)})`,
    );
  }
  return lines;
}

/**
 * Runs `cutwright issues list`: groups the workspace issue events by
 * fingerprint with count, first and last seen, and prints
 * near-duplicate titles under each group.
 *
 * @param context - Run context.
 * @returns The outcome: the groups, or the findings that stopped it.
 */
export async function issuesListCommand(context: CommandContext): Promise<CommandOutcome> {
  const command = 'issues list';
  const resolution = resolveIssueStore(context);
  if (!resolution.ok) {
    return { command, findings: resolution.findings };
  }
  let events: IssueEvent[];
  try {
    events = await resolution.store.readAll();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  const groups = groupIssueEvents(events);
  return {
    command,
    result: { issues: groups },
    findings: [],
    humanLines: groups.flatMap((group) => formatIssueGroup(group)),
  };
}

/**
 * Shortest fingerprint prefix `issues show` accepts. `issues list`
 * prints 12 characters; 8 keeps short typed ids usable while staying
 * long enough (32 bits) that an accidental clash is rare.
 */
const MIN_FINGERPRINT_PREFIX = 8;

/** Lowercase hex, the alphabet of every issue fingerprint. */
const HEX_PREFIX_PATTERN = /^[0-9a-f]+$/u;

/**
 * Finds the groups whose fingerprint starts with `id`. An id shorter
 * than {@link MIN_FINGERPRINT_PREFIX} or not lowercase hex matches
 * nothing, so a short word never selects a group by accident.
 *
 * @param groups - Every issue group in the workspace.
 * @param id - Id as typed (case-folded to match the hex fingerprints).
 * @returns The matching groups; more than one means the prefix is ambiguous.
 */
function fingerprintPrefixMatches(groups: readonly IssueGroup[], id: string): IssueGroup[] {
  const prefix = id.toLowerCase();
  if (prefix.length < MIN_FINGERPRINT_PREFIX || !HEX_PREFIX_PATTERN.test(prefix)) {
    return [];
  }
  return groups.filter((group) => group.fingerprint.startsWith(prefix));
}

/**
 * Builds the finding for a fingerprint prefix shared by several groups.
 *
 * @param id - Id as typed.
 * @param candidates - Matching fingerprints.
 * @returns The refusal finding.
 */
function ambiguousIdFinding(id: string, candidates: readonly string[]): Finding {
  return finding(ISSUES_ARGUMENT_CODE, {
    message:
      `Id '${id}' matches ${String(candidates.length)} issue groups: ` +
      `${candidates.join(', ')}.`,
    hint: 'Give more characters of the fingerprint so only one group matches.',
    data: { id, candidates },
  });
}

/**
 * Builds the finding for an id that matches no group or event.
 *
 * @param id - Id as typed.
 * @returns The refusal finding.
 */
function missingIdFinding(id: string): Finding {
  return finding(ISSUES_ARGUMENT_CODE, {
    message: `No issue group or event has id '${id}'.`,
    hint:
      'Run cutwright issues list to see the issue fingerprints, then show one of them ' +
      `(the full fingerprint, or its first ${String(MIN_FINGERPRINT_PREFIX)} or more characters).`,
    data: { id },
  });
}

/** Selection of one issue group and the events `issues show` prints. */
interface IssueShowSelection {
  /** Matching group. */
  group: IssueGroup;
  /** Events to print, oldest first by instant. */
  events: IssueEvent[];
}

/**
 * Resolves one `issues show` id in order: full fingerprint, then event
 * id, then a unique fingerprint prefix.
 *
 * @param events - Every workspace issue event.
 * @param groups - Every workspace issue group.
 * @param id - Id as typed.
 * @returns The selected group and events, or refusal findings.
 */
function selectIssueShow(
  events: readonly IssueEvent[],
  groups: readonly IssueGroup[],
  id: string,
): IssueShowSelection | { findings: Finding[] } {
  const exactGroup = groups.find((group) => group.fingerprint === id);
  const matchedByEventId =
    exactGroup === undefined ? events.find((event) => event.id === id) : undefined;
  const prefixMatches =
    exactGroup === undefined && matchedByEventId === undefined
      ? fingerprintPrefixMatches(groups, id)
      : [];
  if (prefixMatches.length > 1) {
    return {
      findings: [
        ambiguousIdFinding(
          id,
          prefixMatches.map((group) => group.fingerprint),
        ),
      ],
    };
  }
  // Lookup order: full fingerprint, then event id, then a unique prefix.
  const fingerprintGroup = exactGroup ?? prefixMatches[0];
  const group =
    fingerprintGroup ??
    (matchedByEventId === undefined
      ? undefined
      : groups.find((candidate) => candidate.fingerprint === matchedByEventId.fingerprint));
  if (group === undefined) {
    return { findings: [missingIdFinding(id)] };
  }
  const matchedEvents =
    fingerprintGroup !== undefined
      ? events
          .filter((event) => event.fingerprint === group.fingerprint)
          .sort((left, right) => compareIssueTimestamps(left.at, right.at))
      : matchedByEventId === undefined
        ? []
        : [matchedByEventId];
  return { group, events: matchedEvents };
}

/**
 * Runs `cutwright issues show <id>`: lists the events of one issue
 * group. The id is a fingerprint (the whole group), a unique
 * fingerprint prefix of at least 8 hex characters (such as the 12
 * `issues list` prints), or one event's id (that single event,
 * inside its group). A full fingerprint wins, then an event id, then
 * a prefix; a prefix shared by several groups fails with the
 * candidates listed.
 *
 * @param args - Issue group fingerprint or event id as given.
 * @param context - Run context.
 * @returns The outcome: the group and its matched events, or findings.
 */
export async function issuesShowCommand(
  args: { id: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'issues show';
  const resolution = resolveIssueStore(context);
  if (!resolution.ok) {
    return { command, findings: resolution.findings };
  }
  let events: IssueEvent[];
  try {
    events = await resolution.store.readAll();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  const selection = selectIssueShow(events, groupIssueEvents(events), args.id);
  if ('findings' in selection) {
    return { command, findings: selection.findings };
  }
  const { group, events: matchedEvents } = selection;
  return {
    command,
    result: { issue: group, events: matchedEvents },
    findings: [],
    humanLines: [
      `${group.fingerprint.slice(0, 12)}  x${String(group.count)}  ${group.title}`,
      ...matchedEvents.map(
        (event) => `  ${event.at}  ${event.source}/${event.kind}  ${event.text}`,
      ),
    ],
  };
}
