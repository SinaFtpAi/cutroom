import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CutwrightError, canonicalJson } from '@cutwright/core';
import type { Actor } from '@cutwright/schema';

import {
  EDIT_NOT_FOUND_CODE,
  EXPORT_IO_CODE,
  FileVersionStore,
  FORMAT_NOT_FOUND_CODE,
  InMemoryStationStore,
  InMemoryVersionStore,
  STALE_VERSION_CODE,
  STATION_NAMES,
  StationService,
  VERSION_INVALID_CODE,
  VERSION_NOT_FOUND_CODE,
  VersionService,
  diffSpecs,
} from '../src/index.js';

/** Fixed edit used by every version-chain test. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed project of the test edit. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/**
 * Builds one minimal story spec that passes the edit schema boundary.
 *
 * @param title - Title written into the spec.
 * @returns A fresh spec object.
 */
function storySpec(title = 'Minimal story example'): Record<string, unknown> {
  return {
    version: 1,
    kind: 'story',
    preset: 'demo2/story',
    title,
    sources: [{ id: 'A', path: 'footage/story-min.mov' }],
    segments: [
      { id: 'L01', source: 'A', in: 0, out: 3.6 },
      { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
    ],
  };
}

/**
 * Extracts the finding code from a promise expected to reject.
 *
 * @param promise - The promise under test.
 * @param expectedCode - Finding code the rejection must carry.
 * @returns The thrown CutwrightError.
 */
async function expectFinding(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<CutwrightError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CutwrightError);
    const cutwrightError = error as CutwrightError;
    expect(cutwrightError.finding.code).toBe(expectedCode);
    return cutwrightError;
  }
  throw new Error(`expected finding ${expectedCode}`);
}

/**
 * Builds a VersionService with a controllable advancing clock.
 *
 * @param store - Optional shared store.
 * @returns The service and its clock.
 */
function makeVersions(store?: InMemoryVersionStore): {
  service: VersionService;
  now: () => Date;
} {
  let current = Date.parse('2026-12-14T10:00:00.000Z');
  const now = (): Date => {
    current += 1000;
    return new Date(current);
  };
  return {
    service: new VersionService({ ...(store === undefined ? {} : { store }), now }),
    now,
  };
}

describe('format versions (P9.13)', () => {
  it('stores every format write as a new version with parent, author and reason', async () => {
    const { service } = makeVersions();
    const format = await service.createFormat({
      workspaceId: 'ws-1',
      creatorId: 'creator-1',
      kind: 'reel',
      creatorSlug: 'demo',
      workspaceName: 'studio',
    });
    expect(format.currentVersionId).toBeNull();

    const first = await service.publishFormatVersion(format.id, {
      preset: { version: 1 },
      reason: 'Initial preset.',
      actor: 'user:alice',
    });
    expect(first.parentId).toBeNull();
    expect(first.author).toBe('user:alice');
    expect(first.reason).toBe('Initial preset.');
    expect(first.stations).toEqual([...STATION_NAMES]);
    expect((await service.getFormat(format.id)).currentVersionId).toBe(first.id);

    const second = await service.publishFormatVersion(format.id, {
      preset: { version: 1, format: { fps: 30 } },
      playbook: 'Speak plainly.',
      reason: 'Persian digits.',
      actor: 'agent:run-1',
    });
    expect(second.parentId).toBe(first.id);
    expect(second.author).toBe('agent:run-1');
    expect(second.playbook).toBe('Speak plainly.');
    expect((await service.getFormat(format.id)).currentVersionId).toBe(second.id);
    expect(await service.listFormatVersions(format.id)).toEqual([first, second]);
    expect((await service.listFormats()).map((item) => item.id)).toEqual([format.id]);
  });

  it('refuses invalid format requests with typed findings', async () => {
    const { service } = makeVersions();
    await expectFinding(service.getFormat('missing-format'), FORMAT_NOT_FOUND_CODE);
    await expectFinding(
      service.publishFormatVersion('missing-format', {
        preset: { version: 1 },
        reason: 'Update.',
        actor: 'user:alice',
      }),
      FORMAT_NOT_FOUND_CODE,
    );
    await expectFinding(service.listFormatVersions('missing-format'), FORMAT_NOT_FOUND_CODE);
    const format = await service.createFormat({
      workspaceId: 'ws-1',
      creatorId: 'creator-1',
      kind: 'story',
      creatorSlug: 'demo2',
    });
    await expectFinding(
      service.publishFormatVersion(format.id, {
        preset: { version: 1 },
        reason: '   ',
        actor: 'user:alice',
      }),
      VERSION_INVALID_CODE,
    );
    await expectFinding(
      service.publishFormatVersion(format.id, {
        preset: { version: 1 },
        reason: 'Bad author.',
        actor: 'not-an-actor' as Actor,
      }),
      VERSION_INVALID_CODE,
    );
    const version = await service.publishFormatVersion(format.id, {
      preset: { version: 1 },
      reason: 'Story default stations.',
      actor: 'user:alice',
    });
    expect(version.stations).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
  });

  it('undo on a format version appends the parent without deleting history', async () => {
    const { service } = makeVersions();
    const format = await service.createFormat({
      workspaceId: 'ws-1',
      creatorId: 'creator-1',
      kind: 'reel',
      creatorSlug: 'demo',
    });
    const first = await service.publishFormatVersion(format.id, {
      preset: { version: 1 },
      reason: 'First.',
      actor: 'user:alice',
    });
    const second = await service.publishFormatVersion(format.id, {
      preset: { version: 1, format: { fps: 24 } },
      reason: 'Second.',
      actor: 'user:alice',
    });
    await expectFinding(service.undoFormatVersion(first.id, 'user:bob'), VERSION_INVALID_CODE);
    const undone = await service.undoFormatVersion(second.id, 'user:bob');
    expect(undone.parentId).toBe(second.id);
    expect(undone.preset).toEqual(first.preset);
    expect(undone.author).toBe('user:bob');
    expect(undone.reason).toContain(first.id);
    expect((await service.getFormat(format.id)).currentVersionId).toBe(undone.id);
    expect((await service.listFormatVersions(format.id)).map((item) => item.id)).toEqual([
      first.id,
      second.id,
      undone.id,
    ]);
    const redone = await service.undoFormatVersion(undone.id, 'user:bob');
    expect(redone.preset).toEqual(second.preset);
    expect(redone.parentId).toBe(undone.id);
    await expectFinding(
      service.undoFormatVersion('missing-version', 'user:bob'),
      VERSION_NOT_FOUND_CODE,
    );
  });
});

describe('edit versions, diff and undo (P9.13)', () => {
  it('shares the station store chain so every edit write is one versioned line', async () => {
    const stationStore = new InMemoryStationStore();
    const now = (): Date => new Date('2026-12-14T10:00:00.000Z');
    const stations = new StationService({ store: stationStore, now });
    const versions = new VersionService({ editStore: stationStore, now });
    const created = await stations.createEditStations({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Minimal story example',
      kind: 'story',
      spec: storySpec(),
      authorId: 'creator-1',
      reason: 'Entered the line.',
    });
    const initial = await versions.listEditVersions(EDIT_ID);
    expect(initial).toHaveLength(1);
    expect(initial[0]?.parentId).toBeNull();
    expect(initial[0]?.author).toBe('user:creator-1');
    expect(initial[0]?.reason).toBe('Entered the line.');
    expect(initial[0]?.spec).toEqual(storySpec());

    const script = created.find((station) => station.name === 'script');
    if (script === undefined) {
      throw new Error('seeded edit has no script station');
    }
    await stations.runManualDraft(script.id);
    const changed = await stations.applyDirectChange(script.id, 'editor-1', {
      kind: 'caption-text',
      caption: 'L01',
      text: 'Fixed caption.',
    });
    const after = await versions.listEditVersions(EDIT_ID);
    expect(after).toHaveLength(2);
    expect(after[1]?.id).toBe(changed.versionId);
    expect(after[1]?.parentId).toBe(initial[0]?.id);
    expect(after[1]?.author).toBe('user:editor-1');
    expect(after[1]?.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(after[1]?.specSha256).not.toBe(initial[0]?.specSha256);
    expect(after[1]?.spec).not.toEqual(initial[0]?.spec);
  });

  it('appends with parent and author, refuses stale base and invalid input', async () => {
    const { service } = makeVersions();
    const edit = await service.createEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Minimal story example',
      kind: 'story',
      spec: storySpec(),
      author: 'user:creator-1',
      reason: 'First version.',
      creatorSlug: 'demo2',
      slug: 'story-min',
      number: 1,
    });
    expect(edit.latestVersionId).not.toBeNull();
    const first = await service.latestVersion(EDIT_ID);
    expect(first.parentId).toBeNull();
    expect(first.author).toBe('user:creator-1');

    const second = await service.appendEditVersion({
      editId: EDIT_ID,
      spec: storySpec('Second title'),
      author: 'user:editor-1',
      reason: 'Retitle.',
      baseVersionId: first.id,
    });
    expect(second.parentId).toBe(first.id);
    expect(second.reason).toBe('Retitle.');
    expect((await service.latestVersion(EDIT_ID)).id).toBe(second.id);

    const stale = await expectFinding(
      service.appendEditVersion({
        editId: EDIT_ID,
        spec: storySpec('Stale title'),
        author: 'user:editor-1',
        reason: 'Stale push.',
        baseVersionId: first.id,
      }),
      STALE_VERSION_CODE,
    );
    expect(stale.finding.data).toMatchObject({
      editId: EDIT_ID,
      baseVersionId: first.id,
      latestVersionId: second.id,
    });
    expect((await service.latestVersion(EDIT_ID)).id).toBe(second.id);

    await expectFinding(
      service.appendEditVersion({
        editId: EDIT_ID,
        spec: storySpec(),
        author: 'user:editor-1',
        reason: '  ',
        baseVersionId: second.id,
      }),
      VERSION_INVALID_CODE,
    );
    await expectFinding(
      service.appendEditVersion({
        editId: EDIT_ID,
        spec: storySpec(),
        author: 'bad' as Actor,
        reason: 'Bad author.',
      }),
      VERSION_INVALID_CODE,
    );
    await expectFinding(service.latestVersion('missing-edit'), EDIT_NOT_FOUND_CODE);
    await expectFinding(service.listEditVersions('missing-edit'), EDIT_NOT_FOUND_CODE);
    await expectFinding(service.getEditVersion('missing-version'), VERSION_NOT_FOUND_CODE);
    await expectFinding(
      service.createEdit({
        editId: EDIT_ID,
        projectId: PROJECT_ID,
        title: 'Duplicate',
        kind: 'story',
        spec: storySpec(),
        author: 'user:creator-1',
        reason: 'Duplicate.',
      }),
      VERSION_INVALID_CODE,
    );
  });

  it('undo restores the parent exactly and never deletes any version', async () => {
    const { service } = makeVersions();
    await service.createEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Minimal story example',
      kind: 'story',
      spec: storySpec('Title one'),
      author: 'user:creator-1',
      reason: 'First version.',
      creatorSlug: 'demo2',
      slug: 'story-min',
    });
    const first = await service.latestVersion(EDIT_ID);
    const second = await service.appendEditVersion({
      editId: EDIT_ID,
      spec: storySpec('Title two'),
      author: 'user:editor-1',
      reason: 'Second version.',
      baseVersionId: first.id,
    });
    const undone = await service.undoEditVersion(second.id, 'user:reviewer');
    expect(undone.parentId).toBe(second.id);
    expect(undone.spec).toEqual(first.spec);
    expect(undone.specSha256).toBe(first.specSha256);
    expect(undone.author).toBe('user:reviewer');
    expect(undone.reason).toContain(first.id);
    expect((await service.latestVersion(EDIT_ID)).id).toBe(undone.id);
    const versions = await service.listEditVersions(EDIT_ID);
    expect(versions.map((item) => item.id)).toEqual([first.id, second.id, undone.id]);
    expect(versions.some((item) => item.id === second.id)).toBe(true);

    const redone = await service.undoEditVersion(undone.id, 'user:reviewer', 'Restore second.');
    expect(redone.parentId).toBe(undone.id);
    expect(redone.spec).toEqual(second.spec);
    expect(redone.reason).toBe('Restore second.');
    expect((await service.listEditVersions(EDIT_ID)).map((item) => item.id)).toEqual([
      first.id,
      second.id,
      undone.id,
      redone.id,
    ]);

    await expectFinding(service.undoEditVersion(first.id, 'user:reviewer'), VERSION_INVALID_CODE);
    await expectFinding(
      service.undoEditVersion('missing-version', 'user:reviewer'),
      VERSION_NOT_FOUND_CODE,
    );
    await expectFinding(service.undoEditVersion(redone.id, 'bad' as Actor), VERSION_INVALID_CODE);
  });

  it('diffs any two versions of one edit with deterministic paths', async () => {
    const { service } = makeVersions();
    await service.createEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Minimal story example',
      kind: 'story',
      spec: storySpec(),
      author: 'user:creator-1',
      reason: 'First.',
    });
    const first = await service.latestVersion(EDIT_ID);
    const nextSpec: Record<string, unknown> = {
      ...storySpec(),
      title: 'Renamed',
      captions: { overrides: { L01: [[2, 'سلام']] } },
      sources: [
        { id: 'A', path: 'footage/story-min.mov' },
        { id: 'B', path: 'footage/extra.mov' },
      ],
    };
    delete (nextSpec as { cues?: unknown }).cues;
    const second = await service.appendEditVersion({
      editId: EDIT_ID,
      spec: nextSpec,
      author: 'user:editor-1',
      reason: 'Edit keys.',
      baseVersionId: first.id,
    });
    const diff = await service.diffVersions(first.id, second.id);
    expect(diff.editId).toBe(EDIT_ID);
    expect(diff.fromVersionId).toBe(first.id);
    expect(diff.toVersionId).toBe(second.id);
    expect(diff.fromSha256).toBe(first.specSha256);
    expect(diff.toSha256).toBe(second.specSha256);
    expect(diff.changes).toEqual([
      { path: 'captions', kind: 'added', after: { overrides: { L01: [[2, 'سلام']] } } },
      {
        path: 'sources[1]',
        kind: 'added',
        after: { id: 'B', path: 'footage/extra.mov' },
      },
      { path: 'title', kind: 'changed', before: 'Minimal story example', after: 'Renamed' },
    ]);
    expect((await service.diffVersions(second.id, first.id)).changes).toEqual([
      { path: 'captions', kind: 'removed', before: { overrides: { L01: [[2, 'سلام']] } } },
      { path: 'sources[1]', kind: 'removed', before: { id: 'B', path: 'footage/extra.mov' } },
      { path: 'title', kind: 'changed', before: 'Renamed', after: 'Minimal story example' },
    ]);
    expect((await service.diffVersions(first.id, first.id)).changes).toEqual([]);
    expect(canonicalJson(first.spec)).not.toBe(canonicalJson(second.spec));

    const otherEditId = '0193b0c4-7a2e-7c3d-8f00-0000000000e2';
    await service.createEdit({
      editId: otherEditId,
      projectId: PROJECT_ID,
      title: 'Other edit',
      kind: 'story',
      spec: storySpec('Other'),
      author: 'user:creator-1',
      reason: 'Other.',
    });
    const other = await service.latestVersion(otherEditId);
    await expectFinding(service.diffVersions(first.id, other.id), VERSION_INVALID_CODE);
    await expectFinding(service.diffVersions(first.id, 'missing-version'), VERSION_NOT_FOUND_CODE);
  });

  it('diffSpecs reports nested array, type and null changes', () => {
    expect(
      diffSpecs(
        { a: 1, b: [1, 2], c: { d: null }, e: 'x' },
        { a: 2, b: [1], c: { d: { nested: true } }, f: undefined },
      ),
    ).toEqual([
      { path: 'a', kind: 'changed', before: 1, after: 2 },
      { path: 'b[1]', kind: 'removed', before: 2 },
      { path: 'c.d', kind: 'changed', before: null, after: { nested: true } },
      { path: 'e', kind: 'removed', before: 'x' },
      { path: 'f', kind: 'added' },
    ]);
    expect(diffSpecs([1, 2], [1, 2])).toEqual([]);
    expect(diffSpecs('a', 1)).toEqual([{ path: '$', kind: 'changed', before: 'a', after: 1 }]);
  });

  it('registers edit export metadata and lists it for the export', async () => {
    const { service } = makeVersions();
    await service.createEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'My Reel',
      kind: 'reel',
      spec: storySpec(),
      author: 'user:creator-1',
      reason: 'Seeded.',
    });
    const meta = await service.getEditMeta(EDIT_ID);
    expect(meta).toEqual({
      editId: EDIT_ID,
      formatId: null,
      creatorSlug: 'default',
      slug: 'my-reel',
      number: 1,
    });
    expect(await service.listEditMeta()).toHaveLength(1);
    expect(await service.requireEdit(EDIT_ID)).toMatchObject({ id: EDIT_ID, title: 'My Reel' });
  });

  it('rejects unsafe creator and edit slugs at the service boundary', async () => {
    const { service } = makeVersions();
    const unsafeSlugs = ['../outside', '..', '.', 'Demo', 'bad_slug', 'a/b', '-lead', ''];
    for (const badSlug of unsafeSlugs) {
      await expectFinding(
        service.createFormat({
          workspaceId: 'ws-1',
          creatorId: 'creator-1',
          kind: 'reel',
          creatorSlug: badSlug,
        }),
        VERSION_INVALID_CODE,
      );
      await expectFinding(
        service.createEdit({
          editId: EDIT_ID,
          projectId: PROJECT_ID,
          title: 'Unsafe creator',
          kind: 'story',
          spec: storySpec(),
          author: 'user:creator-1',
          reason: 'Bad creator slug.',
          creatorSlug: badSlug,
          slug: 'safe-slug',
        }),
        VERSION_INVALID_CODE,
      );
      await expectFinding(
        service.createEdit({
          editId: EDIT_ID,
          projectId: PROJECT_ID,
          title: 'Unsafe slug',
          kind: 'story',
          spec: storySpec(),
          author: 'user:creator-1',
          reason: 'Bad edit slug.',
          creatorSlug: 'demo2',
          slug: badSlug,
        }),
        VERSION_INVALID_CODE,
      );
    }
    expect(await service.listFormats()).toEqual([]);
    expect(await service.listEdits()).toEqual([]);
    expect(await service.getEditMeta(EDIT_ID)).toBeUndefined();

    const format = await service.createFormat({
      workspaceId: 'ws-1',
      creatorId: 'creator-1',
      kind: 'reel',
      creatorSlug: 'demo-2',
    });
    expect(format.creatorSlug).toBe('demo-2');
    await service.createEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Safe edit',
      kind: 'story',
      spec: storySpec(),
      author: 'user:creator-1',
      reason: 'Safe slugs.',
      creatorSlug: 'demo-2',
      slug: 'launch-reel-2',
    });
    expect(await service.listEdits()).toHaveLength(1);
  });

  it('refuses unsafe slugs persisted in FileVersionStore data', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cutwright-version-store-'));
    try {
      const formatStore = new FileVersionStore(join(directory, 'formats.json'));
      await expectFinding(
        formatStore.saveFormat({
          id: 'format-1',
          workspaceId: 'ws-1',
          creatorId: 'creator-1',
          kind: 'reel',
          currentVersionId: null,
          creatorSlug: '../outside',
          workspaceName: 'studio',
          createdAt: '2026-12-14T10:00:00.000Z',
        }),
        EXPORT_IO_CODE,
      );
      expect(await formatStore.listFormats()).toEqual([]);

      const editStore = new FileVersionStore(join(directory, 'edits.json'));
      await expectFinding(
        editStore.saveEditMeta({
          editId: EDIT_ID,
          formatId: null,
          creatorSlug: 'demo2',
          slug: '../outside',
          number: 1,
        }),
        EXPORT_IO_CODE,
      );
      expect(await editStore.listEditMeta()).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
