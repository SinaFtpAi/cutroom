import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import type { CommandContext } from '../render.js';
import { ServerEnvelopeSchema } from './issues-schemas.js';
import type { ServerFinding } from './issues-schemas.js';
import { ISSUE_SERVER_AUDIT_CODE } from './issues-vocabulary.js';
import { SERVER_URL_ENV } from './station.js';
import { CUTWRIGHT_TOKEN_ENV } from './sync.js';

/**
 * Server access and envelope handling for the issue server commands
 * (P13.03): URL and token resolution, authenticated fetch, and mapping
 * server findings and HTTP failures to registered CLI findings.
 */

/** Resolved server URL and bearer token for one issue command. */
export interface IssueServerAccess {
  /** Server base URL without a trailing slash. */
  baseUrl: string;
  /** Bearer token value; never printed. */
  token: string;
}

/** Result of resolving server access: access or refusal findings. */
export type IssueServerAccessResult =
  { ok: true; access: IssueServerAccess } | { ok: false; findings: Finding[] };

/**
 * Builds one `CR-E9810` finding for a server audit or verdict failure.
 *
 * @param message - What failed, in plain words.
 * @param hint - Exact fix.
 * @param data - Optional machine-readable detail.
 * @returns The finding.
 */
export function serverIssueFinding(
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
 * @param context - Run context carrying `CUTWRIGHT_TOKEN`.
 * @param command - Command name for error messages.
 * @returns The access pair, or the findings that stopped the call.
 */
export function issueServerAccess(
  rawServer: string | undefined,
  context: CommandContext,
  command: string,
): IssueServerAccessResult {
  const server = rawServer?.trim() ?? '';
  if (server === '') {
    return {
      ok: false,
      findings: [
        serverIssueFinding(
          `No server address given for ${command}.`,
          `Pass --server <url> with the factory server base URL (or set ${SERVER_URL_ENV} where that is supported).`,
          { command },
        ),
      ],
    };
  }
  const token = context.env[CUTWRIGHT_TOKEN_ENV];
  if (typeof token !== 'string' || token.trim() === '') {
    return {
      ok: false,
      findings: [
        serverIssueFinding(
          `No server token given for ${command}.`,
          `Set ${CUTWRIGHT_TOKEN_ENV} in the environment for the signed-in account; the value is never printed.`,
          { command },
        ),
      ],
    };
  }
  return {
    ok: true,
    access: {
      baseUrl: server.endsWith('/') ? server.slice(0, -1) : server,
      token: token.trim(),
    },
  };
}

/**
 * Builds one generic HTTP-status finding for a non-2xx answer whose
 * body carries no usable server envelope findings.
 *
 * @param command - Command name for messages.
 * @param path - Route path under the server base URL.
 * @param status - HTTP status code.
 * @returns The finding.
 */
function httpStatusFinding(command: string, path: string, status: number): Finding {
  return serverIssueFinding(
    `The server answered HTTP ${String(status)} for ${path}.`,
    `Check the server is a Cutwright server and ${CUTWRIGHT_TOKEN_ENV} has access for this account.`,
    { command, path, status },
  );
}

/**
 * Converts server envelope findings to CLI findings, adding the HTTP
 * status as context when the answer was non-2xx.
 *
 * @param entries - Findings carried by the server envelope.
 * @param status - Non-2xx HTTP status, undefined for a successful answer.
 * @returns The mapped CLI findings.
 */
function mapServerFindings(entries: readonly ServerFinding[], status?: number): Finding[] {
  return entries.map((entry) => {
    const data = status === undefined ? entry.data : { ...(entry.data ?? {}), status };
    return finding(entry.code, {
      message: entry.message,
      ...(entry.hint === undefined ? {} : { hint: entry.hint }),
      ...(data === undefined ? {} : { data }),
    });
  });
}

/**
 * Sends one authenticated request, mapping transport failures to a
 * registered finding.
 *
 * @param access - Server base URL and bearer token.
 * @param context - Run context (fetch override and abort signal).
 * @param command - Command name for messages.
 * @param path - Route path under the server base URL.
 * @param method - HTTP method.
 * @param body - JSON body for POST routes.
 * @returns The response or transport findings.
 */
async function sendIssueRequest(
  access: IssueServerAccess,
  context: CommandContext,
  command: string,
  path: string,
  method: 'GET' | 'POST',
  body: unknown,
): Promise<{ reached: true; response: Response } | { reached: false; findings: Finding[] }> {
  const fetchFn = context.syncFetch ?? fetch;
  try {
    const response = await fetchFn(`${access.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${access.token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return { reached: true, response };
  } catch {
    return {
      reached: false,
      findings: [
        serverIssueFinding(
          `Could not reach the server at ${access.baseUrl}.`,
          'Check the server URL and network, then run the command again.',
          { command, path },
        ),
      ],
    };
  }
}

/**
 * Reads one parsed answer: a valid envelope's findings win even on a
 * non-2xx answer, with the status attached as context; otherwise the
 * status or envelope failure becomes CR-E9810.
 *
 * @param parsedBody - Parsed JSON body, or undefined when it was not JSON.
 * @param response - Fetch response.
 * @param baseUrl - Server base URL for messages.
 * @param command - Command name for messages.
 * @param path - Route path under the server base URL.
 * @returns The envelope result or findings.
 */
function readIssueEnvelope(
  parsedBody: unknown,
  response: Response,
  baseUrl: string,
  command: string,
  path: string,
): { result: unknown; findings: Finding[] } {
  const parsed = ServerEnvelopeSchema.safeParse(parsedBody);
  if (!parsed.success) {
    if (!response.ok) {
      return {
        result: undefined,
        findings: [httpStatusFinding(command, path, response.status)],
      };
    }
    return {
      result: undefined,
      findings: [
        serverIssueFinding(
          `The server at ${baseUrl} did not answer a Cutwright envelope.`,
          'Check the URL is a Cutwright server (GET /api/health answers ok).',
          { command, path },
        ),
      ],
    };
  }
  const serverFindings = parsed.data.findings ?? [];
  if (serverFindings.length > 0) {
    return {
      result: undefined,
      findings: mapServerFindings(serverFindings, response.ok ? undefined : response.status),
    };
  }
  if (!response.ok) {
    return {
      result: undefined,
      findings: [httpStatusFinding(command, path, response.status)],
    };
  }
  if (!parsed.data.ok) {
    return {
      result: undefined,
      findings: [
        serverIssueFinding(
          'The server refused the issue request without a reason.',
          'Retry with --debug for detail, or check the server is a Cutwright server.',
          { command, path },
        ),
      ],
    };
  }
  return { result: parsed.data.result, findings: [] };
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
export async function callIssueServer(
  access: IssueServerAccess,
  context: CommandContext,
  command: string,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<{ result: unknown; findings: Finding[] }> {
  const sent = await sendIssueRequest(access, context, command, path, method, body);
  if (!sent.reached) {
    return { result: undefined, findings: sent.findings };
  }
  let parsedBody: unknown;
  try {
    parsedBody = await sent.response.json();
  } catch {
    parsedBody = undefined;
  }
  return readIssueEnvelope(parsedBody, sent.response, access.baseUrl, command, path);
}
