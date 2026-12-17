import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FeedbackStore, makeFeedbackEvent } from '@cutwright/core';

import { runCli } from '../src/index.js';
import { CUTWRIGHT_TOKEN_ENV } from '../src/commands/sync.js';
import type { CliIO } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/** Temp workspaces created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp workspace and tracks it for cleanup. */
function tempWorkspace(): string {
  const directory = makeTempDir('cutwright-sync-cli-');
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

/** The fake CUTWRIGHT_TOKEN value; tests assert it never reaches stdout. */
const FAKE_TOKEN = 'sync-test-token-value';

/** One recorded fake-server request. */
interface FakeRequest {
  /** Request URL as the command built it. */
  url: string;
  /** Method, upper case. */
  method: string;
  /** JSON body parsed back, when one was sent. */
  body: Record<string, unknown> | undefined;
  /** Authorization header as sent. */
  authorization: string | undefined;
}

/**
 * Builds a fetch double that plays the sync server: records every
 * request, answers issue/feedback POSTs with the posted id, and lists
 * one format for pull. `failOnPost` (1-based among POSTs, zero off)
 * makes that POST answer 500.
 *
 * @param options - Failure knob and format payload.
 * @returns The fetch double plus the recorded requests.
 */
function fakeServerFetch(options: { failOnPost?: number; formats?: unknown } = {}): {
  fetchFn: CliIO['syncFetch'];
  requests: FakeRequest[];
} {
  const requests: FakeRequest[] = [];
  let posts = 0;
  const fetchFn: CliIO['syncFetch'] = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({ url, method, body, authorization: headers.get('authorization') ?? undefined });
    if (method === 'POST') {
      posts += 1;
      if (posts === (options.failOnPost ?? 0)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              findings: [
                {
                  code: 'CR-E9505',
                  severity: 'error',
                  title: 'x',
                  message: 'no',
                  hint: 'no',
                  docs: 'd',
                },
              ],
            }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            command: 'sync',
            version: 1,
            durationMs: 1,
            findings: [],
            result: { id: body?.id ?? '00000000-0000-4000-8000-000000000099' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          command: 'formats.list',
          version: 1,
          durationMs: 1,
          findings: [],
          result: {
            formats: options.formats ?? [
              {
                id: '20000000-0000-4000-8000-000000000001',
                workspaceId: '20000000-0000-4000-8000-000000000002',
                creatorId: '20000000-0000-4000-8000-000000000003',
                kind: 'reel',
                currentVersionId: null,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  };
  return { fetchFn, requests };
}

/** Writes one issue and one feedback line into the workspace `.cutwright`. */
function seedSyncFiles(workspaceDir: string): void {
  writeTextFile(
    join(workspaceDir, '.cutwright', 'issues.jsonl'),
    `${JSON.stringify({
      id: '00000000-0000-4000-8000-000000000001',
      source: 'run',
      kind: 'crash',
      text: 'Exporter crashed.',
      at: '2026-12-14T00:00:00.000Z',
    })}\n${JSON.stringify({
      id: '00000000-0000-4000-8000-000000000002',
      source: 'sync',
      kind: 'slow',
      text: 'Already pushed.',
      at: '2026-12-14T00:00:00.000Z',
      pushedAt: '2026-12-14T01:00:00.000Z',
    })}\n`,
  );
  writeTextFile(
    join(workspaceDir, '.cutwright', 'feedback.jsonl'),
    `${JSON.stringify({
      id: '10000000-0000-4000-8000-000000000001',
      kind: 'note',
      text: 'Caption looks wrong.',
      createdAt: '2026-12-14T00:00:00.000Z',
    })}\n`,
  );
}

/** Reads one seeded JSONL file back as records. */
function readLines(filePath: string): Record<string, unknown>[] {
  return readTextFile(filePath)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('cutwright sync push (P9.12)', () => {
  it('pushes unsent events with the CUTWRIGHT_TOKEN bearer and marks them', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: fetchFn,
    });

    const exit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    expect(exit).toBe(0);
    const posts = requests.filter((request) => request.method === 'POST');
    // Issue 1 and the feedback event; the pushed line stays home.
    expect(posts.map((post) => post.url)).toEqual([
      'http://127.0.0.1:9/api/issue-events',
      'http://127.0.0.1:9/api/feedback-events',
    ]);
    expect(posts.map((post) => post.body?.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000001',
    ]);
    for (const post of posts) {
      expect(post.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    }
    // The token value itself never reaches stdout.
    expect(capture.stdoutText()).not.toContain(FAKE_TOKEN);

    const issues = readLines(join(workspaceDir, '.cutwright', 'issues.jsonl'));
    expect(issues[0]?.pushedAt).toEqual(expect.any(String));
    expect(issues[1]?.pushedAt).toBe('2026-12-14T01:00:00.000Z');
    const feedback = readLines(join(workspaceDir, '.cutwright', 'feedback.jsonl'));
    expect(feedback[0]?.pushedAt).toEqual(expect.any(String));

    // Done-when: a second push sends nothing.
    const second = fakeServerFetch();
    const secondCapture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: second.fetchFn,
    });
    const secondExit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      secondCapture.io,
    );
    expect(secondExit).toBe(0);
    expect(second.requests).toHaveLength(0);
    expect(resultRecord(parseEnvelopeJson(secondCapture.stdoutText()))).toMatchObject({
      issuesPushed: 0,
      feedbackPushed: 0,
    });
  });

  it('marks nothing when the server refuses, then resends the batch', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const failing = fakeServerFetch({ failOnPost: 2 });
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: failing.fetchFn,
    });

    const exit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9513');
    expect(capture.stdoutText()).not.toContain(FAKE_TOKEN);
    // One batch (issue + feedback are separate files/batches): the issue
    // file batch finished before the feedback refusal? No - each file
    // pushes in its own batches, issues first, so issue 1 is marked and
    // the feedback event is not. The retry below resends only feedback.
    const issues = readLines(join(workspaceDir, '.cutwright', 'issues.jsonl'));
    expect(issues[0]?.pushedAt).toEqual(expect.any(String));
    const feedback = readLines(join(workspaceDir, '.cutwright', 'feedback.jsonl'));
    expect(feedback[0]?.pushedAt).toBeUndefined();

    const retry = fakeServerFetch();
    const retryCapture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: retry.fetchFn,
    });
    const retryExit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      retryCapture.io,
    );
    expect(retryExit).toBe(0);
    expect(retry.requests.map((request) => request.body?.id)).toEqual([
      '10000000-0000-4000-8000-000000000001',
    ]);
  });

  it('refuses to push without CUTWRIGHT_TOKEN and sends nothing', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({ cwd: workspaceDir, env: {}, syncFetch: fetchFn });

    const exit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('CUTWRIGHT_TOKEN');
    expect(requests).toHaveLength(0);
  });

  it('pushes real FeedbackStore lines including text-less redo and approve (B1)', async () => {
    const workspaceDir = tempWorkspace();
    const editPath = join(workspaceDir, 'edits', 'one');
    const store = new FeedbackStore(workspaceDir);
    // Written through the real store append path, as the standalone
    // captures do: `edit`/`at` names, a free topic and no text on redo
    // and approve (audit B1).
    const note = makeFeedbackEvent(
      {
        kind: 'note',
        text: 'The caption reads backwards here.',
        edit: editPath,
        topic: 'colour-grade-again',
        range: { startFrame: 10, endFrame: 20 },
      },
      { id: '10000000-0000-4000-8000-000000000021', at: '2026-12-14T00:00:00.000Z' },
    );
    const redo = makeFeedbackEvent(
      { kind: 'redo', edit: editPath },
      { id: '10000000-0000-4000-8000-000000000022', at: '2026-12-14T01:00:00.000Z' },
    );
    const approve = makeFeedbackEvent(
      { kind: 'approve' },
      { id: '10000000-0000-4000-8000-000000000023', at: '2026-12-14T02:00:00.000Z' },
    );
    await store.append(note);
    await store.append(redo);
    await store.append(approve);

    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: fetchFn,
    });
    const exit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    expect(exit, capture.stdoutText()).toBe(0);
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((post) => post.url)).toEqual([
      'http://127.0.0.1:9/api/feedback-events',
      'http://127.0.0.1:9/api/feedback-events',
      'http://127.0.0.1:9/api/feedback-events',
    ]);
    expect(posts[0]?.body).toMatchObject({
      id: note.id,
      editId: editPath,
      createdAt: '2026-12-14T00:00:00.000Z',
      topic: 'colour-grade-again',
      range: { start: 10, end: 20 },
      text: 'The caption reads backwards here.',
    });
    expect(posts[1]?.body).toMatchObject({ id: redo.id, editId: editPath });
    expect(posts[1]?.body?.text).toBeUndefined();
    expect(posts[2]?.body).toMatchObject({ id: approve.id });
    expect(posts[2]?.body?.text).toBeUndefined();

    // The file keeps its standalone shape and gains only pushedAt.
    const feedback = readLines(join(workspaceDir, '.cutwright', 'feedback.jsonl'));
    expect(feedback).toHaveLength(3);
    expect(feedback[0]).toMatchObject({
      edit: editPath,
      at: '2026-12-14T00:00:00.000Z',
      range: { startFrame: 10, endFrame: 20 },
    });
    expect(typeof feedback[0]?.pushedAt).toBe('string');
    expect(feedback[0]?.editId).toBeUndefined();
    expect(feedback[0]?.createdAt).toBeUndefined();
  });

  it('pushes a line written by report --edit <dir> cleanly, preserving the folder path (B2)', async () => {
    const workspaceDir = tempWorkspace();
    writeWorkspaceFixture(workspaceDir);
    // The real writer: `cutwright report --edit <dir>` records the edit
    // folder path (not a UUID) in the issue line (audit B2).
    const reportCapture = captureCli({ cwd: workspaceDir });
    const reportExit = await runCli(
      ['report', 'wrong', 'Caption clipped.', '--edit', 'edits/one', '--json'],
      reportCapture.io,
    );
    expect(reportExit, reportCapture.stdoutText()).toBe(0);
    const editPath = join(workspaceDir, 'edits', 'one');
    const storedLine = readLines(join(workspaceDir, '.cutwright', 'issues.jsonl'))[0];
    expect(storedLine?.edit).toBe(editPath);

    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: fetchFn,
    });
    const exit = await runCli(
      ['sync', 'push', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    // The folder-path line pushes instead of failing the file CR-E9514:
    // the non-UUID edit rides the wire in data.editPath, with no edit
    // UUID field.
    expect(exit, capture.stdoutText()).toBe(0);
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe('http://127.0.0.1:9/api/issue-events');
    expect(posts[0]?.body).toMatchObject({
      source: 'agent',
      kind: 'wrong',
      text: 'Caption clipped.',
      data: { editPath },
    });
    expect(posts[0]?.body?.edit).toBeUndefined();

    // On disk the line keeps its standalone edit path and gains pushedAt.
    const issues = readLines(join(workspaceDir, '.cutwright', 'issues.jsonl'));
    expect(issues[0]).toMatchObject({ edit: editPath });
    expect(typeof issues[0]?.pushedAt).toBe('string');
  });

  it('refuses to push without --server', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: fetchFn,
    });

    const exit = await runCli(['sync', 'push', '--json'], capture.io);

    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--server');
    expect(requests).toHaveLength(0);
    expect(capture.stdoutText()).not.toContain(FAKE_TOKEN);
  });
});

describe('cutwright sync pull (P9.12)', () => {
  it('fetches formats into a read-only workspace file', async () => {
    const workspaceDir = tempWorkspace();
    mkdirSync(join(workspaceDir, '.cutwright'), { recursive: true });
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTWRIGHT_TOKEN_ENV]: FAKE_TOKEN },
      syncFetch: fetchFn,
    });

    const exit = await runCli(
      ['sync', 'pull', '--server', 'http://127.0.0.1:9', '--json'],
      capture.io,
    );

    expect(exit).toBe(0);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET http://127.0.0.1:9/api/formats',
    ]);
    expect(requests[0]?.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(capture.stdoutText()).not.toContain(FAKE_TOKEN);

    const formatsPath = join(workspaceDir, '.cutwright', 'formats.json');
    const parsed = JSON.parse(readFileSync(formatsPath, 'utf8')) as { id: string }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.id).toBe('20000000-0000-4000-8000-000000000001');
    expect(statSync(formatsPath).mode & 0o222).toBe(0);
    expect(resultRecord(parseEnvelopeJson(capture.stdoutText()))).toMatchObject({
      formatsWritten: 1,
    });
  });
});
