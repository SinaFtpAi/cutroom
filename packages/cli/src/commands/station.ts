import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { CSRF_HEADER_NAME } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';
import { USER_PASSWORD_ENV } from './user.js';

/**
 * Environment variable carrying the server base URL for station commands.
 *
 * File-size budget exception (review P9.09 item 15): this file runs past
 * the roughly 300-line guide on purpose. Every `station` subcommand
 * shares one sign-in, envelope and server-finding mapping, and splitting
 * that agreement across modules would hide the reuse rules the commands
 * depend on. Revisit when the P10 app replaces most CLI station calls;
 * expires at the P10 app integration task.
 */
export const SERVER_URL_ENV = 'CUTWRIGHT_SERVER_URL';

/** Environment variable carrying the sign-in name for station commands. */
export const SERVER_USER_ENV = 'CUTWRIGHT_USER_NAME';

/** Arguments of the station commands as `--server` was parsed. */
export interface StationArgs {
  /** `--server <url>` value, when the caller passed the flag. */
  serverUrl?: string | undefined;
}

/** One server finding as the envelope carries it back. */
interface ServerFinding {
  code: string;
  message: string;
  hint?: string;
  data?: Record<string, unknown>;
}

/** The envelope shape station commands read from server answers. */
export interface ServerEnvelope {
  ok: boolean;
  result?: unknown;
  findings?: ServerFinding[];
}

/** A signed-in station session: cookie plus CSRF token for mutations. */
export interface StationSession {
  cookie: string;
  csrfToken: string;
}

/**
 * Maps server findings back onto CLI findings with codes and hints
 * intact (C4), so `station approve` shows the exact fix the server sent.
 *
 * @param envelope - The parsed server envelope.
 * @returns The findings, or one generic refusal when none rode along.
 */
export function serverFindings(envelope: ServerEnvelope): Finding[] {
  const findings = (envelope.findings ?? []).map((entry) =>
    finding(entry.code, {
      message: entry.message,
      ...(entry.hint !== undefined ? { hint: entry.hint } : {}),
      ...(entry.data !== undefined ? { data: entry.data } : {}),
    }),
  );
  return findings.length > 0
    ? findings
    : [
        finding('CR-E9505', {
          message: 'The server refused the request without a reason.',
          hint: 'Retry with --debug for detail, or check the server is a Cutwright server.',
        }),
      ];
}

/**
 * Resolves the server base URL from `--server` or `CUTWRIGHT_SERVER_URL`.
 *
 * @param args - Parsed station arguments.
 * @param context - Run context carrying the environment.
 * @returns The base URL without a trailing slash, or undefined.
 */
export function stationServerUrl(args: StationArgs, context: CommandContext): string | undefined {
  const flag = args.serverUrl?.trim();
  const fromEnv = context.env[SERVER_URL_ENV]?.trim();
  const chosen = flag !== undefined && flag !== '' ? flag : fromEnv;
  if (chosen === undefined || chosen === '') {
    return undefined;
  }
  return chosen.endsWith('/') ? chosen.slice(0, -1) : chosen;
}

/**
 * Builds the missing-server outcome naming both ways to point at a server.
 *
 * @param command - Envelope command name.
 * @returns The outcome to return.
 */
export function missingServerOutcome(command: string): CommandOutcome {
  return {
    command,
    findings: [
      finding('CR-E9505', {
        message: 'No server given for a station command.',
        hint: `Pass --server <url> or set ${SERVER_URL_ENV}; start one with cutwright serve --dev.`,
      }),
    ],
  };
}

/**
 * Signs in to the station server with `CUTWRIGHT_USER_NAME` and
 * `CUTWRIGHT_USER_PASSWORD` (never printed), returning the session cookie
 * and CSRF token the mutations need. Each CLI invocation signs in on
 * its own; no cookie file is kept on disk.
 *
 * @param baseUrl - Server base URL.
 * @param context - Run context (environment, signal).
 * @param command - Envelope command name for failures.
 * @returns The session, or the outcome to return instead.
 */
export async function signInToStationServer(
  baseUrl: string,
  context: CommandContext,
  command: string,
): Promise<StationSession | CommandOutcome> {
  const name = context.env[SERVER_USER_ENV] ?? '';
  const password = context.env[USER_PASSWORD_ENV] ?? '';
  if (name === '' || password === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: 'No sign-in given for the station server.',
          hint: `Set ${SERVER_USER_ENV} and ${USER_PASSWORD_ENV} in the environment; the password is never printed.`,
        }),
      ],
    };
  }
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, password }),
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
    });
  } catch {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Could not reach the server at ${baseUrl}.`,
          hint: 'Start it with cutwright serve --dev, then run the station command again.',
        }),
      ],
    };
  }
  const envelope = (await response.json().catch(() => undefined)) as ServerEnvelope | undefined;
  if (!envelope?.ok) {
    return {
      command,
      findings:
        envelope === undefined
          ? [
              finding('CR-E9505', {
                message: `The server at ${baseUrl} did not answer a login.`,
                hint: 'Check the URL is a Cutwright server (GET /api/health answers ok).',
              }),
            ]
          : serverFindings(envelope),
    };
  }
  const result = envelope.result as { csrfToken?: string } | undefined;
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? ''];
  const cookie = (setCookies[0] ?? '').split(';')[0] ?? '';
  if (result?.csrfToken === undefined || cookie === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: 'The server login carried no session.',
          hint: 'Sign in again; if it repeats, restart cutwright serve.',
        }),
      ],
    };
  }
  return { cookie, csrfToken: result.csrfToken };
}

/**
 * Calls one station route with the session and reports its envelope.
 *
 * @param baseUrl - Server base URL.
 * @param session - Signed-in session.
 * @param context - Run context (signal).
 * @param path - Route path, for example `/api/stations/<id>/approve`.
 * @param method - HTTP method.
 * @param body - JSON body for POST routes.
 * @returns The parsed envelope, or undefined when the answer was not one.
 */
export async function callStationRoute(
  baseUrl: string,
  session: StationSession,
  context: CommandContext,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<ServerEnvelope | undefined> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: session.cookie,
      ...(method === 'POST'
        ? { 'content-type': 'application/json', [CSRF_HEADER_NAME]: session.csrfToken }
        : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  }).catch(() => undefined);
  if (response === undefined) {
    return undefined;
  }
  return (await response.json().catch(() => undefined)) as ServerEnvelope | undefined;
}

/** One station as the list route returns it. */
interface ListedStation {
  id: string;
  name: string;
  state: string;
}

/**
 * Lists one edit's stations from the server.
 *
 * @param baseUrl - Server base URL.
 * @param session - Signed-in session.
 * @param context - Run context.
 * @param editId - Edit id to list stations for.
 * @returns The stations, or failure findings.
 */
async function listStations(
  baseUrl: string,
  session: StationSession,
  context: CommandContext,
  editId: string,
): Promise<{ stations: ListedStation[] } | { findings: Finding[] }> {
  const envelope = await callStationRoute(
    baseUrl,
    session,
    context,
    `/api/edits/${editId}/stations`,
    'GET',
  ).catch(() => undefined);
  if (envelope === undefined) {
    return {
      findings: [
        finding('CR-E9505', {
          message: `Could not reach the server at ${baseUrl}.`,
          hint: 'Start it with cutwright serve --dev, then run the station command again.',
        }),
      ],
    };
  }
  if (!envelope.ok) {
    return { findings: serverFindings(envelope) };
  }
  const result = envelope.result as { stations?: ListedStation[] } | undefined;
  return { stations: result?.stations ?? [] };
}

/**
 * Resolves one station name to its id on one edit.
 *
 * @param stations - Listed stations of the edit.
 * @param stationName - Name as typed.
 * @param editId - Owning edit id, for the message.
 * @returns The station, or a finding naming the valid names.
 */
function findStation(
  stations: ListedStation[],
  stationName: string,
  editId: string,
): ListedStation | Finding {
  const found = stations.find((station) => station.name === stationName);
  if (found !== undefined) {
    return found;
  }
  const names = stations.map((station) => station.name).join(', ');
  return finding('CR-E9505', {
    message: `Edit ${editId} has no station named ${stationName}.`,
    hint: `Stations of this edit: ${names === '' ? '(none)' : names}.`,
  });
}

/**
 * Shared prologue of every station command: resolve the server, sign
 * in, and list the edit's stations.
 *
 * @param editId - Edit to work on.
 * @param args - Parsed `--server` argument.
 * @param context - Run context.
 * @param command - Envelope command name.
 * @returns The session, stations and base URL, or an outcome to return.
 */
async function stationPrologue(
  editId: string,
  args: StationArgs,
  context: CommandContext,
  command: string,
): Promise<
  | { baseUrl: string; session: StationSession; stations: ListedStation[] }
  | { outcome: CommandOutcome }
> {
  const baseUrl = stationServerUrl(args, context);
  if (baseUrl === undefined) {
    return { outcome: missingServerOutcome(command) };
  }
  const session = await signInToStationServer(baseUrl, context, command);
  if (!('cookie' in session)) {
    return { outcome: session };
  }
  const listed = await listStations(baseUrl, session, context, editId);
  if ('findings' in listed) {
    return { outcome: { command, findings: listed.findings } };
  }
  return { baseUrl, session, stations: listed.stations };
}

/**
 * `cutwright station status <edit>`: the stations of one edit on a server,
 * in line order with their states.
 *
 * @param editId - Edit id to inspect.
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the station list, or the findings.
 */
export async function stationStatusCommand(
  editId: string,
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await stationPrologue(editId, args, context, 'station status');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  return {
    command: 'station status',
    result: { stations: ready.stations },
    findings: [],
    humanLines: ready.stations.map((station) => `${station.name}: ${station.state}`),
  };
}

/**
 * `cutwright station approve <edit> <station>`: approves one awaiting
 * station on a server; approval starts the next station at once.
 *
 * @param editId - Edit id to work on.
 * @param stationName - Station name (`script`, `captions`, ...).
 * @param args - Parsed `--server` argument.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the approved station, or the findings.
 */
export async function stationApproveCommand(
  editId: string,
  stationName: string,
  args: StationArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await stationPrologue(editId, args, context, 'station approve');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  const station = findStation(ready.stations, stationName, editId);
  if (!('id' in station)) {
    return { command: 'station approve', findings: [station] };
  }
  const envelope = await callStationRoute(
    ready.baseUrl,
    ready.session,
    context,
    `/api/stations/${station.id}/approve`,
    'POST',
    {},
  ).catch(() => undefined);
  if (!envelope?.ok) {
    return {
      command: 'station approve',
      findings:
        envelope === undefined
          ? [
              finding('CR-E9505', {
                message: `Could not reach the server at ${ready.baseUrl}.`,
                hint: 'Start it with cutwright serve --dev, then run the station command again.',
              }),
            ]
          : serverFindings(envelope),
    };
  }
  const result = envelope.result as { state?: string } | undefined;
  return {
    command: 'station approve',
    result: envelope.result ?? {},
    findings: [],
    humanLines: [`approved ${stationName} (${result?.state ?? 'approved'})`],
  };
}

/**
 * Parses the `--range a-b` value of a note into frame bounds.
 *
 * @param raw - The flag value as typed.
 * @returns The `[startFrame, endFrame]` pair, or undefined when malformed.
 */
function parseRangeFlag(raw: string): [number, number] | undefined {
  const match = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (match === null) {
    return undefined;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  return Number.isInteger(start) && Number.isInteger(end) && end > start ? [start, end] : undefined;
}

/** Arguments of `cutwright station note` beyond the positionals. */
export interface StationNoteArgs extends StationArgs {
  /** `--range <a-b>` frame range, when given. */
  range?: string | undefined;
  /** `--frame <n>` single frame, when given. */
  frame?: string | undefined;
}

/**
 * `cutwright station note <edit> <station> [--range a-b|--frame n] "<text>"`:
 * adds one note at a station on a server, scoped by range, frame, or the
 * whole station when neither flag is given.
 *
 * @param editId - Edit id to work on.
 * @param stationName - Station name to note on.
 * @param text - Note text in Persian or English.
 * @param args - Parsed `--server`, `--range` and `--frame` values.
 * @param context - Run context (environment, signal).
 * @returns The outcome: the stored note, or the findings.
 */
export async function stationNoteCommand(
  editId: string,
  stationName: string,
  text: string,
  args: StationNoteArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const ready = await stationPrologue(editId, args, context, 'station note');
  if ('outcome' in ready) {
    return ready.outcome;
  }
  const station = findStation(ready.stations, stationName, editId);
  if (!('id' in station)) {
    return { command: 'station note', findings: [station] };
  }
  let scope: Record<string, unknown>;
  if (args.range !== undefined) {
    const range = parseRangeFlag(args.range);
    if (range === undefined) {
      return {
        command: 'station note',
        findings: [
          finding('CR-E9505', {
            message: `Range ${args.range} is not start-end frames.`,
            hint: 'Pass --range <startFrame>-<endFrame>, for example --range 120-240.',
          }),
        ],
      };
    }
    scope = { scope: 'range', startFrame: range[0], endFrame: range[1] };
  } else if (args.frame !== undefined) {
    const frame = Number(args.frame);
    if (!Number.isInteger(frame) || frame < 0) {
      return {
        command: 'station note',
        findings: [
          finding('CR-E9505', {
            message: `Frame ${args.frame} is not a frame number.`,
            hint: 'Pass --frame <n> with a whole frame number at the edit rate.',
          }),
        ],
      };
    }
    scope = { scope: 'frame', startFrame: frame };
  } else {
    scope = { scope: 'station' };
  }
  const envelope = await callStationRoute(
    ready.baseUrl,
    ready.session,
    context,
    `/api/stations/${station.id}/notes`,
    'POST',
    { ...scope, text },
  ).catch(() => undefined);
  if (!envelope?.ok) {
    return {
      command: 'station note',
      findings:
        envelope === undefined
          ? [
              finding('CR-E9505', {
                message: `Could not reach the server at ${ready.baseUrl}.`,
                hint: 'Start it with cutwright serve --dev, then run the station command again.',
              }),
            ]
          : serverFindings(envelope),
    };
  }
  return {
    command: 'station note',
    result: envelope.result ?? {},
    findings: [],
    humanLines: [`noted ${stationName}: ${text}`],
  };
}
