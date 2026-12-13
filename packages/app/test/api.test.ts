import { describe, expect, it } from 'vitest';

import { ApiError, createApiClient } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import { displayFindings } from '../src/api/findings.js';
import type { ApiFinding } from '../src/api/findings.js';

/**
 * Typed API client and finding display for the app shell (task P10.01):
 * envelopes are parsed at the boundary, and an error is shown with its
 * message and hint, never a stack trace.
 */

const SIGN_IN_FINDING: ApiFinding = {
  code: 'CR-E9501',
  severity: 'error',
  message: 'Sign-in was refused.',
  hint: 'Check the name and password, then try again.',
  data: { stack: 'fake stack that must never be shown' },
};

/**
 * Builds one envelope JSON body as the server returns it.
 *
 * @param ok - Whether the envelope is a success.
 * @param result - The result value, or undefined for none.
 * @param findings - Findings to carry.
 * @returns The JSON text of the envelope.
 */
function envelopeJson(ok: boolean, result: unknown, findings: ApiFinding[]): string {
  return JSON.stringify({
    ok,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    ...(result === undefined ? {} : { result }),
    findings,
  });
}

/**
 * A fake fetch that records calls and answers from a handler.
 *
 * @param handler - Builds the response text for one call.
 * @returns The fake fetch and the calls it received.
 */
function fakeFetch(handler: (callCount: number, url: string) => string): {
  fetchFn: FetchLike;
  calls: Array<{ url: string; method: string; lastEventId: string | undefined }>;
} {
  const calls: Array<{ url: string; method: string; lastEventId: string | undefined }> = [];
  const fetchFn: FetchLike = (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      lastEventId: headers.get('Last-Event-ID') ?? undefined,
    });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(handler(calls.length, url)) as unknown),
      text: () => Promise.resolve(handler(calls.length, url)),
    });
  };
  return { fetchFn, calls };
}

describe('displayFindings', () => {
  it('keeps only code, message and hint, never data or a stack', () => {
    const shown = displayFindings([SIGN_IN_FINDING]);
    expect(shown).toEqual([
      {
        code: 'CR-E9501',
        message: 'Sign-in was refused.',
        hint: 'Check the name and password, then try again.',
      },
    ]);
    expect(JSON.stringify(shown)).not.toContain('fake stack');
  });
});

describe('ApiClient login and inbox', () => {
  it('signs in through POST /api/auth/login and returns the user', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson(true, { user: { id: 'u1', name: 'Sara', language: 'fa' } }, []),
    );
    const client = createApiClient({ baseUrl: 'https://factory.example.test', fetchFn });
    await expect(client.login('sara', 'secret')).resolves.toEqual({
      id: 'u1',
      name: 'Sara',
      language: 'fa',
    });
    expect(calls[0]?.url).toBe('https://factory.example.test/api/auth/login');
    expect(calls[0]?.method).toBe('POST');
  });

  it('reads an empty inbox from GET /api/me/inbox', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson(true, { items: [] }, []));
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(client.inbox()).resolves.toEqual([]);
  });

  it('reads the instance language and theme from GET /api/instance', async () => {
    const { fetchFn } = fakeFetch(() =>
      envelopeJson(
        true,
        { name: 'Demo', language: 'fa', theme: { tokens: { primary: '#b91c1c' } } },
        [],
      ),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(client.instance()).resolves.toEqual({
      name: 'Demo',
      language: 'fa',
      theme: { tokens: { primary: '#b91c1c' } },
    });
  });

  it('throws an ApiError carrying the server findings, with no stack in the message', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson(false, undefined, [SIGN_IN_FINDING]));
    const client = createApiClient({ baseUrl: '', fetchFn });
    const failure = await client.login('sara', 'wrong').then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
    if (failure instanceof ApiError) {
      expect(failure.message).toBe('Sign-in was refused.');
      expect(displayFindings(failure.findings)).toEqual([
        {
          code: 'CR-E9501',
          message: 'Sign-in was refused.',
          hint: 'Check the name and password, then try again.',
        },
      ]);
    }
  });

  it('maps a network failure to a finding with a hint, not a thrown stack', async () => {
    const failingFetch: FetchLike = () => Promise.reject(new Error('socket closed'));
    const client = createApiClient({ baseUrl: '', fetchFn: failingFetch });
    const failure: unknown = await client.health().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
    if (failure instanceof ApiError) {
      expect(failure.findings).toHaveLength(1);
      expect(failure.findings[0]?.hint).toContain('connection');
    }
  });

  it('rejects a malformed envelope at the boundary', async () => {
    const { fetchFn } = fakeFetch(() => JSON.stringify({ nope: true }));
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(client.health()).rejects.toBeInstanceOf(ApiError);
  });
});
