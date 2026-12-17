import {
  CutwrightError,
  ISSUE_NEAR_DUPLICATE_THRESHOLD,
  groupIssueEvents,
  issueTitleSimilarity,
} from '@cutwright/core';
import type { IssueGroup } from '@cutwright/core';
import type { IssueEvent } from '@cutwright/schema';
import { z } from 'zod';

import type { CommandContext, CommandOutcome } from '../render.js';
import type { IssueAuditEntry, ServerIssueRow } from './issues-schemas.js';
import { ServerIssueRowSchema } from './issues-schemas.js';
import { callIssueServer, issueServerAccess, serverIssueFinding } from './issues-server.js';
import { resolveIssueStore } from './issues-store.js';
import { issueTimestampMs } from './issues-time.js';
import { ISSUE_OPEN_STATES } from './issues-vocabulary.js';

/**
 * `cutwright issues audit` (P13.03): builds the local workspace audit from
 * issue events, or fetches the server's issues and orders both by
 * regressed first, then count, then last seen instant.
 */

/** Arguments of {@link issuesAuditCommand}: `--server` selects server mode. */
export interface IssuesAuditArgs {
  /** `--server <url>` value; absent audits the workspace issues file. */
  server?: string | undefined;
}

/** Open state membership set for server-row filtering. */
const OPEN_STATE_SET = new Set<string>(ISSUE_OPEN_STATES);

/**
 * Orders audit entries regressed first, then count descending, then
 * last seen descending by instant, then fingerprint, for both local and
 * server audits.
 *
 * @param left - First entry.
 * @param right - Second entry.
 * @returns Negative when left sorts first.
 */
function compareAuditEntries(left: IssueAuditEntry, right: IssueAuditEntry): number {
  const leftRegressed = left.state === 'regressed';
  const rightRegressed = right.state === 'regressed';
  if (leftRegressed !== rightRegressed) {
    return leftRegressed ? -1 : 1;
  }
  if (left.count !== right.count) {
    return right.count - left.count;
  }
  const leftLast = issueTimestampMs(left.lastSeen);
  const rightLast = issueTimestampMs(right.lastSeen);
  if (leftLast !== rightLast) {
    return rightLast - leftLast;
  }
  return left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0;
}

/**
 * Adds near-duplicate pairs to audit entries from their titles, using
 * the shared SequenceMatcher-style similarity threshold.
 *
 * @param entries - Entries without near-duplicates filled.
 * @returns Entries with near-duplicates filled and sorted pairs.
 */
function attachNearDuplicates(entries: readonly IssueAuditEntry[]): IssueAuditEntry[] {
  return entries.map((entry) => {
    const pairs: { fingerprint: string; ratio: number }[] = [];
    for (const other of entries) {
      if (other.fingerprint === entry.fingerprint) {
        continue;
      }
      const ratio = issueTitleSimilarity(entry.title, other.title);
      if (ratio >= ISSUE_NEAR_DUPLICATE_THRESHOLD) {
        pairs.push({ fingerprint: other.fingerprint, ratio });
      }
    }
    pairs.sort(
      (left, right) =>
        right.ratio - left.ratio ||
        (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0),
    );
    return { ...entry, nearDuplicates: pairs };
  });
}

/**
 * Formats one audit entry as its human lines: fingerprint, count, code
 * and title, then near-duplicate lines and the idea owner marker.
 *
 * @param entry - Audit entry to format.
 * @returns The human lines for this entry.
 */
function formatAuditEntry(entry: IssueAuditEntry): string[] {
  const statePrefix = entry.state === 'regressed' ? 'REGRESSED  ' : '';
  const codePart = entry.code === undefined ? '' : ` ${entry.code}`;
  const lastSeenText = entry.lastSeen ?? 'unknown';
  // Server rows carry the issue id `issues close` needs; local groups
  // have none, so they show only the fingerprint prefix.
  const idPart = entry.id === undefined ? '' : `  ${entry.id}`;
  const lines = [
    `${statePrefix}${entry.fingerprint.slice(0, 12)}${idPart}  x${String(entry.count)}${codePart}  ` +
      `${entry.title}  (${entry.state}, last ${lastSeenText})`,
  ];
  for (const pair of entry.nearDuplicates) {
    lines.push(
      `  near-duplicate of ${pair.fingerprint.slice(0, 12)} (ratio ${pair.ratio.toFixed(2)})`,
    );
  }
  if (entry.needsOwnerVerdict) {
    lines.push('  needs the owner verdict (idea)');
  }
  return lines;
}

/**
 * Builds audit entries from local workspace issue events grouped by
 * fingerprint.
 *
 * @param events - Workspace issue events.
 * @param groups - Fingerprint groups from {@link groupIssueEvents}.
 * @returns Ordered audit entries.
 */
function localAuditEntries(
  events: readonly IssueEvent[],
  groups: readonly IssueGroup[],
): IssueAuditEntry[] {
  const ideaFingerprints = new Set(
    events.filter((event) => event.kind === 'idea').map((event) => event.fingerprint),
  );
  const entries: IssueAuditEntry[] = groups.map((group) => {
    const isIdea = ideaFingerprints.has(group.fingerprint);
    return {
      fingerprint: group.fingerprint,
      title: group.title,
      ...(group.code === undefined ? {} : { code: group.code }),
      ...(group.nodeKind === undefined ? {} : { nodeKind: group.nodeKind }),
      ...(group.presetFamily === undefined ? {} : { presetFamily: group.presetFamily }),
      state: 'open',
      count: group.count,
      firstSeen: group.firstSeen,
      lastSeen: group.lastSeen,
      edits: group.edits,
      isIdea,
      needsOwnerVerdict: isIdea,
      nearDuplicates: group.nearDuplicates.map((pair) => ({
        fingerprint: pair.fingerprint,
        ratio: pair.ratio,
      })),
    };
  });
  entries.sort(compareAuditEntries);
  return attachNearDuplicates(entries);
}

/**
 * Converts server issue rows to open audit entries, filtering closed
 * states and ordering them like the local audit.
 *
 * @param rows - Server issue rows.
 * @returns Ordered open audit entries.
 */
function serverAuditEntries(rows: readonly ServerIssueRow[]): IssueAuditEntry[] {
  const entries: IssueAuditEntry[] = [];
  for (const row of rows) {
    if (!OPEN_STATE_SET.has(row.state)) {
      continue;
    }
    const isIdea = row.isIdea === true || row.kind === 'idea';
    entries.push({
      id: row.id,
      fingerprint: row.fingerprint,
      title: row.title,
      ...(row.code === undefined ? {} : { code: row.code }),
      ...(row.nodeKind === undefined ? {} : { nodeKind: row.nodeKind }),
      ...(row.presetFamily === undefined ? {} : { presetFamily: row.presetFamily }),
      state: row.state as IssueAuditEntry['state'],
      count: row.count,
      ...(row.firstSeen === undefined ? {} : { firstSeen: row.firstSeen }),
      ...(row.lastSeen === undefined ? {} : { lastSeen: row.lastSeen }),
      edits: row.edits ?? [],
      isIdea,
      needsOwnerVerdict: isIdea,
      nearDuplicates: [],
    });
  }
  entries.sort(compareAuditEntries);
  return attachNearDuplicates(entries);
}

/**
 * Runs `cutwright issues audit`: with `--server` fetches the server's
 * issues and prints open issues grouped by fingerprint and ordered
 * regressed first, then count, then last seen; without it audits the
 * workspace issue events locally.
 *
 * @param args - Parsed `--server` argument.
 * @param context - Run context.
 * @returns The outcome: ordered open issues, or findings.
 */
export async function issuesAuditCommand(
  args: IssuesAuditArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'issues audit';
  const server = args.server?.trim() ?? '';
  if (server !== '') {
    return auditServerIssues(server, context, command);
  }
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
  const entries = localAuditEntries(events, groupIssueEvents(events));
  return {
    command,
    result: { issues: entries },
    findings: [],
    humanLines: entries.flatMap(formatAuditEntry),
  };
}

/**
 * Fetches and orders the server issues for `issues audit --server`.
 *
 * @param server - `--server` value as typed.
 * @param context - Run context with server URL and token.
 * @param command - Command name for messages.
 * @returns The outcome: ordered open issues, or findings.
 */
async function auditServerIssues(
  server: string,
  context: CommandContext,
  command: string,
): Promise<CommandOutcome> {
  const accessResult = issueServerAccess(server, context, command);
  if (!accessResult.ok) {
    return { command, findings: accessResult.findings };
  }
  const answer = await callIssueServer(accessResult.access, context, command, '/api/issues', 'GET');
  if (answer.findings.length > 0) {
    return { command, findings: answer.findings };
  }
  const parsedResult = z.object({ issues: z.array(ServerIssueRowSchema) }).safeParse(answer.result);
  if (!parsedResult.success) {
    return {
      command,
      findings: [
        serverIssueFinding(
          'The server issues answer carried no valid issue list.',
          'Check the server version matches this CLI, then run the audit again.',
        ),
      ],
    };
  }
  const entries = serverAuditEntries(parsedResult.data.issues);
  return {
    command,
    result: { issues: entries },
    findings: [],
    humanLines: entries.flatMap(formatAuditEntry),
  };
}
