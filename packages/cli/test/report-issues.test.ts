import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { IssueStore, makeEnvelopeSchema, makeIssueEvent } from '@cutwright/core';
import type { IssueEvent } from '@cutwright/schema';

import { IssuesListResultSchema, runCli } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Reads the single line of a workspace issues file as a parsed event.
 *
 * @param workspaceDirectory - Workspace holding `.cutwright/issues.jsonl`.
 * @returns The parsed event record.
 */
async function readSingleIssueLine(workspaceDirectory: string): Promise<IssueEvent> {
  const store = new IssueStore(workspaceDirectory);
  const events = await store.readAll();
  expect(events).toHaveLength(1);
  const [onlyEvent] = events;
  if (onlyEvent === undefined) {
    throw new Error('expected exactly one issue event');
  }
  return onlyEvent;
}

/**
 * Seeds a workspace issues file with three events in two fingerprint
 * groups (two events share one fingerprint, one is unrelated).
 *
 * @param workspaceDirectory - Workspace to seed.
 * @returns The fingerprints of the shared group and the unrelated event.
 */
async function seedIssuesFile(workspaceDirectory: string): Promise<{
  sharedFingerprint: string;
  otherFingerprint: string;
}> {
  const store = new IssueStore(workspaceDirectory);
  const sharedInput = {
    source: 'run',
    kind: 'crash',
    code: 'CR-E4304',
    nodeKind: 'encode-final',
    nodeVersion: '1',
    presetFamily: 'demo/reel',
    text: 'Node "encode" failed.',
    data: { node: 'encode' },
  } as const;
  const firstShared = makeIssueEvent(
    { ...sharedInput, edit: join(workspaceDirectory, 'edits', 'one') },
    { id: 'seed-1', at: '2026-01-01T00:00:00.000Z' },
  );
  const secondShared = makeIssueEvent(
    { ...sharedInput, edit: join(workspaceDirectory, 'edits', 'two') },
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
  await store.appendAll([firstShared, secondShared, other]);
  return {
    sharedFingerprint: firstShared.fingerprint,
    otherFingerprint: other.fingerprint,
  };
}

describe('cutwright report (P7.09)', () => {
  it('appends one schema-valid event line to the workspace issues file', async () => {
    const workspaceDirectory = makeTempDir('cutwright-report-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['report', 'slowed', 'The render took ten minutes.', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.ok).toBe(true);
      const result = resultRecord(capturedEnvelope);
      expect(result.kind).toBe('slowed');

      const event = await readSingleIssueLine(workspaceDirectory);
      expect(event.source).toBe('agent');
      expect(event.kind).toBe('slowed');
      expect(event.text).toBe('The render took ten minutes.');
      expect(event.id).toBe(result.id);
      expect(event.fingerprint).toBe(result.fingerprint);
      const fileText = readTextFile(join(workspaceDirectory, '.cutwright', 'issues.jsonl'));
      expect(fileText.trim().split('\n')).toHaveLength(1);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('records --edit and an integer --at as the event frame', async () => {
    const workspaceDirectory = makeTempDir('cutwright-report-at-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['report', 'wrong', 'Caption clipped.', '--edit', 'edits/one', '--at', '90', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const event = await readSingleIssueLine(workspaceDirectory);
      expect(event.frame).toBe(90);
      expect(event.edit).toBe(join(workspaceDirectory, 'edits', 'one'));
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('records a fractional --at in seconds under data', async () => {
    const workspaceDirectory = makeTempDir('cutwright-report-sec-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['report', 'wrong', 'Caption clipped.', '--at', '3.5', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const event = await readSingleIssueLine(workspaceDirectory);
      expect(event.frame).toBeUndefined();
      expect(event.data.atSeconds).toBe(3.5);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses an unknown kind with CR-E8001 and writes nothing', async () => {
    const workspaceDirectory = makeTempDir('cutwright-report-kind-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['report', 'oops', 'Something.', '--json'], captured.io);
      // CR-E8001 is the usage-error code, which exits 2 (section 7).
      expect(exitCode).toBe(2);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
      expect(capturedEnvelope.findings[0]?.message).toContain('oops');
      expect(pathExists(join(workspaceDirectory, '.cutwright', 'issues.jsonl'))).toBe(false);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses report text that is only whitespace', async () => {
    const workspaceDirectory = makeTempDir('cutwright-report-empty-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['report', 'idea', '   ', '--json'], captured.io);
      expect(exitCode).toBe(2);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('fails with CR-E8002 when no workspace is found', async () => {
    const emptyDirectory = makeTempDir('cutwright-report-nowhere-test-');
    try {
      const captured = captureCli({ cwd: emptyDirectory });
      const exitCode = await runCli(['report', 'crash', 'It broke.', '--json'], captured.io);
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8002');
    } finally {
      removeTempDir(emptyDirectory);
    }
  });
});

describe('cutwright issues list and show (P7.09)', () => {
  it('lists groups by fingerprint with counts, and validates against its schema', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-list-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'list', '--json'], captured.io);
      expect(exitCode).toBe(0);

      const parsedStdout: unknown = JSON.parse(captured.stdoutText());
      const validated = makeEnvelopeSchema(IssuesListResultSchema).safeParse(parsedStdout);
      expect(validated.success).toBe(true);
      if (!validated.success) {
        throw new Error(validated.error.message);
      }
      expect(validated.data.command).toBe('issues list');
      const issues = validated.data.result?.issues ?? [];
      const shared = issues.find((issue) => issue.fingerprint === seeded.sharedFingerprint);
      expect(shared?.count).toBe(2);
      expect(shared?.firstSeen).toBe('2026-01-01T00:00:00.000Z');
      expect(shared?.lastSeen).toBe('2026-03-01T00:00:00.000Z');
      expect(shared?.edits).toHaveLength(2);
      expect(issues).toHaveLength(2);
      // The unrelated title differs from the shared one by one character,
      // so the two groups are near-duplicates of each other. The other
      // event has no code, so each group flags the other.
      const other = issues.find((issue) => issue.fingerprint === seeded.otherFingerprint);
      expect(shared?.nearDuplicates.map((pair) => pair.fingerprint)).toEqual([
        seeded.otherFingerprint,
      ]);
      expect(other?.nearDuplicates.map((pair) => pair.fingerprint)).toEqual([
        seeded.sharedFingerprint,
      ]);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('prints near-duplicates under each group in human mode', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-human-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'list'], captured.io);
      expect(exitCode).toBe(0);
      expect(captured.stdoutText()).toContain('near-duplicate of');
      expect(captured.stdoutText()).toContain('x2');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('shows the events of one fingerprint group', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-show-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['issues', 'show', seeded.sharedFingerprint, '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      const result = resultRecord(capturedEnvelope);
      const events = result.events as IssueEvent[];
      expect(events.map((event) => event.id)).toEqual(['seed-1', 'seed-2']);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('shows a single event by its event id', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-show-id-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'show', 'seed-3', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      const result = resultRecord(capturedEnvelope);
      const events = result.events as IssueEvent[];
      expect(events.map((event) => event.id)).toEqual(['seed-3']);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('fails with CR-E4703 for an unknown issue id', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-missing-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'show', 'no-such-issue', '--json'], captured.io);
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings[0]?.code).toBe('CR-E4703');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('shows a group by the 12-character prefix issues list prints', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-prefix-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['issues', 'show', seeded.sharedFingerprint.slice(0, 12), '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const result = resultRecord(parseEnvelopeJson(captured.stdoutText()));
      const events = result.events as IssueEvent[];
      expect(events.map((event) => event.id)).toEqual(['seed-1', 'seed-2']);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses a prefix shorter than 8 characters', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-short-prefix-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const seeded = await seedIssuesFile(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(
        ['issues', 'show', seeded.sharedFingerprint.slice(0, 7), '--json'],
        captured.io,
      );
      expect(exitCode).toBe(1);
      expect(parseEnvelopeJson(captured.stdoutText()).findings[0]?.code).toBe('CR-E4703');
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('refuses an ambiguous prefix and lists the matching fingerprints', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-ambiguous-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const store = new IssueStore(workspaceDirectory);
      // Real fingerprints never share 12 characters in a test, so two
      // events get hand-made fingerprints with one common prefix.
      const firstFingerprint = `abcdef012345${'1'.repeat(52)}`;
      const secondFingerprint = `abcdef012345${'2'.repeat(52)}`;
      const base = { source: 'agent', kind: 'wrong', data: {} } as const;
      await store.appendAll([
        {
          ...makeIssueEvent(
            { ...base, text: 'first' },
            { id: 'amb-1', at: '2026-01-01T00:00:00.000Z' },
          ),
          fingerprint: firstFingerprint,
        },
        {
          ...makeIssueEvent(
            { ...base, text: 'second' },
            { id: 'amb-2', at: '2026-01-02T00:00:00.000Z' },
          ),
          fingerprint: secondFingerprint,
        },
      ]);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'show', 'abcdef012345', '--json'], captured.io);
      expect(exitCode).toBe(1);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      const [refusal] = envelope.findings;
      expect(refusal?.code).toBe('CR-E4703');
      expect(refusal?.message).toContain('matches 2 issue groups');
      expect(refusal?.data).toEqual({
        id: 'abcdef012345',
        candidates: [firstFingerprint, secondFingerprint],
      });
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });

  it('lists an empty result for a workspace with no events yet', async () => {
    const workspaceDirectory = makeTempDir('cutwright-issues-empty-test-');
    try {
      writeWorkspaceFixture(workspaceDirectory);
      const captured = captureCli({ cwd: workspaceDirectory });
      const exitCode = await runCli(['issues', 'list', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(resultRecord(capturedEnvelope).issues).toEqual([]);
    } finally {
      removeTempDir(workspaceDirectory);
    }
  });
});
