import { IssueStore, makeIssueEvent } from '@cutwright/core';

import { runCli } from '../src/index.js';
import { captureCli } from './support.js';

/** Server base URL every server-mode test points at. */
export const SERVER_URL = 'https://server.test';

/** Bearer token value the tests set in the environment. */
export const TEST_TOKEN = 'test-token-value-never-printed';

/** Fingerprint of the first server issue row. */
export const REGRESSED_FINGERPRINT = '1'.repeat(64);

/** Fingerprint of the second server issue row. */
export const FIXED_FINGERPRINT = '2'.repeat(64);

/** Fingerprint of the third server issue row. */
export const OPEN_FINGERPRINT = '3'.repeat(64);

/** Fingerprint of the fourth server issue row. */
export const OPEN_OLDER_FINGERPRINT = '4'.repeat(64);

/**
 * Builds a JSON response for a fake server fetch.
 *
 * @param body - Envelope body to serialize.
 * @param status - HTTP status.
 * @returns The response.
 */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Reads the URL of a fetch input without stringifying a Request object.
 *
 * @param input - Fetch input as received by the fake fetch.
 * @returns The URL string.
 */
export function fetchUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/**
 * Reads a string request body from fetch init for assertions.
 *
 * @param init - Fetch init.
 * @returns The body string, or empty when the body is not a string.
 */
export function fetchBody(init: RequestInit | undefined): string {
  const body = init?.body;
  return typeof body === 'string' ? body : '';
}

/**
 * Seeds a workspace issues file with two fingerprint groups.
 *
 * @param workspaceDirectory - Workspace to seed.
 * @returns The two seeded fingerprints.
 */
export async function seedWorkspaceIssues(workspaceDirectory: string): Promise<{
  sharedFingerprint: string;
  otherFingerprint: string;
}> {
  const store = new IssueStore(workspaceDirectory);
  const sharedInput = {
    source: 'run',
    kind: 'crash',
    code: 'CR-E4304',
    nodeKind: 'encode-final',
    text: 'Node "encode" failed.',
    data: {},
  } as const;
  const first = makeIssueEvent(
    { ...sharedInput, edit: 'edits/one' },
    { id: 'seed-1', at: '2026-01-01T00:00:00.000Z' },
  );
  const second = makeIssueEvent(
    { ...sharedInput, edit: 'edits/two' },
    { id: 'seed-2', at: '2026-03-01T00:00:00.000Z' },
  );
  const other = makeIssueEvent(
    {
      source: 'agent',
      kind: 'wrong',
      text: 'Node "encode" failed!',
      data: {},
    },
    { id: 'seed-3', at: '2026-02-01T00:00:00.000Z' },
  );
  await store.appendAll([first, second, other]);
  return { sharedFingerprint: first.fingerprint, otherFingerprint: other.fingerprint };
}

/**
 * Runs one CLI invocation with a fake server fetch.
 *
 * @param args - CLI arguments.
 * @param workspaceDirectory - Working directory for the run.
 * @param fetchFn - Fake fetch implementation.
 * @param env - Environment override.
 * @returns The capture and exit code.
 */
export async function runWithFetch(
  args: string[],
  workspaceDirectory: string,
  fetchFn: typeof fetch,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<{
  exitCode: number;
  captured: ReturnType<typeof captureCli>;
}> {
  const captured = captureCli({ cwd: workspaceDirectory, env, syncFetch: fetchFn });
  const exitCode = await runCli(args, captured.io);
  return { exitCode, captured };
}
