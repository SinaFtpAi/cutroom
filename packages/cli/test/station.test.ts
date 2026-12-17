import { afterEach, describe, expect, it } from 'vitest';

import { createServerApp } from '@cutwright/server';
import type { ServerApp } from '@cutwright/server';

import { runCli } from '../src/index.js';

import { captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/** Password of the seeded approver account (never a real secret). */
const PASSWORD = 'station-cli-password-for-tests';
/** Fixed edit id the seeded story-min edit uses. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed project id the seeded story-min edit belongs to. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Starts a test server seeded with one approver and the story-min edit
 * whose script station is drafted and awaiting approval.
 *
 * @returns The server base URL and its listen address.
 */
async function seededServer(): Promise<{ baseUrl: string }> {
  const app = createServerApp();
  apps.push(app);
  await app.serverService.createUser({
    name: 'approver',
    displayName: 'Approver',
    password: PASSWORD,
    role: 'approver',
    isAdmin: false,
  });
  const stations = await app.stationService.createEditStations({
    editId: EDIT_ID,
    projectId: PROJECT_ID,
    title: 'Minimal story example',
    kind: 'story',
    spec: {
      version: 1,
      kind: 'story',
      preset: 'demo2/story',
      title: 'Minimal story example',
      sources: [{ id: 'A', path: 'footage/story-min.mov' }],
      script: 'script.yaml',
      segments: [
        { id: 'L01', source: 'A', in: 0, out: 3.6 },
        { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
      ],
      cues: [{ block: 'card-intro', at: { seconds: 0 }, layer: 'front' }],
    },
    authorId: 'creator-1',
  });
  const script = stations.find((station) => station.name === 'script');
  if (script === undefined) {
    throw new Error('seeded edit has no script station');
  }
  await app.stationService.runManualDraft(script.id);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return { baseUrl: address.replace('[::1]', '127.0.0.1') };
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

describe('cutwright station (P9.09)', () => {
  it('takes the story fixture through every station with CLI approvals', async () => {
    const { baseUrl } = await seededServer();

    const statusCapture = cliAgainst(baseUrl);
    const statusExit = await runCli(['station', 'status', EDIT_ID, '--json'], statusCapture.io);
    expect(statusExit).toBe(0);
    const statusEnvelope = parseEnvelopeJson(statusCapture.stdoutText());
    const stations = resultRecord(statusEnvelope).stations as { name: string; state: string }[];
    expect(stations.map((station) => station.name)).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
    expect(stations[0]?.state).toBe('awaiting-approval');

    // Approve script and rough-cut, note on captions, then approve the rest.
    for (const name of ['script', 'rough-cut'] as const) {
      const capture = cliAgainst(baseUrl);
      const exit = await runCli(['station', 'approve', EDIT_ID, name, '--json'], capture.io);
      expect(exit, name).toBe(0);
    }

    const noteCapture = cliAgainst(baseUrl);
    const noteExit = await runCli(
      ['station', 'note', EDIT_ID, 'captions', '--range', '120-240', 'tighten this', '--json'],
      noteCapture.io,
    );
    expect(noteExit).toBe(0);

    for (const name of ['captions', 'graphics-sound', 'final'] as const) {
      const capture = cliAgainst(baseUrl);
      const exit = await runCli(['station', 'approve', EDIT_ID, name, '--json'], capture.io);
      expect(exit, name).toBe(0);
      const envelope = parseEnvelopeJson(capture.stdoutText());
      expect(resultRecord(envelope).state).toBe('approved');
    }

    const finalCapture = cliAgainst(baseUrl);
    const finalExit = await runCli(['station', 'status', EDIT_ID, '--json'], finalCapture.io);
    expect(finalExit).toBe(0);
    const finalStations = resultRecord(parseEnvelopeJson(finalCapture.stdoutText())).stations as {
      state: string;
    }[];
    expect(finalStations.every((station) => station.state === 'approved')).toBe(true);
  }, 60_000);

  it('refuses without a server URL, naming the flag and env var', async () => {
    const capture = captureCli({ env: { CUTWRIGHT_USER_NAME: 'approver' } });
    const exit = await runCli(['station', 'status', EDIT_ID, '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--server');
  });

  it('reports an unknown station name as a finding', async () => {
    const { baseUrl } = await seededServer();
    const capture = cliAgainst(baseUrl);
    const exit = await runCli(['station', 'approve', EDIT_ID, 'colour', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.message).toContain('colour');
  });

  it('supports frame and whole-station notes and rejects malformed range or frame flags', async () => {
    const { baseUrl } = await seededServer();

    const frameCapture = cliAgainst(baseUrl);
    expect(
      await runCli(
        ['station', 'note', EDIT_ID, 'script', '--frame', '42', 'fix pacing', '--json'],
        frameCapture.io,
      ),
    ).toBe(0);

    const wholeCapture = cliAgainst(baseUrl);
    expect(
      await runCli(['station', 'note', EDIT_ID, 'script', 'trim intro', '--json'], wholeCapture.io),
    ).toBe(0);

    const badRange = cliAgainst(baseUrl);
    expect(
      await runCli(
        ['station', 'note', EDIT_ID, 'script', '--range', '200-100', 'bad', '--json'],
        badRange.io,
      ),
    ).toBe(1);
    expect(parseEnvelopeJson(badRange.stdoutText()).findings[0]?.code).toBe('CR-E9505');

    const badFrame = cliAgainst(baseUrl);
    expect(
      await runCli(
        ['station', 'note', EDIT_ID, 'script', '--frame', '-1', 'bad', '--json'],
        badFrame.io,
      ),
    ).toBe(1);
    expect(parseEnvelopeJson(badFrame.stdoutText()).findings[0]?.code).toBe('CR-E9505');

    const unknownStation = cliAgainst(baseUrl);
    expect(
      await runCli(['station', 'note', EDIT_ID, 'colour', 'bad', '--json'], unknownStation.io),
    ).toBe(1);
    expect(parseEnvelopeJson(unknownStation.stdoutText()).findings[0]?.code).toBe('CR-E9505');
  });
});
