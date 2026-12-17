import { describe, expect, it } from 'vitest';

import { IssueStore, makeIssueEvent } from '@cutwright/core';

import { ISSUE_SERVER_AUDIT_CODE } from '../src/commands/issues-vocabulary.js';
import { IssuesAuditResultSchema, runCli } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';
import {
  FIXED_FINGERPRINT,
  OPEN_FINGERPRINT,
  OPEN_OLDER_FINGERPRINT,
  REGRESSED_FINGERPRINT,
  SERVER_URL,
  TEST_TOKEN,
  fetchUrl,
  jsonResponse,
  runWithFetch,
  seedWorkspaceIssues,
} from './issues-server-helpers.js';

describe('cutwright issues audit (P13.03)', () => {
  it('audits the workspace issues file locally, grouped by fingerprint', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-local-');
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
    const workspaceDirectory = makeTempDir('cutwright-audit-server-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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

  it('orders server audit rows by last seen instant across mixed UTC offsets', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-offsets-');
    try {
      const fakeFetch: typeof fetch = () =>
        Promise.resolve(
          jsonResponse({
            ok: true,
            command: 'issues.list',
            result: {
              issues: [
                {
                  id: 'issue-offset',
                  fingerprint: OPEN_OLDER_FINGERPRINT,
                  title: 'Offset timestamp issue.',
                  state: 'open',
                  count: 1,
                  lastSeen: '2026-12-15T12:00:00.000+03:30',
                },
                {
                  id: 'issue-utc',
                  fingerprint: OPEN_FINGERPRINT,
                  title: 'UTC timestamp issue.',
                  state: 'open',
                  count: 1,
                  lastSeen: '2026-12-15T09:00:00.000Z',
                },
              ],
            },
          }),
        );
      const { exitCode, captured } = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        fakeFetch,
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(0);
      const parsed = IssuesAuditResultSchema.parse(
        resultRecord(parseEnvelopeJson(captured.stdoutText())),
      );
      expect(parsed.issues.map((issue) => issue.id)).toEqual(['issue-utc', 'issue-offset']);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('prints human audit lines ordered with the regressed marker', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-human-');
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
    const workspaceDirectory = makeTempDir('cutwright-audit-human-server-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(exitCode).toBe(0);
      expect(captured.stdoutText()).toContain('REGRESSED');
      expect(captured.stdoutText()).toContain('issue-regressed');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses a server audit without a token or a reachable server', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-refuse-');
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(serverError.exitCode).toBe(1);
      const errorEnvelope = parseEnvelopeJson(serverError.captured.stdoutText());
      expect(errorEnvelope.findings[0]?.code).toBe(ISSUE_SERVER_AUDIT_CODE);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('maps server transport, envelope and result failures to CR-E9810', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-failures-');
    try {
      const unreachable = await runWithFetch(
        ['issues', 'audit', '--server', `${SERVER_URL}/`, '--json'],
        workspaceDirectory,
        () => Promise.reject(new Error('network down')),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(unreachable.exitCode).toBe(1);
      expect(parseEnvelopeJson(unreachable.captured.stdoutText()).findings[0]?.code).toBe(
        ISSUE_SERVER_AUDIT_CODE,
      );

      const badEnvelope = await runWithFetch(
        ['issues', 'audit', '--server', SERVER_URL, '--json'],
        workspaceDirectory,
        () => Promise.resolve(jsonResponse({ hello: 'world' })),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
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
              findings: [{ code: 'CR-E9807', message: 'No such issue.', hint: 'Check the id.' }],
            }),
          ),
        { CUTWRIGHT_TOKEN: TEST_TOKEN },
      );
      expect(refused.exitCode).toBe(1);
      const refusedEnvelope = parseEnvelopeJson(refused.captured.stdoutText());
      expect(refusedEnvelope.findings[0]).toMatchObject({
        code: 'CR-E9807',
        message: 'No such issue.',
        hint: 'Check the id.',
      });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('flags local idea groups as needing the owner verdict in json and human audit', async () => {
    const workspaceDirectory = makeTempDir('cutwright-audit-idea-');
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
