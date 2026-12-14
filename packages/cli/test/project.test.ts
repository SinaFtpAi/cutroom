import { afterEach, describe, expect, it } from 'vitest';

import { createServerApp } from '@cutroom/server';
import type { ServerApp } from '@cutroom/server';

import { runCli } from '../src/index.js';

import { captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/** Password of the seeded project CLI accounts (never a real secret). */
const PASSWORD = 'project-cli-password-for-tests';
/** Fixed project id seeded for the inbox CLI case. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';
/** Fixed edit id seeded for the inbox CLI case. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';

/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Starts a test server with one owner account (also a project approver)
 * and, when asked, one drafted edit waiting in that approver's inbox.
 *
 * @param withInbox - Whether to seed the waiting station.
 * @returns The server base URL and the approver account id.
 */
async function seededServer(
  withInbox: boolean,
): Promise<{ baseUrl: string; userId: string }> {
  const app = createServerApp();
  apps.push(app);
  const user = await app.serverService.createUser({
    name: 'approver',
    displayName: 'Approver',
    password: PASSWORD,
    // The instance role must pass the members route minimum (owner);
    // inbox approval rights come from the project membership itself.
    role: 'owner',
    isAdmin: false,
  });
  if (withInbox) {
    await app.projectService.createProject({
      id: PROJECT_ID,
      name: 'Series',
      priority: 'high',
      createdBy: user.id,
    });
    await app.projectService.createEdit({
      id: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Reel 16',
      createdBy: user.id,
    });
    const stations = await app.stationService.createEditStations({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Reel 16',
      kind: 'story',
      spec: { version: 1, kind: 'story', title: 'Reel 16', segments: [] },
      authorId: user.id,
    });
    const first = stations[0];
    if (first === undefined) {
      throw new Error('seeded edit has no first station');
    }
    await app.stationService.runManualDraft(first.id);
  }
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return { baseUrl: address.replace('[::1]', '127.0.0.1'), userId: user.id };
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
      CUTROOM_SERVER_URL: baseUrl,
      CUTROOM_USER_NAME: 'approver',
      CUTROOM_USER_PASSWORD: PASSWORD,
    },
  });
}

describe('cutroom project (P9.11)', () => {
  it('creates a project, lists it with the caller members and shows the inbox', async () => {
    const { baseUrl, userId } = await seededServer(false);

    const create = cliAgainst(baseUrl);
    const createExit = await runCli(
      ['project', 'create', 'Launch series', '--priority', 'urgent', '--json'],
      create.io,
    );
    expect(createExit, create.stdoutText()).toBe(0);
    const created = resultRecord(parseEnvelopeJson(create.stdoutText()));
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
    expect(memberRows).toContainEqual({ userId, role: 'owner' });

    const add = cliAgainst(baseUrl);
    const addExit = await runCli(
      ['project', 'member', projectId, userId, 'approver', '--json'],
      add.io,
    );
    expect(addExit, add.stdoutText()).toBe(0);
  });

  it('shows the awaiting station in the inbox command', async () => {
    const { baseUrl } = await seededServer(true);
    const capture = cliAgainst(baseUrl);
    const exit = await runCli(['project', 'inbox', '--json'], capture.io);
    expect(exit, capture.stdoutText()).toBe(0);
    const items = resultRecord(parseEnvelopeJson(capture.stdoutText())).stations as {
      name: string;
      priority: string;
    }[];
    expect(items).toHaveLength(1);
    expect(items[0]?.priority).toBe('high');
  });

  it('refuses without a server URL, naming the flag and env var', async () => {
    const capture = captureCli({ env: { CUTROOM_USER_NAME: 'approver' } });
    const exit = await runCli(['project', 'list', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--server');
  });
});
