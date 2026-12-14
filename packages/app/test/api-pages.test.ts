import { describe, expect, it } from 'vitest';

import { ApiError, createApiClient } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';

/**
 * API client for the inbox, project, edit and upload pages (task
 * P10.02): every route is called at its frozen path from
 * `plan/architecture.md` section 12, every reply is parsed at the
 * boundary, and a malformed reply is an {@link ApiError}.
 */

/**
 * Builds one envelope JSON body as the server returns it.
 *
 * @param ok - Whether the envelope is a success.
 * @param result - The result value, or undefined for none.
 * @returns The JSON text of the envelope.
 */
function envelopeJson(ok: boolean, result: unknown): string {
  return JSON.stringify({
    ok,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    ...(result === undefined ? {} : { result }),
    findings: [],
  });
}

/**
 * A fake fetch that records calls (url, method, body) and answers a
 * fixed JSON text.
 *
 * @param body - The JSON text to answer.
 * @returns The fake fetch and the calls it received.
 */
function fakeFetch(body: string): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: string | undefined }[];
} {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      text: () => Promise.resolve(body),
    });
  };
  return { fetchFn, calls };
}

describe('inbox with ordering fields', () => {
  it('parses priority, deadline, waiting time and review estimate', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        items: [
          {
            id: 'st-1',
            title: 'Reel 16',
            editId: 'edit-1',
            projectId: 'p-1',
            projectName: 'Launch series',
            stationId: 'st-1',
            stationName: 'captions',
            priority: 'urgent',
            deadline: '2026-12-20T00:00:00.000Z',
            waitingSince: '2026-12-14T09:00:00.000Z',
            reviewEstimateSeconds: 600,
          },
        ],
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(client.inbox()).resolves.toEqual([
      {
        id: 'st-1',
        title: 'Reel 16',
        editId: 'edit-1',
        projectId: 'p-1',
        projectName: 'Launch series',
        stationId: 'st-1',
        stationName: 'captions',
        priority: 'urgent',
        deadline: '2026-12-20T00:00:00.000Z',
        waitingSince: '2026-12-14T09:00:00.000Z',
        reviewEstimateSeconds: 600,
      },
    ]);
  });

  it('rejects an inbox item whose deadline is not ISO 8601 at the boundary', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        items: [{ id: 'st-1', title: 'Reel 16', deadline: 'not-a-date' }],
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const failure: unknown = await client.inbox().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
  });

  it('rejects an inbox item whose waiting time is not ISO 8601 at the boundary', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        items: [{ id: 'st-1', title: 'Reel 16', waitingSince: 'not-a-date' }],
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const failure: unknown = await client.inbox().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
  });

  it('fills defaults for an old-format item with only id and title', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, { items: [{ id: 'st-1', title: 'Reel 16' }] }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const items = await client.inbox();
    expect(items).toHaveLength(1);
    expect(items[0]?.priority).toBe('normal');
    expect(items[0]?.deadline).toBeNull();
    expect(items[0]?.reviewEstimateSeconds).toBeNull();
    expect(items[0]?.editId).toBe('st-1');
  });
});

describe('projects, formats, edits and stations', () => {
  it('lists projects from GET /api/projects', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        projects: [
          { id: 'p-1', name: 'Launch series', priority: 'high', role: 'owner', memberCount: 4 },
        ],
      }),
    );
    const client = createApiClient({ baseUrl: 'https://factory.example.test', fetchFn });
    await expect(client.projects()).resolves.toEqual([
      { id: 'p-1', name: 'Launch series', priority: 'high', role: 'owner', memberCount: 4 },
    ]);
    expect(calls[0]?.url).toBe('https://factory.example.test/api/projects');
    expect(calls[0]?.method).toBe('GET');
  });

  it('reads one project with members and edits from GET /api/projects/:id', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        project: {
          id: 'p-1',
          name: 'Launch series',
          priority: 'urgent',
          role: 'approver',
          members: [
            { userId: 'u-1', name: 'Sara', role: 'owner' },
            { userId: 'u-2', name: 'Omid', role: 'operator' },
          ],
          edits: [
            {
              id: 'edit-1',
              projectId: 'p-1',
              formatId: 'f-1',
              title: 'Reel 16',
              deadline: '2026-12-20T00:00:00.000Z',
              state: 'in-line',
            },
          ],
        },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const project = await client.project('p-1');
    expect(project.role).toBe('approver');
    expect(project.members).toHaveLength(2);
    expect(project.edits[0]?.title).toBe('Reel 16');
    expect(calls[0]?.url).toBe('/api/projects/p-1');
  });

  it('creates a project with POST /api/projects and sends name and priority', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        project: {
          id: 'p-2',
          name: 'New series',
          priority: 'normal',
          role: 'owner',
          memberCount: 1,
        },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const project = await client.createProject({ name: 'New series', priority: 'normal' });
    expect(project.id).toBe('p-2');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      name: 'New series',
      priority: 'normal',
    });
  });

  it('updates a project with PATCH /api/projects/:id', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        project: { id: 'p-1', name: 'Renamed', priority: 'urgent', role: 'owner', memberCount: 4 },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await client.updateProject('p-1', { name: 'Renamed', priority: 'urgent' });
    expect(calls[0]?.url).toBe('/api/projects/p-1');
    expect(calls[0]?.method).toBe('PATCH');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      name: 'Renamed',
      priority: 'urgent',
    });
  });

  it('returns no role or member count from a PATCH reply that omits them', async () => {
    // Filling the list defaults here (viewer, 0) made the project page
    // overwrite the owner's real role and member count after a save.
    const { fetchFn } = fakeFetch(
      envelopeJson(true, { project: { id: 'p-1', name: 'Renamed', priority: 'urgent' } }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.updateProject('p-1', { name: 'Renamed', priority: 'urgent' }),
    ).resolves.toEqual({ id: 'p-1', name: 'Renamed', priority: 'urgent' });
  });

  it('keeps role and member count from a PATCH reply that names them', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        project: { id: 'p-1', name: 'Renamed', priority: 'urgent', role: 'owner', memberCount: 4 },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.updateProject('p-1', { name: 'Renamed', priority: 'urgent' }),
    ).resolves.toEqual({
      id: 'p-1',
      name: 'Renamed',
      priority: 'urgent',
      role: 'owner',
      memberCount: 4,
    });
  });

  it('adds a member with POST /api/projects/:id/members', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        member: { userId: 'u-3', name: 'Neda', role: 'approver' },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.addProjectMember('p-1', { userId: 'u-3', role: 'approver' }),
    ).resolves.toEqual({ userId: 'u-3', name: 'Neda', role: 'approver' });
    expect(calls[0]?.url).toBe('/api/projects/p-1/members');
    expect(calls[0]?.method).toBe('POST');
  });

  it('lists formats from GET /api/formats', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        formats: [
          { id: 'f-1', kind: 'reel', creatorSlug: 'demo', displayName: 'Demo reel' },
          { id: 'f-2', kind: 'story', creatorSlug: null, displayName: null },
        ],
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const formats = await client.formats();
    expect(formats).toHaveLength(2);
    expect(formats[1]?.displayName).toBeNull();
  });

  it('creates an edit from a format with POST /api/edits', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        edit: {
          id: 'edit-9',
          projectId: 'p-1',
          formatId: 'f-1',
          title: 'Reel 16',
          deadline: null,
          state: 'intake',
        },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const edit = await client.createEdit({
      projectId: 'p-1',
      formatId: 'f-1',
      title: 'Reel 16',
    });
    expect(edit.id).toBe('edit-9');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      projectId: 'p-1',
      formatId: 'f-1',
      title: 'Reel 16',
    });
  });

  it('reads one edit and its stations for the station strip', async () => {
    const editFetch = fakeFetch(
      envelopeJson(true, {
        edit: {
          id: 'edit-1',
          projectId: 'p-1',
          formatId: 'f-1',
          title: 'Reel 16',
          deadline: '2026-12-20T00:00:00.000Z',
          state: 'in-line',
        },
      }),
    );
    const editClient = createApiClient({ baseUrl: '', fetchFn: editFetch.fetchFn });
    await expect(editClient.edit('edit-1')).resolves.toMatchObject({ title: 'Reel 16' });
    expect(editFetch.calls[0]?.url).toBe('/api/edits/edit-1');

    const stationsFetch = fakeFetch(
      envelopeJson(true, {
        stations: [
          {
            id: 'st-1',
            name: 'script',
            ordinal: 0,
            state: 'approved',
            assigneeId: null,
            queuePosition: null,
            etaSeconds: null,
          },
          {
            id: 'st-2',
            name: 'takes',
            ordinal: 1,
            state: 'queued',
            assigneeId: 'u-1',
            queuePosition: 3,
            etaSeconds: 720,
          },
        ],
      }),
    );
    const stationsClient = createApiClient({ baseUrl: '', fetchFn: stationsFetch.fetchFn });
    const stations = await stationsClient.editStations('edit-1');
    expect(stations[1]?.queuePosition).toBe(3);
    expect(stationsFetch.calls[0]?.url).toBe('/api/edits/edit-1/stations');
  });

  it('registers a finished tus upload with POST /api/uploads', async () => {
    const { fetchFn, calls } = fakeFetch(
      envelopeJson(true, {
        upload: { id: 'up-1', state: 'complete', mediaSha256: 'abc123' },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    await expect(
      client.registerUpload({ editId: 'edit-1', tusUrl: '/api/uploads/tus/tus-1' }),
    ).resolves.toEqual({ id: 'up-1', state: 'complete', mediaSha256: 'abc123' });
    expect(calls[0]?.url).toBe('/api/uploads');
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({
      editId: 'edit-1',
      tusUrl: '/api/uploads/tus/tus-1',
    });
  });

  it('rejects an edit whose deadline is not ISO 8601 at the boundary', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, {
        edit: {
          id: 'edit-1',
          projectId: 'p-1',
          formatId: 'f-1',
          title: 'Reel 16',
          deadline: 'not-a-date',
          state: 'in-line',
        },
      }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const failure: unknown = await client.edit('edit-1').then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
  });

  it('rejects a malformed project reply at the boundary', async () => {
    const { fetchFn } = fakeFetch(
      envelopeJson(true, { projects: [{ id: 'p-1', name: 'x', priority: 'soon' }] }),
    );
    const client = createApiClient({ baseUrl: '', fetchFn });
    const failure: unknown = await client.projects().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(ApiError);
  });
});
