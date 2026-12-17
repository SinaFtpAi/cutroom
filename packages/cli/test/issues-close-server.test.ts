import { describe, expect, it } from 'vitest';

import {
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_SERVER_AUDIT_CODE,
} from '../src/commands/issues-vocabulary.js';
import { IssuesCloseResultSchema } from '../src/index.js';
import { makeTempDir, parseEnvelopeJson, removeTempDir, resultRecord } from './support.js';
import {
  REGRESSED_FINGERPRINT,
  SERVER_URL,
  TEST_TOKEN,
  fetchBody,
  fetchUrl,
  jsonResponse,
  runWithFetch,
} from './issues-server-helpers.js';

describe('cutwright issues close (server mode, P13.03)', () => {
  it('posts a verdict to the server and returns the updated issue', async () => {
    const workspaceDirectory = makeTempDir('cutwright-close-server-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
    const workspaceDirectory = makeTempDir('cutwright-close-invalid-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(missingReason.exitCode).toBe(1);
      expect(parseEnvelopeJson(missingReason.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_INVALID_VERDICT_CODE,
      );

      const missingPrimary = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'duplicate', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(missingFixTest.exitCode).toBe(1);
      expect(called).toBe(false);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('posts duplicate and fixed verdicts with their required extras', async () => {
    const workspaceDirectory = makeTempDir('cutwright-close-extras-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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

  it('returns server findings from a 400 answer with the status as context', async () => {
    const workspaceDirectory = makeTempDir('cutwright-close-400-');
    try {
      const { exitCode, captured } = await runWithFetch(
        [
          'issues',
          'close',
          'issue-1',
          '--verdict',
          'wontfix',
          '--note',
          'x',
          '--server',
          SERVER_URL,
          '--json',
        ],
        workspaceDirectory,
        () =>
          Promise.resolve(
            jsonResponse(
              {
                ok: false,
                findings: [
                  {
                    code: 'CR-E9808',
                    message: 'This issue was already decided as fixed.',
                    hint: 'Reopen the issue before closing it as wontfix.',
                    data: { issueId: 'issue-1' },
                  },
                ],
              },
              400,
            ),
          ),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(1);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings[0]).toMatchObject({
        code: 'CR-E9808',
        message: 'This issue was already decided as fixed.',
        hint: 'Reopen the issue before closing it as wontfix.',
        data: { issueId: 'issue-1', status: 400 },
      });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('maps close transport, refusal and bad-answer failures to findings', async () => {
    const workspaceDirectory = makeTempDir('cutwright-close-failures-');
    try {
      const noServer = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('must not be called')),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(noServer.exitCode).toBe(1);
      expect(parseEnvelopeJson(noServer.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const unreachable = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('network down')),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(unreachable.exitCode).toBe(1);
      expect(parseEnvelopeJson(unreachable.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const badAnswer = await runWithFetch(
        ['issues', 'close', 'issue-1', '--verdict', 'fix', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.resolve(jsonResponse({ ok: true, command: 'issues.verdict', result: {} })),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
              findings: [{ code: 'CR-E9809', message: 'An idea needs the owner.' }],
            }),
          ),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(refused.exitCode).toBe(1);
      expect(parseEnvelopeJson(refused.captured.stdoutText()).findings[0]?.code).toBe('CR-E9809');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });
});
