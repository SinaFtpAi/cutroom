import { resolve } from 'node:path';

import {
  CutroomError,
  ISSUES_ARGUMENT_CODE,
  IssueGroupSchema,
  IssueStore,
  finding,
  groupIssueEvents,
} from '@cutroom/core';
import type { Finding, IssueGroup } from '@cutroom/core';
import { IssueEventSchema } from '@cutroom/schema';
import type { IssueEvent } from '@cutroom/schema';
import { z } from 'zod';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace } from './preset.js';

/**
 * Result of `cutroom issues list --json`: the fingerprint groups.
 * The envelope test validates command output against this schema
 * (task P7.09 done criteria).
 */
export const IssuesListResultSchema = z.strictObject({
  issues: z.array(IssueGroupSchema),
});

/**
 * Result of `cutroom issues show --json`: one group plus the events
 * the id matched (the whole group by fingerprint, one event by id).
 */
export const IssueShowResultSchema = z.strictObject({
  issue: IssueGroupSchema,
  events: z.array(IssueEventSchema),
});

/**
 * Result of locating the workspace issue store: the store, or every
 * finding that stopped the workspace search.
 */
export type IssueStoreResolution =
  { ok: true; store: IssueStore } | { ok: false; findings: Finding[] };

/**
 * Finds the workspace for issue commands and opens its store: the
 * `--workspace` folder when given, otherwise the first workspace at
 * or above the working directory. Shared by `report` and `issues` so
 * both read and write the same file.
 *
 * @param context - Run context (cwd, workspace, environment).
 * @returns The store, or the findings that stopped the search.
 */
export function resolveIssueStore(context: CommandContext): IssueStoreResolution {
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(context.cwd, explicitDir, context.env);
  if (!workspaceLoad.ok) {
    return workspaceLoad;
  }
  return { ok: true, store: new IssueStore(workspaceLoad.workspace.dir) };
}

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
 * Runs `cutroom issues list`: groups the workspace issue events by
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
    if (error instanceof CutroomError) {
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
 * Runs `cutroom issues show <id>`: lists the events of one issue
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
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  const groups = groupIssueEvents(events);
  const exactGroup = groups.find((group) => group.fingerprint === args.id);
  const matchedByEventId =
    exactGroup === undefined ? events.find((event) => event.id === args.id) : undefined;
  const prefixMatches =
    exactGroup === undefined && matchedByEventId === undefined
      ? fingerprintPrefixMatches(groups, args.id)
      : [];
  if (prefixMatches.length > 1) {
    const candidates = prefixMatches.map((candidate) => candidate.fingerprint);
    return {
      command,
      findings: [
        finding(ISSUES_ARGUMENT_CODE, {
          message:
            `Id '${args.id}' matches ${String(candidates.length)} issue groups: ` +
            `${candidates.join(', ')}.`,
          hint: 'Give more characters of the fingerprint so only one group matches.',
          data: { id: args.id, candidates },
        }),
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
    return {
      command,
      findings: [
        finding(ISSUES_ARGUMENT_CODE, {
          message: `No issue group or event has id '${args.id}'.`,
          hint:
            'Run cutroom issues list to see the issue fingerprints, then show one of them ' +
            `(the full fingerprint, or its first ${String(MIN_FINGERPRINT_PREFIX)} or more characters).`,
          data: { id: args.id },
        }),
      ],
    };
  }
  const matchedEvents =
    fingerprintGroup !== undefined
      ? events
          .filter((event) => event.fingerprint === group.fingerprint)
          .sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0))
      : matchedByEventId === undefined
        ? []
        : [matchedByEventId];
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
