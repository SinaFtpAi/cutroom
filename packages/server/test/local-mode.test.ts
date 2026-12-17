import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LOCAL_OWNER_ID, createLocalServerApp, createServerApp } from '../src/index.js';

/** Temporary workspace folders created by these tests. */
const tempDirs: string[] = [];

/**
 * Creates one temp workspace folder and tracks it for cleanup.
 *
 * @returns The absolute folder path.
 */
function tempWorkspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cutwright-local-mode-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** One parsed JSON envelope body. */
interface EnvelopeBody {
  ok: boolean;
  result: Record<string, unknown>;
  findings: { code: string; message: string }[];
}

/**
 * Parses one response body as an envelope.
 *
 * @param body - Raw response text.
 * @returns The parsed envelope.
 */
function parseBody(body: string): EnvelopeBody {
  return JSON.parse(body) as EnvelopeBody;
}

describe('local mode (P15.06 / D-53)', () => {
  it('serves projects, edits and stations without login and persists them under .cutwright/local across a restart', async () => {
    const workspaceDir = tempWorkspace();
    const stateDir = join(workspaceDir, '.cutwright', 'local');
    const first = createLocalServerApp({ workspaceDir });
    let projectId = '';
    let editId = '';
    let stationId = '';
    try {
      const emptyList = await first.inject({ method: 'GET', url: '/api/projects' });
      expect(emptyList.statusCode, emptyList.body).toBe(200);
      expect(parseBody(emptyList.body).result).toEqual({ projects: [] });

      const projectResponse = await first.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Local series', priority: 'high' },
      });
      expect(projectResponse.statusCode, projectResponse.body).toBe(200);
      projectId = String(parseBody(projectResponse.body).result.id);
      expect(projectId).not.toBe('');

      const editResponse = await first.inject({
        method: 'POST',
        url: '/api/edits',
        payload: { projectId, title: 'Local reel 1' },
      });
      expect(editResponse.statusCode, editResponse.body).toBe(200);
      editId = String(parseBody(editResponse.body).result.id);
      expect(parseBody(editResponse.body).result).toMatchObject({
        projectId,
        title: 'Local reel 1',
      });

      const stations = await first.stationService.createEditStations({
        editId,
        projectId,
        title: 'Local reel 1',
        kind: 'story',
        spec: {
          version: 1,
          kind: 'story',
          title: 'Local reel 1',
          segments: [],
        },
        authorId: LOCAL_OWNER_ID,
      });
      const script = stations.find((station) => station.name === 'script');
      if (script === undefined) {
        throw new Error('seeded local edit has no script station');
      }
      stationId = script.id;
      await first.stationService.runManualDraft(stationId);

      const listStations = await first.inject({
        method: 'GET',
        url: `/api/edits/${editId}/stations`,
      });
      expect(listStations.statusCode, listStations.body).toBe(200);
      const listed = parseBody(listStations.body).result.stations as { id: string }[];
      expect(listed.map((station) => station.id)).toContain(stationId);

      const note = await first.inject({
        method: 'POST',
        url: `/api/stations/${stationId}/notes`,
        payload: { scope: 'station', topic: 'cut', text: 'tighten the opening' },
      });
      expect(note.statusCode, note.body).toBe(200);
      expect(parseBody(note.body).result).toMatchObject({ text: 'tighten the opening' });

      const approve = await first.inject({
        method: 'POST',
        url: `/api/stations/${stationId}/approve`,
        payload: { reason: 'good' },
      });
      expect(approve.statusCode, approve.body).toBe(200);
      expect(parseBody(approve.body).result).toMatchObject({ id: stationId, state: 'approved' });

      expect(existsSync(join(stateDir, 'projects.json'))).toBe(true);
      expect(existsSync(join(stateDir, 'stations.json'))).toBe(true);
    } finally {
      await first.close();
    }

    const restarted = createLocalServerApp({ workspaceDir });
    try {
      const projectsResponse = await restarted.inject({ method: 'GET', url: '/api/projects' });
      expect(projectsResponse.statusCode, projectsResponse.body).toBe(200);
      const projects = parseBody(projectsResponse.body).result.projects as {
        id: string;
        name: string;
      }[];
      expect(projects).toContainEqual(
        expect.objectContaining({ id: projectId, name: 'Local series' }),
      );

      const editsResponse = await restarted.inject({ method: 'GET', url: '/api/edits' });
      expect(editsResponse.statusCode, editsResponse.body).toBe(200);
      const edits = parseBody(editsResponse.body).result.edits as { id: string; title: string }[];
      expect(edits).toContainEqual(expect.objectContaining({ id: editId, title: 'Local reel 1' }));

      const stationsResponse = await restarted.inject({
        method: 'GET',
        url: `/api/edits/${editId}/stations`,
      });
      expect(stationsResponse.statusCode, stationsResponse.body).toBe(200);
      const stations = parseBody(stationsResponse.body).result.stations as {
        id: string;
        state: string;
      }[];
      expect(stations).toContainEqual(
        expect.objectContaining({ id: stationId, state: 'approved' }),
      );

      const versionsResponse = await restarted.inject({
        method: 'GET',
        url: `/api/edits/${editId}/versions`,
      });
      expect(versionsResponse.statusCode, versionsResponse.body).toBe(200);
      const versions = parseBody(versionsResponse.body).result.versions as unknown[];
      expect(versions.length).toBeGreaterThan(0);

      const notesResponse = await restarted.inject({
        method: 'GET',
        url: `/api/stations/${stationId}/notes`,
      });
      expect(notesResponse.statusCode, notesResponse.body).toBe(200);
      const notes = parseBody(notesResponse.body).result.notes as { text: string }[];
      expect(notes).toContainEqual(expect.objectContaining({ text: 'tighten the opening' }));
    } finally {
      await restarted.close();
    }
  }, 30_000);

  it('still rejects unauthenticated requests in server mode', async () => {
    const app = createServerApp();
    try {
      const list = await app.inject({ method: 'GET', url: '/api/projects' });
      expect(list.statusCode).toBe(401);
      expect(parseBody(list.body).findings[0]?.code).toBe('CR-E9501');
      const create = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'No session' },
      });
      expect(create.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
