import { describe, expect, it } from 'vitest';

import { commandContextForRoute } from '../src/command/context.js';

/**
 * Page context of the command box (task P12.09): every route sends the
 * ids its page owns to `POST /api/command`, without empty keys.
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
});
