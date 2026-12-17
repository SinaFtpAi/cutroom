import { afterEach, describe, expect, it } from 'vitest';

import { createServerApp } from '@cutwright/server';
import type { ServerApp } from '@cutwright/server';

import { runCli } from '../src/index.js';

import { captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/** Password of the seeded project CLI accounts (never a real secret). */
const PASSWORD = 'project-cli-password-for-tests';

/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Starts a test server with one owner account and one viewer account that
 * can be added to a project.
 *
 * @returns The server base URL and both account ids.
 */
async function seededServer(): Promise<{ baseUrl: string; userId: string; memberId: string }> {
  const app = createServerApp();
  apps.push(app);
  const user = await app.serverService.createUser({
    name: 'approver',
    displayName: 'Approver',
    password: PASSWORD,
    // The instance role must pass the members route minimum (owner).
    role: 'owner',
    isAdmin: false,
  });
  const member = await app.serverService.createUser({
    name: 'editor',
    displayName: 'Editor',
    password: PASSWORD,
    role: 'viewer',
    isAdmin: false,
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    baseUrl: address.replace('[::1]', '127.0.0.1'),
    userId: user.id,
    memberId: member.id,
  };
}

/**
 * Builds capture IO whose environment signs the CLI in as the approver
 * against one server.
 *
 * @param baseUrl - The test server base URL.
 * @returns The capture handle.
 */
function cliAgainst(baseUrl: string) {
  return captureCli({
    env: {
      CUTWRIGHT_SERVER_URL: baseUrl,
      CUTWRIGHT_USER_NAME: 'approver',
      CUTWRIGHT_USER_PASSWORD: PASSWORD,
    },
  });
}

describe('cutwright project (P9.11)', () => {
  it('creates a project, lists it, and lists and adds members with the frozen command shapes', async () => {
    const { baseUrl, userId, memberId } = await seededServer();

    const create = cliAgainst(baseUrl);
    const createExit = await runCli(
      ['project', 'new', 'Launch series', '--priority', 'urgent', '--json'],
      create.io,
    );
    expect(createExit, create.stdoutText()).toBe(0);
    const createEnvelope = parseEnvelopeJson(create.stdoutText());
    expect(createEnvelope.command).toBe('project new');
    const created = resultRecord(createEnvelope);
    expect(created.name).toBe('Launch series');
    expect(created.priority).toBe('urgent');
    const projectId = String(created.id);

    const list = cliAgainst(baseUrl);
    expect(await runCli(['project', 'list', '--json'], list.io)).toBe(0);
    const projects = resultRecord(parseEnvelopeJson(list.stdoutText())).projects as {
      id: string;
    }[];
    expect(projects.map((row) => row.id)).toEqual([projectId]);

    const members = cliAgainst(baseUrl);
    expect(await runCli(['project', 'members', projectId, '--json'], members.io)).toBe(0);
    const memberRows = resultRecord(parseEnvelopeJson(members.stdoutText())).members as {
      userId: string;
      role: string;
    }[];
    expect(memberRows).toEqual([{ userId, role: 'owner' }]);

    const add = cliAgainst(baseUrl);
    const addExit = await runCli(
      ['project', 'members', projectId, '--add', memberId, '--role', 'approver', '--json'],
      add.io,
    );
    expect(addExit, add.stdoutText()).toBe(0);
    expect(resultRecord(parseEnvelopeJson(add.stdoutText()))).toEqual({
      userId: memberId,
      role: 'approver',
    });

    const afterAdd = cliAgainst(baseUrl);
    expect(await runCli(['project', 'members', projectId, '--json'], afterAdd.io)).toBe(0);
    const updatedRows = resultRecord(parseEnvelopeJson(afterAdd.stdoutText())).members as {
      userId: string;
      role: string;
    }[];
    expect(updatedRows).toContainEqual({ userId, role: 'owner' });
    expect(updatedRows).toContainEqual({ userId: memberId, role: 'approver' });
  });

  it('rejects the removed project create, member and inbox commands as usage errors', async () => {
    const removed = [
      ['project', 'create', 'Launch series', '--json'],
      ['project', 'member', 'project-1', 'user-1', 'approver', '--json'],
      ['project', 'inbox', '--json'],
    ];
    for (const args of removed) {
      const capture = captureCli({ env: {} });
      const exit = await runCli(args, capture.io);
      expect(exit, `${args.join(' ')}: ${capture.stdoutText()}`).toBe(2);
      const envelope = parseEnvelopeJson(capture.stdoutText());
      expect(envelope.findings[0]?.code).toBe('CR-E8001');
    }
  });

  it('rejects a half-given member addition and unknown roles as usage errors', async () => {
    const invalid = [
      ['project', 'members', 'project-1', '--add', 'user-1', '--json'],
      ['project', 'members', 'project-1', '--role', 'approver', '--json'],
      ['project', 'members', 'project-1', '--add', 'user-1', '--role', 'boss', '--json'],
    ];
    for (const args of invalid) {
      const capture = captureCli({ env: {} });
      const exit = await runCli(args, capture.io);
      expect(exit, `${args.join(' ')}: ${capture.stdoutText()}`).toBe(2);
      const envelope = parseEnvelopeJson(capture.stdoutText());
      expect(envelope.findings[0]?.code).toBe('CR-E8001');
    }
  });

  it('refuses without a server URL, naming the flag and env var', async () => {
    const capture = captureCli({ env: { CUTWRIGHT_USER_NAME: 'approver' } });
    const exit = await runCli(['project', 'list', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--server');
  });

  it('rejects non-positive --daily-limit and renders human output for project new and list', async () => {
    const { baseUrl } = await seededServer();

    const badLimit = cliAgainst(baseUrl);
    expect(
      await runCli(['project', 'new', 'Bad limit', '--daily-limit', '0', '--json'], badLimit.io),
    ).toBe(1);
    expect(parseEnvelopeJson(badLimit.stdoutText()).findings[0]?.code).toBe('CR-E9505');

    const created = cliAgainst(baseUrl);
    expect(
      await runCli(['project', 'new', 'Capped series', '--daily-limit', '3600'], created.io),
    ).toBe(0);
    expect(created.stdoutText()).toContain('Capped series');

    const listed = cliAgainst(baseUrl);
    expect(await runCli(['project', 'list'], listed.io)).toBe(0);
    expect(listed.stdoutText()).toContain('daily limit 3600s');
  });
});
