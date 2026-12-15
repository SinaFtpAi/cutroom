import { describe, expect, it } from 'vitest';

import { IssueStore, makeIssueEvent } from '@cutroom/core';

import {
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_SERVER_AUDIT_CODE,
} from '../../learn/src/issues/index.js';
import { IssuesAuditResultSchema, IssuesCloseResultSchema, runCli } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';

/** Server base URL every server-mode test points at. */
const SERVER_URL = 'https://server.test';

/** Bearer token value the tests set in the environment. */
const TEST_TOKEN = 'test-token-value-never-printed';

/** Fingerprint of the first server issue row. */
const REGRESSED_FINGERPRINT = '1'.repeat(64);

/** Fingerprint of the second server issue row. */
const FIXED_FINGERPRINT = '2'.repeat(64);

/** Fingerprint of the third server issue row. */
const OPEN_FINGERPRINT = '3'.repeat(64);

/** Fingerprint of the fourth server issue row. */
const OPEN_OLDER_FINGERPRINT = '4'.repeat(64);

/**
 * Builds a JSON response for a fake server fetch.
 *
 * @param body - Envelope body to serialize.
 * @param status - HTTP status.
 * @returns The response.
 */
function jsonResponse(body: unknown, status = 200): Response {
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
function fetchUrl(input: Parameters<typeof fetch>[0]): string {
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
function fetchBody(init: RequestInit | undefined): string {
  const body = init?.body;
  return typeof body === 'string' ? body : '';
}

/**
 * Seeds a workspace issues file with two fingerprint groups.
 *
 * @param workspaceDirectory - Workspace to seed.
 * @returns The two seeded fingerprints.
 */
async function seedWorkspaceIssues(workspaceDirectory: string): Promise<{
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
async function runWithFetch(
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

describe('cutroom issues audit (P13.03)', () => {
  it('audits the workspace issues file locally, grouped by fingerprint', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-local-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedWorkspaceIssues(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'audit', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.ok).toBe(true);
      const parsed = IssuesAuditResultSchema.parse(resultRecord(envelope));
      expect(parsed.issues).toHaveLength(2);
      expect(parsed.issues[0]).toMatchObject({
        fingerprint: seeded.sharedFingerprint,
        count: 2,
        state: 'open',
        isIdea: false,
        needsOwnerVerdict: false,
      });
      expect(parsed.issues[1]?.fingerprint).toBe(seeded.otherFingerprint);
      expect(parsed.issues[0]?.lastSeen).toBe('2026-03-01T00:00:00.000Z');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('prints open issues from the server grouped and ordered regressed, count, last seen', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-server-');
    try {
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const fakeFetch: typeof fetch = (input, init) => {
        calls.push({ url: fetchUrl(input), init });
        return Promise.resolve(
          jsonResponse({
            ok: true,
            command: 'issues.list',
            result: {
              issues: [
                {
                  id: 'issue-open-older',
                  fingerprint: OPEN_OLDER_FINGERPRINT,
                  title: 'Older open issue.',
                  state: 'open',
                  count: 3,
                  lastSeen: '2026-12-14T09:00:00.000Z',
                },
                {
                  id: 'issue-fixed',
                  fingerprint: FIXED_FINGERPRINT,
                  title: 'Closed issue.',
                  state: 'fixed',
                  count: 4,
                  lastSeen: '2026-12-15T09:00:00.000Z',
                },
                {
                  id: 'issue-regressed',
                  fingerprint: REGRESSED_FINGERPRINT,
                  title: 'Regressed issue.',
                  state: 'regressed',
                  count: 1,
                  lastSeen: '2026-12-13T09:00:00.000Z',
                },
                {
                  id: 'issue-open-newer',
                  fingerprint: OPEN_FINGERPRINT,
                  title: 'Newer open issue.',
                  state: 'open',
                  count: 3,
                  lastSeen: '2026-12-15T08:00:00.000Z',
                },
              ],
            },
          }),
        );
      };
      const { exitCode, captured } = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${SERVER_URL}/api/issues`);
      expect(calls[0]?.init?.method).toBe('GET');
      const headers = new Headers(calls[0]?.init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TEST_TOKEN}`);
      expect(captured.stdoutText()).not.toContain(TEST_TOKEN);

      const envelope = parseEnvelopeJson(captured.stdoutText());
      const parsed = IssuesAuditResultSchema.parse(resultRecord(envelope));
      expect(parsed.issues.map((issue) => issue.id)).toEqual([
        'issue-regressed',
        'issue-open-newer',
        'issue-open-older',
      ]);
      expect(parsed.issues[0]?.state).toBe('regressed');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('prints human audit lines ordered with the regressed marker', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-human-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      await seedWorkspaceIssues(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'audit'], captured.io);
      expect(exitCode).toBe(0);
      const lines = captured.stdoutText().trim().split('\n');
      const groupLines = lines.filter(
        (line) => !line.startsWith('  ') && !line.startsWith('issues audit:'),
      );
      expect(groupLines).toHaveLength(2);
      expect(groupLines[0]).toContain('x2');
      expect(groupLines[0]).toContain('CR-E4304');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('prints the server issue id in human audit lines so close can use it', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-human-server-');
    try {
      const fakeFetch: typeof fetch = () =>
        Promise.resolve(
          jsonResponse({
            ok: true,
            command: 'issues.list',
            result: {
              issues: [
                {
                  id: 'issue-regressed',
                  fingerprint: REGRESSED_FINGERPRINT,
                  title: 'Regressed issue.',
                  state: 'regressed',
                  count: 1,
                  lastSeen: '2026-12-13T09:00:00.000Z',
                },
              ],
            },
          }),
        );
      const { exitCode, captured } = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(0);
      expect(captured.stdoutText()).toContain('REGRESSED');
      expect(captured.stdoutText()).toContain('issue-regressed');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses a server audit without a token or a reachable server', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-refuse-');
    try {
      let called = false;
      const fakeFetch: typeof fetch = () => {
        called = true;
        return Promise.reject(new Error('must not be called'));
      };
      const noToken = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
      );
      expect(noToken.exitCode).toBe(1);
      const noTokenEnvelope = parseEnvelopeJson(noToken.captured.stdoutText());
      expect(noTokenEnvelope.findings[0]?.code).toBe(ISSUE_SERVER_AUDIT_CODE);
      expect(called).toBe(false);

      const serverError = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.resolve(jsonResponse({ ok: false, findings: [] }, 500)),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(serverError.exitCode).toBe(1);
      const errorEnvelope = parseEnvelopeJson(serverError.captured.stdoutText());
      expect(errorEnvelope.findings[0]?.code).toBe(ISSUE_SERVER_AUDIT_CODE);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('maps server transport, envelope and result failures to CR-E9804', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-failures-');
    try {
      const unreachable = await runWithFetch(
        ['issues', 'audit', '--server', `${SERVER_URL}/`, '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('network down')),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(unreachable.exitCode).toBe(1);
      expect(parseEnvelopeJson(unreachable.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const badEnvelope = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.resolve(jsonResponse({ hello: 'world' })),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(badEnvelope.exitCode).toBe(1);
      expect(parseEnvelopeJson(badEnvelope.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const badResult = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () =>
          Promise.resolve(
            jsonResponse({ ok: true, command: 'issues.list', result: { issues: 'nope' } }),
          ),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(badResult.exitCode).toBe(1);
      expect(parseEnvelopeJson(badResult.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const refused = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () =>
          Promise.resolve(
            jsonResponse({
              ok: false,
              findings: [{ code: 'CR-E9801', message: 'No such issue.', hint: 'Check the id.' }],
            }),
          ),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(refused.exitCode).toBe(1);
      const refusedEnvelope = parseEnvelopeJson(refused.captured.stdoutText());
      expect(refusedEnvelope.findings[0]).toMatchObject({
        code: 'CR-E9801',
        message: 'No such issue.',
        hint: 'Check the id.',
      });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('flags local idea groups as needing the owner verdict in json and human audit', async () => {
    const workspaceDirectory = makeTempDir('cutroom-audit-idea-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedWorkspaceIssues(workspaceDirectory);
      const store = new IssueStore(workspaceDirectory);
      const idea = makeIssueEvent(
        { source: 'agent', kind: 'idea', text: 'Add a soft shadow to lower thirds.', data: {} },
        { id: 'seed-idea', at: '2026-04-01T00:00:00.000Z' },
      );
      await store.appendAll([idea]);

      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'audit', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const parsed = IssuesAuditResultSchema.parse(
        resultRecord(parseEnvelopeJson(captured.stdoutText())),
      );
      const ideaEntry = parsed.issues.find((issue) => issue.isIdea);
      expect(ideaEntry).toMatchObject({ needsOwnerVerdict: true, state: 'open' });
      const sharedEntry = parsed.issues.find(
        (issue) => issue.fingerprint === seeded.sharedFingerprint,
      );
      expect(sharedEntry?.nearDuplicates).toHaveLength(1);
      expect(sharedEntry?.nearDuplicates[0]?.fingerprint).toBe(seeded.otherFingerprint);
      expect(sharedEntry?.nearDuplicates[0]?.ratio).toBeGreaterThan(0);

      const human = captureCli({ cwd: workspaceDirectory });
      expect(await runCli(['issues', 'audit'], human.io)).toBe(0);
      expect(human.stdoutText()).toContain('needs the owner verdict (idea)');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });
});

describe('cutroom issues close (server mode, P13.03)', () => {
  it('posts a verdict to the server and returns the updated issue', async () => {
    const workspaceDirectory = makeTempDir('cutroom-close-server-');
    try {
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const fakeFetch: typeof fetch = (input, init) => {
        calls.push({ url: fetchUrl(input), init });
        return Promise.resolve(
          jsonResponse({
            ok: true,
            command: 'issues.verdict',
            result: {
              id: 'issue-1',
              fingerprint: REGRESSED_FINGERPRINT,
              title: 'Caption clipped.',
              state: 'fix',
              count: 2,
            },
          }),
        );
      };
      const { exitCode, captured } = await runWithFetch(
        [
          'issues',
          'close',
          'issue-1',
          '--verdict',
          'fix',
          '--note',
          'Turn this into a task.',
          '--server',
          SERVER_URL,
          '--json',
        ],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${SERVER_URL}/api/issues/issue-1/verdict`);
      expect(calls[0]?.init?.method).toBe('POST');
      expect(JSON.parse(fetchBody(calls[0]?.init))).toEqual({
        verdict: 'fix',
        note: 'Turn this into a task.',
      });
      const envelope = parseEnvelopeJson(captured.stdoutText());
      const parsed = IssuesCloseResultSchema.parse(resultRecord(envelope));
      expect(parsed.issue).toMatchObject({ id: 'issue-1', state: 'fix' });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses incomplete verdicts before calling the server', async () => {
    const workspaceDirectory = makeTempDir('cutroom-close-invalid-');
    try {
      let called = false;
      const fakeFetch: typeof fetch = () => {
        called = true;
        return Promise.reject(new Error('must not be called'));
      };
      const missingReason = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'wontfix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(missingReason.exitCode).toBe(1);
      expect(parseEnvelopeJson(missingReason.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_INVALID_VERDICT_CODE,
      );

      const missingPrimary = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'duplicate', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(missingPrimary.exitCode).toBe(1);

      const missingFixTest = await runWithFetch(
        [
          'issues',
          'close',
          'issue-1',
          '--verdict',
          'fixed',
          '--fix-commit',
          'abc1234',
          '--server',
          SERVER_URL,
          '--json',
        ],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(missingFixTest.exitCode).toBe(1);
      expect(called).toBe(false);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('posts duplicate and fixed verdicts with their required extras', async () => {
    const workspaceDirectory = makeTempDir('cutroom-close-extras-');
    try {
      const bodies: unknown[] = [];
      const fakeFetch: typeof fetch = (_input, init) => {
        bodies.push(JSON.parse(fetchBody(init)) as unknown);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            command: 'issues.verdict',
            result: {
              id: 'issue-1',
              fingerprint: REGRESSED_FINGERPRINT,
              title: 'Caption clipped.',
              state: 'duplicate',
              count: 2,
            },
          }),
        );
      };
      const duplicate = await runWithFetch(
        [
          'issues',
          'close',
          'issue-1',
          '--verdict',
          'duplicate',
          '--duplicate-of',
          'issue-2',
          '--server',
          SERVER_URL,
          '--json',
        ],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(duplicate.exitCode).toBe(0);
      expect(bodies[0]).toEqual({ verdict: 'duplicate', duplicateOf: 'issue-2' });

      const fixed = await runWithFetch(
        [
          'issues',
          'close',
          'issue-1',
          '--verdict',
          'fixed',
          '--fix-commit',
          'abc1234',
          '--fix-test',
          'packages/learn/test/issues.test.ts',
          '--server',
          SERVER_URL,
          '--json',
        ],
        workspaceDirectory,
        fakeFetch,
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(fixed.exitCode).toBe(0);
      expect(bodies[1]).toEqual({
        verdict: 'fixed',
        fixCommit: 'abc1234',
        fixTest: 'packages/learn/test/issues.test.ts',
      });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('maps close transport, refusal and bad-answer failures to findings', async () => {
    const workspaceDirectory = makeTempDir('cutroom-close-failures-');
    try {
      const noServer = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('must not be called')),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(noServer.exitCode).toBe(1);
      expect(parseEnvelopeJson(noServer.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const unreachable = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('network down')),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(unreachable.exitCode).toBe(1);
      expect(parseEnvelopeJson(unreachable.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const badAnswer = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.resolve(jsonResponse({ ok: true, command: 'issues.verdict', result: {} })),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(badAnswer.exitCode).toBe(1);
      expect(parseEnvelopeJson(badAnswer.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const refused = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () =>
          Promise.resolve(
            jsonResponse({
              ok: false,
              findings: [{ code: 'CR-E9803', message: 'An idea needs the owner.' }],
            }),
          ),
        { CUTROOM_TOKEN: TEST_TOKEN },
      );
      expect(refused.exitCode).toBe(1);
      expect(parseEnvelopeJson(refused.captured.stdoutText()).findings[0]?.code).toBe('CR-E9803');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });
});
