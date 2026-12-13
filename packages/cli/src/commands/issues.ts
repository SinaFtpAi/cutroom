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
 * Runs `cutroom issues show <id>`: lists the events of one issue
 * group. The id is a fingerprint (the whole group) or one event's
 * id (that single event, inside its group).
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
  const fingerprintGroup = groups.find((group) => group.fingerprint === args.id);
  const matchedByEventId = events.find((event) => event.id === args.id);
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
          hint: 'Run cutroom issues list to see the issue fingerprints, then show one of them.',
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
