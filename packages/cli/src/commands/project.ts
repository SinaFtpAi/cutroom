import { finding } from '@cutroom/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import {
  callStationRoute,
  missingServerOutcome,
  serverFindings,
  signInToStationServer,
  stationServerUrl,
} from './station.js';
import type { ServerEnvelope, StationArgs, StationSession } from './station.js';

/**
 * The `project` commands (P9.11): list and create projects, read and add
 * members, and show the caller's inbox — the multi-operator layer of
 * factory section 4a, over the same server sign-in the station commands
 * use (`CUTROOM_SERVER_URL`, `CUTROOM_USER_NAME`, `CUTROOM_USER_PASSWORD`;
 * the password is read by name and never printed).
 */

/** Arguments of `cutroom project create` beyond `--server`. */
export interface ProjectCreateArgs extends StationArgs {
  /** `--priority <urgent|high|normal|low>` value, when given. */
  priority?: string | undefined;
  /** `--daily-limit <slot-seconds>` value, when given. */
  dailyLimit?: string | undefined;
}

/**
 * Shared prologue of every project command: resolve the server URL and
 * sign in. The station commands share this sign-in, so a project command
 * never asks for credentials twice in one script.
 *
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @param command - Envelope command name.
 * @returns The session and base URL, or an outcome to return.
 */
async function projectPrologue(
  args: StationArgs,
  context: CommandContext,
  command: string,
): Promise<{ baseUrl: string; session: StationSession } | { outcome: CommandOutcome }> {
  const baseUrl = stationServerUrl(args, context);
  if (baseUrl === undefined) {
    return { outcome: missingServerOutcome(command) };
  }
  const session = await signInToStationServer(baseUrl, context, command);
  if (!('cookie' in session)) {
    return { outcome: session };
  }
  return { baseUrl, session };
}

/**
 * Reports one envelope: success passes its result and human lines through,
 * failure maps the server findings back with codes intact (C4).
 *
 * @param ready - The signed-in session and base URL.
 * @param context - Run context (signal).
 * @param command - Envelope command name.
 * @param path - Route path to call.
 * @param method - HTTP method.
 * @param body - JSON body for POST routes.
 * @param humanLinesFor - Human lines built from a successful result.
 * @returns The outcome to return.
 */
async function projectCall(
  ready: { baseUrl: string; session: StationSession },
  context: CommandContext,
  command: string,
  path: string,
  method: 'GET' | 'POST',
  body: unknown,
  humanLinesFor: (result: Record<string, unknown>) => string[],
): Promise<CommandOutcome> {
  const envelope: ServerEnvelope | undefined = await callStationRoute(
    ready.baseUrl,
    ready.session,
    context,
    path,
    method,
    body,
  ).catch(() => undefined);
  if (envelope === undefined) {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Could not reach the server at ${ready.baseUrl}.`,
          hint: 'Start it with cutroom serve --dev, then run the project command again.',
        }),
      ],
    };
  }
  if (!envelope.ok) {
    return { command, findings: serverFindings(envelope) };
  }
  const result = (envelope.result ?? {}) as Record<string, unknown>;
  return { command, result, findings: [], humanLines: humanLinesFor(result) };
}

/**
 * Reads one unknown result field as display text: strings pass through,
 * finite numbers and booleans stringify, everything else reads empty
 * (human lines never print an object shape).
 *
 * @param value - The unknown field value.
 * @returns The display text, or empty.
 */
function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/**
 * Human lines for one listed row collection.
 *
 * @param rows - The rows as the server returned them.
 * @param format - One row as one line.
 * @returns The lines.
 */
function rowLines(rows: unknown, format: (row: Record<string, unknown>) => string): string[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
    .map(format);
}

/**
 * `cutroom project list`: the projects the signed-in user belongs to,
 * with priority and daily limit.
 *
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the project list, or the findings.
 */
export async function projectListCommand(
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await projectPrologue(args, context, 'project list');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  return projectCall(ready, context, 'project list', '/api/projects', 'GET', undefined, (result) =>
    rowLines(result.projects, (row) =>
      [
        textOf(row.name),
        textOf(row.priority),
        row.dailySlotSeconds === null || row.dailySlotSeconds === undefined
          ? 'no daily limit'
          : `daily limit ${textOf(row.dailySlotSeconds)}s`,
        textOf(row.id),
      ].join('  '),
    ),
  );
}

/**
 * `cutroom project create <name> [--priority p] [--daily-limit seconds]`:
 * creates one project; the caller becomes its owner.
 *
 * @param name - Project name as typed.
 * @param args - Parsed `--server`, `--priority` and `--daily-limit` values.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the created project, or the findings.
 */
export async function projectCreateCommand(
  name: string,
  args: ProjectCreateArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await projectPrologue(args, context, 'project create');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  const body: Record<string, unknown> = { name };
  if (args.priority !== undefined) {
    body.priority = args.priority;
  }
  if (args.dailyLimit !== undefined) {
    const parsed = Number(args.dailyLimit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return {
        command: 'project create',
        findings: [
          finding('CR-E9505', {
            message: `Daily limit ${args.dailyLimit} is not a positive whole number.`,
            hint: 'Pass --daily-limit <slot-seconds>, for example --daily-limit 3600.',
          }),
        ],
      };
    }
    body.dailySlotSeconds = parsed;
  }
  return projectCall(ready, context, 'project create', '/api/projects', 'POST', body, (result) => [
    `created ${textOf(result.name) || name} (${textOf(result.priority) || 'normal'}) ${textOf(result.id)}`,
  ]);
}

/**
 * `cutroom project members <projectId>`: the members of one project with
 * their roles.
 *
 * @param projectId - Project id to list members for.
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the member list, or the findings.
 */
export async function projectMembersCommand(
  projectId: string,
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await projectPrologue(args, context, 'project members');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  return projectCall(
    ready,
    context,
    'project members',
    `/api/projects/${projectId}/members`,
    'GET',
    undefined,
    (result) => rowLines(result.members, (row) => `${textOf(row.role)}  ${textOf(row.userId)}`),
  );
}

/**
 * `cutroom project member <projectId> <userId> <role>`: adds (or re-roles)
 * one project member. Owner only, enforced by the server.
 *
 * @param projectId - Project to add the member to.
 * @param userId - Account id being added.
 * @param role - Role to grant (`owner|approver|operator|viewer`).
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the stored membership, or the findings.
 */
export async function projectMemberAddCommand(
  projectId: string,
  userId: string,
  role: string,
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await projectPrologue(args, context, 'project member');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  return projectCall(
    ready,
    context,
    'project member',
    `/api/projects/${projectId}/members`,
    'POST',
    { userId, role },
    (result) => [`${textOf(result.role) || role}  ${textOf(result.userId) || userId}`],
  );
}

/**
 * `cutroom project inbox`: the stations waiting for the signed-in user,
 * in inbox order (priority, deadline, waiting time).
 *
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the inbox rows, or the findings.
 */
export async function projectInboxCommand(
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await projectPrologue(args, context, 'project inbox');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  return projectCall(ready, context, 'project inbox', '/api/me/inbox', 'GET', undefined, (result) =>
    rowLines(result.stations, (row) =>
      [
        textOf(row.priority),
        textOf(row.name),
        row.deadline === null || row.deadline === undefined
          ? 'no deadline'
          : `due ${textOf(row.deadline)}`,
        `waiting since ${textOf(row.waitingSince)}`,
        `~${textOf(row.estimatedReviewSeconds)}s review`,
      ].join('  '),
    ),
  );
}
