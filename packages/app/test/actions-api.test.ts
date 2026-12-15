import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import { createActionApiClient } from '../src/actions/api.js';
import type { ActionApi } from '../src/actions/api.js';
import { translate } from '../src/i18n/messages.js';

/**
 * Action and command API client (task P12.09): the command box posts
 * its text and page context to `POST /api/command`, actions dispatch
 * through `POST /api/actions/:name` with the strict registry body,
 * and every reply is parsed at the boundary with findings on failure.
 */

/**
 * Builds one envelope JSON body as the server returns it.
 *
 * @param result - The envelope result value.
 * @param ok - Whether the call succeeded.
 * @param findings - Error findings when it did not.
 * @returns The JSON text.
 */
function envelopeJson(result: unknown, ok = true, findings: unknown[] = []): string {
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
 * A fake fetch that records each call and answers through a handler.
 *
 * @param handler - Builds the response body for one call.
 * @returns The fake fetch and recorded calls.
 */
function fakeFetch(handler: (url: string, method: string, body: unknown) => string): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: unknown }[];
} {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body === undefined ? undefined : (JSON.parse(init.body) as unknown);
    calls.push({ url, method, body });
    const reply = handler(url, method, body);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(reply) as unknown),
      text: () => Promise.resolve(reply),
    });
  };
  return { fetchFn, calls };
}

/**
 * Builds a client around a fake fetch.
 *
 * @param fetchFn - The fake fetch.
 * @returns The action API client.
 */
function clientWith(fetchFn: FetchLike): ActionApi {
  return createActionApiClient({ baseUrl: 'https://factory.example.test', fetchFn });
}

describe('command proposals', () => {
  it('posts the text and only the present page context to POST /api/command', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        proposals: [
          {
            action: 'set-priority',
            input: { projectId: 'project-16', priority: 'urgent' },
            requiresConfirmation: false,
          },
          {
            action: 'move-edit',
            input: { editId: 'edit-16', beforeEditId: 'edit-17' },
            requiresConfirmation: false,
          },
        ],
      }),
    );
    const client = clientWith(fetchFn);
    const proposals = await client.proposeCommand('make reel 16 urgent and move it before 17', {
      projectId: 'project-16',
    });
    expect(proposals).toEqual([
      {
        action: 'set-priority',
        input: { projectId: 'project-16', priority: 'urgent' },
        requiresConfirmation: false,
      },
      {
        action: 'move-edit',
        input: { editId: 'edit-16', beforeEditId: 'edit-17' },
        requiresConfirmation: false,
      },
    ]);
    expect(calls[0]).toEqual({
      url: 'https://factory.example.test/api/command',
      method: 'POST',
      body: {
        text: 'make reel 16 urgent and move it before 17',
        context: { projectId: 'project-16' },
      },
    });
  });

  it('forwards loaded project edits in the command context and omits an empty edit list', async () => {
    const { fetchFn, calls } = fakeFetch(() => envelopeJson({ proposals: [] }));
    const client = clientWith(fetchFn);
    const edits = [
      { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
      { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
    ];
    await client.proposeCommand('make reel 16 urgent', { editId: 'edit-16', edits });
    expect(calls[0]?.body).toEqual({
      text: 'make reel 16 urgent',
      context: { editId: 'edit-16', edits },
    });
    await client.proposeCommand('make reel 16 urgent', { projectId: 'project-16', edits: [] });
    expect(calls[1]?.body).toEqual({
      text: 'make reel 16 urgent',
      context: { projectId: 'project-16' },
    });
  });

  it('accepts the actions wrapper, a bare list and a name field with destructive defaults', async () => {
    const replies = [
      envelopeJson({
        actions: [
          {
            name: 'delete-edit',
            input: { editId: 'edit-1' },
            destructive: true,
            title: 'Delete an edit',
            description: 'Removes it.',
          },
        ],
      }),
      envelopeJson([{ action: 'set-priority', input: { projectId: 'p', priority: 'high' } }]),
    ];
    let index = 0;
    const { fetchFn } = fakeFetch(() => replies[index++] ?? envelopeJson([]));
    const client = clientWith(fetchFn);
    await expect(client.proposeCommand('delete edit 1', {})).resolves.toEqual([
      {
        action: 'delete-edit',
        input: { editId: 'edit-1' },
        requiresConfirmation: true,
        title: 'Delete an edit',
        description: 'Removes it.',
      },
    ]);
    await expect(client.proposeCommand('make it high', {})).resolves.toEqual([
      {
        action: 'set-priority',
        input: { projectId: 'p', priority: 'high' },
        requiresConfirmation: false,
      },
    ]);
  });

  it('treats publish as requiring confirmation and keeps an empty context object', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        proposals: [{ action: 'publish-edit', input: {}, publish: true }],
      }),
    );
    const client = clientWith(fetchFn);
    const proposals = await client.proposeCommand('publish it', {});
    expect(proposals[0]?.requiresConfirmation).toBe(true);
    expect(calls[0]?.body).toEqual({ text: 'publish it', context: {} });
  });

  it('rejects a proposal without an action name as malformed', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson({ proposals: [{ input: {} }] }));
    const client = clientWith(fetchFn);
    await expect(client.proposeCommand('do it', {})).rejects.toBeInstanceOf(ApiError);
  });

  it('sends Persian command text unchanged to the server', async () => {
    const { fetchFn, calls } = fakeFetch(() => envelopeJson({ proposals: [] }));
    const client = clientWith(fetchFn);
    const persianText = 'ریل ۱۶ را فوری کن و پیش از ۱۷ بگذار';
    await expect(client.proposeCommand(persianText, {})).resolves.toEqual([]);
    expect(calls[0]?.body).toEqual({ text: persianText, context: {} });
  });
});

describe('action dispatch', () => {
  it('posts one action input to POST /api/actions/:name and sends confirmed only when true', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        status: 'queued',
        jobId: 'job-1',
        action: {
          id: 'action-1',
          name: 'new-project',
          state: 'queued',
          mode: 'agent',
          input: { name: 'Demo Series', priority: 'high' },
          plan: null,
          result: null,
        },
      }),
    );
    const client = clientWith(fetchFn);
    const submission = await client.dispatchAction('new-project', {
      name: 'Demo Series',
      priority: 'high',
    });
    expect(submission).toMatchObject({
      actionId: 'action-1',
      name: 'new-project',
      input: { name: 'Demo Series', priority: 'high' },
      state: 'queued',
      status: 'queued',
      jobId: 'job-1',
      record: { id: 'action-1', name: 'new-project', state: 'queued' },
    });
    expect(calls[0]).toEqual({
      url: 'https://factory.example.test/api/actions/new-project',
      method: 'POST',
      body: { input: { name: 'Demo Series', priority: 'high' } },
    });

    await client.dispatchAction('delete-edit', { editId: 'edit-1' }, { confirmed: true });
    expect(calls[1]?.body).toEqual({ input: { editId: 'edit-1' }, confirmed: true });
  });

  it('reads a bare action id, an actionId wrapper and a bare action record', async () => {
    const replies = [
      envelopeJson('action-plain'),
      envelopeJson({ actionId: 'action-wrapped', state: 'done' }),
      envelopeJson({
        id: 'action-record',
        name: 'move-edit',
        state: 'done',
        input: { editId: 'edit-1', beforeEditId: 'edit-2' },
        plan: null,
        result: { editId: 'edit-1', order: 2 },
      }),
    ];
    let index = 0;
    const { fetchFn } = fakeFetch(() => replies[index++] ?? envelopeJson(''));
    const client = clientWith(fetchFn);
    await expect(client.dispatchAction('move-edit', { editId: 'edit-1' })).resolves.toMatchObject({
      actionId: 'action-plain',
      name: 'move-edit',
    });
    await expect(client.dispatchAction('move-edit', { editId: 'edit-1' })).resolves.toMatchObject({
      actionId: 'action-wrapped',
      state: 'done',
    });
    const record = await client.dispatchAction('move-edit', { editId: 'edit-1' });
    expect(record).toMatchObject({
      actionId: 'action-record',
      name: 'move-edit',
      state: 'done',
      record: { id: 'action-record', state: 'done', result: { order: 2 } },
    });
  });

  it('reads an awaiting-confirmation outcome with its proposed action id', async () => {
    const { fetchFn } = fakeFetch(() =>
      envelopeJson({
        status: 'awaiting-confirmation',
        pendingActionId: 'pending-1',
        action: {
          id: 'action-delete',
          name: 'delete-edit',
          state: 'proposed',
          mode: 'direct',
          input: { editId: 'edit-1' },
          plan: null,
          result: { awaitingConfirmation: true },
        },
      }),
    );
    const client = clientWith(fetchFn);
    const submission = await client.dispatchAction('delete-edit', { editId: 'edit-1' });
    expect(submission).toMatchObject({
      actionId: 'action-delete',
      state: 'proposed',
      status: 'awaiting-confirmation',
      pendingActionId: 'pending-1',
    });
  });

  it('confirms one proposed action at POST /api/actions/:id/confirm with an empty body', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        status: 'done',
        action: {
          id: 'pending-1',
          name: 'delete-edit',
          state: 'done',
          mode: 'direct',
          input: { editId: 'edit-16' },
          plan: null,
          result: { deleted: true },
        },
      }),
    );
    const client = clientWith(fetchFn);
    const submission = await client.confirmAction('pending-1');
    expect(submission).toMatchObject({
      actionId: 'pending-1',
      name: 'delete-edit',
      status: 'done',
      state: 'done',
      record: { id: 'pending-1', state: 'done', result: { deleted: true } },
    });
    expect(calls[0]).toEqual({
      url: 'https://factory.example.test/api/actions/pending-1/confirm',
      method: 'POST',
      body: {},
    });
  });

  it('rejects a dispatch reply with no action id as malformed', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson({ nothing: true }));
    const client = clientWith(fetchFn);
    await expect(client.dispatchAction('move-edit', { editId: 'e1' })).rejects.toBeInstanceOf(
      ApiError,
    );
  });
});

describe('action client failures', () => {
  it('turns a server finding into an ApiError with message and hint', async () => {
    const { fetchFn } = fakeFetch(() =>
      envelopeJson(undefined, false, [
        {
          code: 'CR-E9354',
          severity: 'error',
          message: 'Person confirmation needed.',
          hint: 'Ask a person to confirm.',
        },
      ]),
    );
    const client = clientWith(fetchFn);
    const failure: unknown = await client.dispatchAction('delete-edit', { editId: 'e1' }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
    if (failure instanceof ApiError) {
      expect(failure.findings[0]?.code).toBe('CR-E9354');
      expect(failure.message).toBe('Person confirmation needed.');
    }
  });

  it('localises network, unreadable, malformed and missing-result replies', async () => {
    const failingFetch: FetchLike = () => Promise.reject(new Error('socket closed'));
    const network = clientWith(failingFetch);
    const networkFailure: unknown = await network.proposeCommand('x', {}).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(networkFailure).toBeInstanceOf(ApiError);
    if (networkFailure instanceof ApiError) {
      expect(networkFailure.findings[0]?.message).toBe(translate('en', 'error.network.message'));
      expect(networkFailure.message).not.toContain('socket');
    }

    const unreadableFetch: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new Error('bad json')),
      });
    const unreadable: unknown = await clientWith(unreadableFetch)
      .proposeCommand('x', {})
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(unreadable).toBeInstanceOf(ApiError);
    if (unreadable instanceof ApiError) {
      expect(unreadable.findings[0]?.message).toBe(translate('en', 'error.unreadable.message'));
    }

    const malformedFetch: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ nope: true }),
      });
    const malformed: unknown = await clientWith(malformedFetch)
      .proposeCommand('x', {})
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(malformed).toBeInstanceOf(ApiError);
    if (malformed instanceof ApiError) {
      expect(malformed.findings[0]?.message).toBe(translate('en', 'error.malformed.message'));
    }

    const noResultFetch: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            command: 'test',
            version: '0.1.0',
            durationMs: 1,
            findings: [],
          }),
      });
    const noResult: unknown = await clientWith(noResultFetch)
      .proposeCommand('x', {})
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(noResult).toBeInstanceOf(ApiError);
    if (noResult instanceof ApiError) {
      expect(noResult.findings[0]?.message).toBe(translate('en', 'error.noResult.message'));
    }
  });

  it('synthesises requestFailed for an error envelope with no finding and Persian text on request', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson(undefined, false, []));
    const client = createActionApiClient({
      baseUrl: '',
      fetchFn,
      language: () => 'fa',
    });
    const failure: unknown = await client.proposeCommand('x', {}).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
    if (failure instanceof ApiError) {
      expect(failure.findings[0]?.message).toBe(translate('fa', 'error.requestFailed.message'));
    }
  });
});
