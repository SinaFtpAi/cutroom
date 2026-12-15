import { resolve } from 'node:path';

import {
  CutroomError,
  ISSUES_ARGUMENT_CODE,
  ISSUE_NEAR_DUPLICATE_THRESHOLD,
  IssueGroupSchema,
  IssueStore,
  finding,
  groupIssueEvents,
  issueTitleSimilarity,
} from '@cutroom/core';
import type { Finding, IssueGroup } from '@cutroom/core';
import { IssueEventSchema } from '@cutroom/schema';
import type { IssueEvent } from '@cutroom/schema';
import { z } from 'zod';

import {
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_OPEN_STATES,
  ISSUE_SERVER_AUDIT_CODE,
  ISSUE_STATES,
  ISSUE_VERDICTS,
} from '../../../learn/src/issues/index.js';
import type { IssueOpenState } from '../../../learn/src/issues/index.js';
import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace } from './preset.js';
import { SERVER_URL_ENV } from './station.js';
import { CUTROOM_TOKEN_ENV } from './sync.js';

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

/** One near-duplicate pair in the audit result JSON. */
const IssueNearDuplicateSchema = z.strictObject({
  fingerprint: z.string().min(1),
  ratio: z.number().min(0).max(1),
});

/**
 * One open issue in `cutroom issues audit --json`: the row summary plus
 * near-duplicates and the owner-verdict flag for idea events.
 */
export const IssueAuditEntrySchema = z.strictObject({
  id: z.string().min(1).optional(),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  code: z.string().min(1).optional(),
  nodeKind: z.string().min(1).optional(),
  presetFamily: z.string().min(1).optional(),
  state: z.enum(ISSUE_OPEN_STATES),
  count: z.number().int().positive(),
  firstSeen: z.string().min(1).optional(),
  lastSeen: z.string().min(1).optional(),
  edits: z.array(z.string().min(1)),
  isIdea: z.boolean(),
  needsOwnerVerdict: z.boolean(),
  nearDuplicates: z.array(IssueNearDuplicateSchema),
});

/**
 * Result of `cutroom issues audit --json`: open issues ordered
 * regressed first, then count, then last seen.
 */
export const IssuesAuditResultSchema = z.strictObject({
  issues: z.array(IssueAuditEntrySchema),
});

/** Inferred audit entry shape returned by the command. */
export type IssueAuditEntry = z.infer<typeof IssueAuditEntrySchema>;

/** One issue row returned by the server issues routes. */
const ServerIssueRowSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  code: z.string().min(1).optional(),
  nodeKind: z.string().min(1).optional(),
  presetFamily: z.string().min(1).optional(),
  state: z.enum(ISSUE_STATES),
  count: z.number().int().positive(),
  firstSeen: z.string().min(1).optional(),
  lastSeen: z.string().min(1).optional(),
  edits: z.array(z.string().min(1)).optional(),
  kind: z.string().min(1).optional(),
  isIdea: z.boolean().optional(),
  nearDuplicates: z.array(IssueNearDuplicateSchema).optional(),
});

/** One server issue row parsed from a route answer. */
type ServerIssueRow = z.infer<typeof ServerIssueRowSchema>;

/**
 * Result of `cutroom issues close --json`: the updated issue row the
 * server returned.
 */
export const IssuesCloseResultSchema = z.strictObject({
  issue: ServerIssueRowSchema,
});

/** One finding as a server envelope carries it back. */
const ServerFindingSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  hint: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** The server envelope shape issue commands read from HTTP answers. */
const ServerEnvelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  findings: z.array(ServerFindingSchema).optional(),
});

/** Arguments of {@link issuesAuditCommand}: `--server` selects server mode. */
export interface IssuesAuditArgs {
  /** `--server <url>` value; absent audits the workspace issues file. */
  server?: string | undefined;
}

/** Arguments of {@link issuesCloseCommand}. */
export interface IssuesCloseArgs {
  /** Issue id or fingerprint to decide. */
  id: string;
  /** Verdict: fix, wontfix, duplicate, needs-info or fixed. */
  verdict: string;
  /** Verdict reason; required for wontfix. */
  note?: string | undefined;
  /** Primary issue id for a duplicate verdict. */
  duplicateOf?: string | undefined;
  /** Fix commit SHA; required for the fixed decision. */
  fixCommit?: string | undefined;
  /** Regression test path; required for the fixed decision. */
  fixTest?: string | undefined;
  /** `--server <url>` value; close always needs a server. */
  server?: string | undefined;
}

/**
 * Builds one `CR-E9804` finding for a server audit or verdict failure.
 *
 * @param message - What failed, in plain words.
 * @param hint - Exact fix.
 * @param data - Optional machine-readable detail.
 * @returns The finding.
 */
function serverIssueFinding(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  return finding(ISSUE_SERVER_AUDIT_CODE, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
}

/**
 * Resolves the server URL and bearer token for the issue server commands.
 *
 * @param rawServer - `--server` value as typed.
 * @param context - Run context carrying `CUTROOM_TOKEN`.
 * @param command - Command name for error messages.
 * @returns The access pair, or the findings that stopped the call.
 */
function issueServerAccess(
  rawServer: string | undefined,
  context: CommandContext,
  command: string,
): { baseUrl: string; token: string } | { findings: Finding[] } {
  const server = rawServer?.trim() ?? '';
  if (server === '') {
    return {
      findings: [
        serverIssueFinding(
          `No server address given for ${command}.`,
          `Pass --server <url> with the factory server base URL (or set ${SERVER_URL_ENV} where that is supported).`,
          { command },
        ),
      ],
    };
  }
  const token = context.env[CUTROOM_TOKEN_ENV];
  if (typeof token !== 'string' || token.trim() === '') {
    return {
      findings: [
        serverIssueFinding(
          `No server token given for ${command}.`,
          `Set ${CUTROOM_TOKEN_ENV} in the environment for the signed-in account; the value is never printed.`,
          { command },
        ),
      ],
    };
  }
  return {
    baseUrl: server.endsWith('/') ? server.slice(0, -1) : server,
    token: token.trim(),
  };
}

/**
 * Sends one authenticated JSON request to the issue routes and parses
 * the server envelope, mapping transport, HTTP and envelope failures to
 * registered findings.
 *
 * @param access - Server base URL and bearer token.
 * @param context - Run context (fetch override and abort signal).
 * @param command - Command name for messages.
 * @param path - Route path under the server base URL.
 * @param method - HTTP method.
 * @param body - JSON body for POST routes.
 * @returns The parsed envelope, or the findings that stopped it.
 */
async function callIssueServer(
  access: { baseUrl: string; token: string },
  context: CommandContext,
  command: string,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<{ result: unknown; findings: Finding[] }> {
  const fetchFn = context.syncFetch ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${access.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${access.token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
  } catch {
    return {
      result: undefined,
      findings: [
        serverIssueFinding(
          `Could not reach the server at ${access.baseUrl}.`,
          'Check the server URL and network, then run the command again.',
          { command, path },
        ),
      ],
    };
  }
  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = undefined;
  }
  if (!response.ok) {
    return {
      result: undefined,
      findings: [
        serverIssueFinding(
          `The server answered HTTP ${String(response.status)} for ${path}.`,
          `Check the server is a Cutroom server and ${CUTROOM_TOKEN_ENV} has access for this account.`,
          { command, path, status: response.status },
        ),
      ],
    };
  }
  const parsed = ServerEnvelopeSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return {
      result: undefined,
      findings: [
        serverIssueFinding(
          `The server at ${access.baseUrl} did not answer a Cutroom envelope.`,
          'Check the URL is a Cutroom server (GET /api/health answers ok).',
          { command, path },
        ),
      ],
    };
  }
  if (!parsed.data.ok) {
    const serverFindings = parsed.data.findings ?? [];
    const findings = serverFindings.map((entry) =>
      finding(entry.code, {
        message: entry.message,
        ...(entry.hint === undefined ? {} : { hint: entry.hint }),
        ...(entry.data === undefined ? {} : { data: entry.data }),
      }),
    );
    return {
      result: undefined,
      findings:
        findings.length > 0
          ? findings
          : [
              serverIssueFinding(
                'The server refused the issue request without a reason.',
                'Retry with --debug for detail, or check the server is a Cutroom server.',
                { command, path },
              ),
            ],
    };
  }
  return { result: parsed.data.result, findings: [] };
}

/**
 * Orders audit entries regressed first, then count descending, then
 * last seen descending, then fingerprint, for both local and server
 * audits.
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
  const leftLast = left.lastSeen ?? '';
  const rightLast = right.lastSeen ?? '';
  if (leftLast !== rightLast) {
    return leftLast < rightLast ? 1 : -1;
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
  const openStates = new Set<string>(ISSUE_OPEN_STATES);
  const entries: IssueAuditEntry[] = [];
  for (const row of rows) {
    if (!openStates.has(row.state)) {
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
      state: row.state as IssueOpenState,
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
 * Runs `cutroom issues audit`: with `--server` fetches the server's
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
    const access = issueServerAccess(server, context, command);
    if ('findings' in access) {
      return { command, findings: access.findings };
    }
    const answer = await callIssueServer(access, context, command, '/api/issues', 'GET');
    if (answer.findings.length > 0) {
      return { command, findings: answer.findings };
    }
    const parsedResult = z
      .object({ issues: z.array(ServerIssueRowSchema) })
      .safeParse(answer.result);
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
  const entries = localAuditEntries(events, groupIssueEvents(events));
  return {
    command,
    result: { issues: entries },
    findings: [],
    humanLines: entries.flatMap(formatAuditEntry),
  };
}

/**
 * Validates one `issues close` verdict and its required extras before
 * any server request, returning the normalized body or a finding.
 *
 * @param args - Close command arguments.
 * @returns The request body, or the finding refusing it.
 */
function closeVerdictBody(
  args: IssuesCloseArgs,
): { id: string; body: Record<string, unknown> } | { finding: Finding } {
  const id = args.id.trim();
  if (id === '') {
    return {
      finding: finding(ISSUE_INVALID_VERDICT_CODE, {
        message: 'No issue id given for the verdict.',
        hint: 'Pass the issue id or fingerprint after cutroom issues close.',
      }),
    };
  }
  const verdict = args.verdict.trim();
  const allowed: readonly string[] = [...ISSUE_VERDICTS, 'fixed'];
  if (!allowed.includes(verdict)) {
    return {
      finding: finding(ISSUE_INVALID_VERDICT_CODE, {
        message: `Unknown issue verdict '${verdict}'.`,
        hint: 'Use one of fix, wontfix, duplicate, needs-info or fixed.',
      }),
    };
  }
  const note = args.note?.trim() ?? '';
  const duplicateOf = args.duplicateOf?.trim() ?? '';
  const fixCommit = args.fixCommit?.trim() ?? '';
  const fixTest = args.fixTest?.trim() ?? '';
  if (verdict === 'wontfix' && note === '') {
    return {
      finding: finding(ISSUE_INVALID_VERDICT_CODE, {
        message: 'A wontfix verdict needs a reason.',
        hint: 'Pass --note with why this issue will not be fixed.',
        data: { issueId: id },
      }),
    };
  }
  if (verdict === 'duplicate' && (duplicateOf === '' || duplicateOf === id)) {
    return {
      finding: finding(ISSUE_INVALID_VERDICT_CODE, {
        message: 'A duplicate verdict needs a different primary issue.',
        hint: 'Pass --duplicate-of <primary issue id>.',
        data: { issueId: id },
      }),
    };
  }
  if (verdict === 'fixed' && (fixCommit === '' || fixTest === '')) {
    return {
      finding: finding(ISSUE_INVALID_VERDICT_CODE, {
        message: 'A fixed verdict needs a commit and a regression test path.',
        hint: 'Pass --fix-commit <sha> and --fix-test <path>.',
        data: { issueId: id },
      }),
    };
  }
  const body: Record<string, unknown> = { verdict };
  if (note !== '') {
    body.note = note;
  }
  if (duplicateOf !== '') {
    body.duplicateOf = duplicateOf;
  }
  if (fixCommit !== '') {
    body.fixCommit = fixCommit;
  }
  if (fixTest !== '') {
    body.fixTest = fixTest;
  }
  return { id, body };
}

/**
 * Runs `cutroom issues close <id> --verdict <verdict>` against the
 * server: records fix, wontfix with reason, duplicate of a primary or
 * needs-info, and requires a commit and regression test for fixed.
 *
 * @param args - Issue id, verdict and required extras.
 * @param context - Run context with server URL and token.
 * @returns The outcome: the updated issue, or findings.
 */
export async function issuesCloseCommand(
  args: IssuesCloseArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'issues close';
  const access = issueServerAccess(args.server, context, command);
  if ('findings' in access) {
    return { command, findings: access.findings };
  }
  const validated = closeVerdictBody(args);
  if ('finding' in validated) {
    return { command, findings: [validated.finding] };
  }
  const path = `/api/issues/${encodeURIComponent(validated.id)}/verdict`;
  const answer = await callIssueServer(access, context, command, path, 'POST', validated.body);
  if (answer.findings.length > 0) {
    return { command, findings: answer.findings };
  }
  const parsedIssue = ServerIssueRowSchema.safeParse(answer.result);
  if (!parsedIssue.success) {
    return {
      command,
      findings: [
        serverIssueFinding(
          'The server verdict answer carried no updated issue.',
          'Check the server version matches this CLI, then run the verdict again.',
        ),
      ],
    };
  }
  return {
    command,
    result: { issue: parsedIssue.data },
    findings: [],
    humanLines: [`${parsedIssue.data.id}  ${parsedIssue.data.state}  ${parsedIssue.data.title}`],
  };
}
