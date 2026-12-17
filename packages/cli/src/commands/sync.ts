import { join } from 'node:path';

import { CutwrightError, finding, pullSyncFormats, pushSyncEvents } from '@cutwright/core';
import type { SyncPullReport, SyncPushReport, SyncTransport } from '@cutwright/core';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Environment variable carrying the sync bearer token (never printed). */
export const CUTWRIGHT_TOKEN_ENV = 'CUTWRIGHT_TOKEN';

/** Arguments of {@link syncPushCommand} and {@link syncPullCommand}. */
export interface SyncArgs {
  /** `--server <url>`: base URL of the factory API. */
  server?: string;
}

/**
 * The workspace folder whose `.cutwright` JSONL files a sync reads and
 * writes: `--workspace` when given, else the caller's directory (the
 * same resolution the account file uses).
 *
 * @param context - Run context (cwd, optional workspace).
 * @returns The absolute workspace folder.
 */
function syncWorkspaceDir(context: CommandContext): string {
  return context.workspaceDir ?? context.cwd;
}

/**
 * The HTTP side of a sync: one JSON body per event, the Bearer token
 * from `CUTWRIGHT_TOKEN` on every request, and a thrown error (never a
 * silent skip) for any answer outside 2xx. The core push marks a batch
 * `pushedAt` only when every post here resolved.
 */
class HttpSyncTransport implements SyncTransport {
  /** Server base URL without a trailing slash. */
  readonly #baseUrl: string;

  /** Bearer token value; held in memory only, never logged. */
  readonly #token: string;

  /** Fetch implementation; the binary uses the global one. */
  readonly #fetch: typeof fetch;

  /**
   * @param baseUrl - Server base URL from `--server`.
   * @param token - `CUTWRIGHT_TOKEN` value.
   * @param fetchFn - Fetch implementation (injected in tests).
   */
  constructor(baseUrl: string, token: string, fetchFn: typeof fetch) {
    this.#baseUrl = baseUrl.replace(/\/+$/, '');
    this.#token = token;
    this.#fetch = fetchFn;
  }

  /**
   * Posts one issue event; resolves only on a 2xx answer.
   *
   * @param event - The event line being pushed.
   * @param signal - Abort signal for the push.
   */
  async postIssueEvent(
    event: Parameters<SyncTransport['postIssueEvent']>[0],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#post('/api/issue-events', event, signal);
  }

  /**
   * Posts one feedback event; resolves only on a 2xx answer.
   *
   * @param event - The event line being pushed.
   * @param signal - Abort signal for the push.
   */
  async postFeedbackEvent(
    event: Parameters<SyncTransport['postFeedbackEvent']>[0],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#post('/api/feedback-events', event, signal);
  }

  /**
   * Fetches the format list for `sync pull`.
   *
   * @param signal - Abort signal for the pull.
   * @returns The `result.formats` array from the envelope.
   * @throws {Error} When the answer is not 2xx or carries no format list.
   */
  async listFormats(signal?: AbortSignal): Promise<unknown> {
    const response = await this.#request('/api/formats', { method: 'GET' }, signal);
    const payload: unknown = await response.json();
    if (typeof payload !== 'object' || payload === null || !('result' in payload)) {
      throw new Error('The formats answer carried no result.');
    }
    const result = payload.result;
    if (typeof result !== 'object' || result === null || !('formats' in result)) {
      throw new Error('The formats answer carried no format list.');
    }
    return result.formats;
  }

  /**
   * Sends one event as a JSON POST and requires a 2xx answer.
   *
   * @param path - Server path, for example `/api/issue-events`.
   * @param event - Event line to send.
   * @param signal - Abort signal for the push.
   * @throws {Error} On a non-2xx answer, naming the status and path.
   */
  async #post(path: string, event: unknown, signal?: AbortSignal): Promise<void> {
    await this.#request(
      path,
      {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'content-type': 'application/json' },
      },
      signal,
    );
  }

  /**
   * Runs one authenticated request and refuses any non-2xx answer.
   *
   * The token rides the `Authorization` header only: it is never part
   * of the URL or an error message, so a printed failure cannot leak it.
   *
   * @param path - Server path to call.
   * @param init - Method, body and extra headers.
   * @param signal - Abort signal for the run.
   * @returns The successful response.
   * @throws {Error} On a non-2xx answer or a transport failure.
   */
  async #request(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.#token}`);
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      ...init,
      headers,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`The server answered HTTP ${String(response.status)} for ${path}.`);
    }
    return response;
  }
}

/** A sync run ready to start: the transport and the workspace folder. */
interface ResolvedSync {
  /** HTTP transport bound to the named server and token. */
  transport: SyncTransport;
  /** Workspace folder holding `.cutwright`. */
  workspaceDir: string;
}

/**
 * Validates the two pieces every sync needs (a server address and the
 * `CUTWRIGHT_TOKEN` value) and builds the transport. Both refusals are
 * usage findings raised before any file or network work, so a missing
 * switch sends nothing and never echoes the token.
 *
 * @param args - `--server` as parsed.
 * @param context - Run context carrying `CUTWRIGHT_TOKEN`.
 * @param command - Envelope command name for the refusal.
 * @returns The resolved sync, or the outcome to return instead.
 */
function resolveSync(
  args: SyncArgs,
  context: CommandContext,
  command: string,
): ResolvedSync | CommandOutcome {
  const server = args.server?.trim() ?? '';
  if (server === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: 'No server address given.',
          hint: 'Pass --server <url> with the base URL of the Cutwright factory server.',
        }),
      ],
    };
  }
  const token = context.env[CUTWRIGHT_TOKEN_ENV];
  if (typeof token !== 'string' || token === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: 'No sync token given.',
          hint: `Set ${CUTWRIGHT_TOKEN_ENV} in the environment for this command; the value is never printed.`,
        }),
      ],
    };
  }
  return {
    transport: new HttpSyncTransport(server, token, context.syncFetch ?? fetch),
    workspaceDir: syncWorkspaceDir(context),
  };
}

/**
 * `cutwright sync push --server <url>`: posts this workspace's unsent
 * issue and feedback events in batches of 200 (the core
 * {@link pushSyncEvents} default),
 * marking a batch `pushedAt` only after the server accepted it
 * (architecture sections 11 and 16, task P9.12). A second push with
 * nothing new sends nothing; an interrupted push resends only the
 * unacknowledged batch, and the server dedupes by event id.
 *
 * @param args - `--server` as parsed.
 * @param context - Run context (environment, workspace, signal).
 * @returns The pushed counts, or the first refusal/transport finding.
 */
export async function syncPushCommand(
  args: SyncArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const resolved = resolveSync(args, context, 'sync push');
  if ('findings' in resolved) {
    return resolved;
  }
  try {
    const report: SyncPushReport = await pushSyncEvents({
      workspaceDir: resolved.workspaceDir,
      transport: resolved.transport,
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
    });
    return {
      command: 'sync push',
      result: report,
      findings: [],
      humanLines: [
        `Pushed ${String(report.issuesPushed)} issue events and ${String(report.feedbackPushed)} feedback events in ${String(report.batches)} batches.`,
      ],
    };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command: 'sync push', findings: [error.finding] };
    }
    throw error;
  }
}

/**
 * `cutwright sync pull --server <url>`: fetches the server's formats into
 * `.cutwright/formats.json` as a read-only reference for standalone
 * commands. Formats are fetched only when the user asks; nothing local
 * is overwritten except that one pull file.
 *
 * @param args - `--server` as parsed.
 * @param context - Run context (environment, workspace, signal).
 * @returns The write count and file name, or the refusal/transport finding.
 */
export async function syncPullCommand(
  args: SyncArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const resolved = resolveSync(args, context, 'sync pull');
  if ('findings' in resolved) {
    return resolved;
  }
  try {
    const report: SyncPullReport = await pullSyncFormats({
      workspaceDir: resolved.workspaceDir,
      transport: resolved.transport,
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
    });
    return {
      command: 'sync pull',
      result: report,
      findings: [],
      humanLines: [
        `Wrote ${String(report.formatsWritten)} formats to ${join('.cutwright', report.fileName)} (read-only).`,
      ],
    };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command: 'sync pull', findings: [error.finding] };
    }
    throw error;
  }
}
