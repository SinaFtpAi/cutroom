import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import { CUTROOM_TOKEN_ENV } from '../src/commands/sync.js';
import type { CliIO } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

/** Temp workspaces created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp workspace and tracks it for cleanup. */
function tempWorkspace(): string {
  const directory = makeTempDir('cutroom-sync-cli-');
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

/** The fake CUTROOM_TOKEN value; tests assert it never reaches stdout. */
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

/** Writes one issue and one feedback line into the workspace `.cutroom`. */
function seedSyncFiles(workspaceDir: string): void {
  writeTextFile(
    join(workspaceDir, '.cutroom', 'issues.jsonl'),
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
    join(workspaceDir, '.cutroom', 'feedback.jsonl'),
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

describe('cutroom sync push (P9.12)', () => {
  it('pushes unsent events with the CUTROOM_TOKEN bearer and marks them', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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

    const issues = readLines(join(workspaceDir, '.cutroom', 'issues.jsonl'));
    expect(issues[0]?.pushedAt).toEqual(expect.any(String));
    expect(issues[1]?.pushedAt).toBe('2026-12-14T01:00:00.000Z');
    const feedback = readLines(join(workspaceDir, '.cutroom', 'feedback.jsonl'));
    expect(feedback[0]?.pushedAt).toEqual(expect.any(String));

    // Done-when: a second push sends nothing.
    const second = fakeServerFetch();
    const secondCapture = captureCli({
      cwd: workspaceDir,
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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
    const issues = readLines(join(workspaceDir, '.cutroom', 'issues.jsonl'));
    expect(issues[0]?.pushedAt).toEqual(expect.any(String));
    const feedback = readLines(join(workspaceDir, '.cutroom', 'feedback.jsonl'));
    expect(feedback[0]?.pushedAt).toBeUndefined();

    const retry = fakeServerFetch();
    const retryCapture = captureCli({
      cwd: workspaceDir,
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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

  it('refuses to push without CUTROOM_TOKEN and sends nothing', async () => {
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
    expect(envelope.findings[0]?.hint).toContain('CUTROOM_TOKEN');
    expect(requests).toHaveLength(0);
  });

  it('refuses to push without --server', async () => {
    const workspaceDir = tempWorkspace();
    seedSyncFiles(workspaceDir);
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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

describe('cutroom sync pull (P9.12)', () => {
  it('fetches formats into a read-only workspace file', async () => {
    const workspaceDir = tempWorkspace();
    mkdirSync(join(workspaceDir, '.cutroom'), { recursive: true });
    const { fetchFn, requests } = fakeServerFetch();
    const capture = captureCli({
      cwd: workspaceDir,
      env: { [CUTROOM_TOKEN_ENV]: FAKE_TOKEN },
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

    const formatsPath = join(workspaceDir, '.cutroom', 'formats.json');
    const parsed = JSON.parse(readFileSync(formatsPath, 'utf8')) as { id: string }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.id).toBe('20000000-0000-4000-8000-000000000001');
    expect(statSync(formatsPath).mode & 0o222).toBe(0);
    expect(resultRecord(parseEnvelopeJson(capture.stdoutText()))).toMatchObject({
      formatsWritten: 1,
    });
  });
});
