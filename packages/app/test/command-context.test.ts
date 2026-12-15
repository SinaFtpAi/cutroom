import { describe, expect, it } from 'vitest';

import { commandContextForRoute, commandEditsForProject } from '../src/command/context.js';

/**
 * Page context of the command box (task P12.09): every route sends the
 * ids its page owns to `POST /api/command`, without empty keys, and
 * the loaded project's edits travel with them so the parser resolves
 * reel titles and numbers.
 */
describe('commandContextForRoute', () => {
  it('maps project, edit, upload and station routes to their page ids', () => {
    expect(commandContextForRoute({ name: 'project', projectId: 'p-1' }, '')).toEqual({
      projectId: 'p-1',
    });
    expect(commandContextForRoute({ name: 'edit', editId: 'edit-1' }, '')).toEqual({
      editId: 'edit-1',
    });
    expect(commandContextForRoute({ name: 'upload', editId: 'edit-1' }, '')).toEqual({
      editId: 'edit-1',
    });
    expect(
      commandContextForRoute({ name: 'station', stationId: 'station-1' }, '?edit=edit-1'),
    ).toEqual({ stationId: 'station-1', editId: 'edit-1' });
  });

  it('returns an empty context on pages that own no record and omits a missing edit query', () => {
    for (const route of [
      { name: 'login' as const },
      { name: 'inbox' as const },
      { name: 'projects' as const },
      { name: 'newEdit' as const },
      { name: 'redirect' as const, to: '/' },
    ]) {
      expect(commandContextForRoute(route, '')).toEqual({});
    }
    expect(commandContextForRoute({ name: 'station', stationId: 'station-1' }, '')).toEqual({
      stationId: 'station-1',
    });
  });

  it('maps a loaded project edits list and attaches it to every route context', () => {
    const edits = commandEditsForProject({
      id: 'project-16',
      edits: [
        { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
        { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
      ],
    });
    expect(edits).toEqual([
      { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
      { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
    ]);
    expect(commandContextForRoute({ name: 'edit', editId: 'edit-16' }, '', edits)).toEqual({
      editId: 'edit-16',
      edits,
    });
    expect(commandContextForRoute({ name: 'projects' }, '', [])).toEqual({});
  });
});
