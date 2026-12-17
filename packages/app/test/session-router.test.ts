import { describe, expect, it } from 'vitest';

import { CLIENT_FAILURE_CODE } from '../src/api/findings.js';
import {
  matchRoute,
  parsePathname,
  resolveRoute,
  stationEditIdFromSearch,
  stationPath,
} from '../src/router/router.js';
import { clearSession, loadSession, saveSession, sessionReducer } from '../src/session/session.js';
import type { KeyValueStorage } from '../src/session/session.js';

/**
 * Sign-in session state and routing for the app shell (task P10.01):
 * signed-out users see the sign-in page, signed-in users see the inbox,
 * and the session survives a reload through storage.
 */

/**
 * An in-memory storage for tests.
 *
 * @returns A storage backed by a Map.
 */
function memoryStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('sessionReducer', () => {
  it('moves signed-out to signing-in to signed-in', () => {
    const signingIn = sessionReducer({ status: 'signedOut' }, { type: 'signInStarted' });
    expect(signingIn.status).toBe('signingIn');
    const signedIn = sessionReducer(signingIn, {
      type: 'signInSucceeded',
      user: { id: 'u1', name: 'Sara', language: 'fa' },
    });
    expect(signedIn).toEqual({
      status: 'signedIn',
      user: { id: 'u1', name: 'Sara', language: 'fa' },
    });
  });

  it('records display findings on failure and signs out cleanly', () => {
    const failed = sessionReducer(
      { status: 'signingIn' },
      {
        type: 'signInFailed',
        findings: [{ code: CLIENT_FAILURE_CODE, message: 'Refused.', hint: 'Try again.' }],
      },
    );
    expect(failed.status).toBe('signInFailed');
    expect(sessionReducer(failed, { type: 'signOut' })).toEqual({ status: 'signedOut' });
  });
});

describe('session storage', () => {
  it('round-trips a saved user and clears it', () => {
    const storage = memoryStorage();
    saveSession(storage, { id: 'u1', name: 'Sara' });
    expect(loadSession(storage)).toEqual({ id: 'u1', name: 'Sara' });
    clearSession(storage);
    expect(loadSession(storage)).toBeUndefined();
  });

  it('treats corrupt stored data as no session', () => {
    const storage = memoryStorage();
    storage.setItem('cutwright.session', 'not json');
    expect(loadSession(storage)).toBeUndefined();
    storage.setItem('cutwright.session', JSON.stringify({ id: 3 }));
    expect(loadSession(storage)).toBeUndefined();
  });
});

describe('router', () => {
  it('parses the pathname out of a full path', () => {
    expect(parsePathname('/inbox/?tab=all#top')).toBe('/inbox');
    expect(parsePathname('/')).toBe('/');
    expect(parsePathname('')).toBe('/');
  });

  it('matches the login and inbox routes', () => {
    expect(matchRoute('/login')).toEqual({ name: 'login' });
    expect(matchRoute('/')).toEqual({ name: 'inbox' });
    expect(matchRoute('/inbox')).toEqual({ name: 'inbox' });
    expect(matchRoute('/nowhere')).toEqual({ name: 'notFound' });
  });

  it('matches the project, edit, new-edit and upload routes', () => {
    expect(matchRoute('/projects')).toEqual({ name: 'projects' });
    expect(matchRoute('/projects/p-1')).toEqual({ name: 'project', projectId: 'p-1' });
    expect(matchRoute('/edits/new')).toEqual({ name: 'newEdit' });
    expect(matchRoute('/edits/edit-1')).toEqual({ name: 'edit', editId: 'edit-1' });
    expect(matchRoute('/edits/edit-1/upload')).toEqual({ name: 'upload', editId: 'edit-1' });
    expect(matchRoute('/projects/p-1/extra')).toEqual({ name: 'notFound' });
    expect(matchRoute('/edits')).toEqual({ name: 'notFound' });
  });

  it('keeps signed-out users out of the project, edit and upload pages', () => {
    for (const path of [
      '/projects',
      '/projects/p-1',
      '/edits/new',
      '/edits/e-1',
      '/edits/e-1/upload',
    ]) {
      expect(resolveRoute(path, false), path).toEqual({ name: 'redirect', to: '/login' });
      expect(resolveRoute(path, true), path).not.toEqual({ name: 'redirect', to: '/login' });
    }
  });

  it('redirects signed-out users to login and signed-in users from login to inbox', () => {
    expect(resolveRoute('/inbox', false)).toEqual({ name: 'redirect', to: '/login' });
    expect(resolveRoute('/login', true)).toEqual({ name: 'redirect', to: '/' });
    expect(resolveRoute('/login', false)).toEqual({ name: 'login' });
    expect(resolveRoute('/', true)).toEqual({ name: 'inbox' });
    expect(resolveRoute('/nowhere', true)).toEqual({ name: 'redirect', to: '/' });
  });

  it('matches the station route and keeps signed-out users out of it', () => {
    expect(matchRoute('/stations/station-1')).toEqual({ name: 'station', stationId: 'station-1' });
    expect(matchRoute(parsePathname('/stations/station-1?edit=edit-1'))).toEqual({
      name: 'station',
      stationId: 'station-1',
    });
    expect(matchRoute('/stations')).toEqual({ name: 'notFound' });
    expect(matchRoute('/stations/station-1/extra')).toEqual({ name: 'notFound' });
    expect(resolveRoute('/stations/station-1', true)).toEqual({
      name: 'station',
      stationId: 'station-1',
    });
    expect(resolveRoute('/stations/station-1', false)).toEqual({
      name: 'redirect',
      to: '/login',
    });
  });

  it('builds a station path that carries its edit and reads the edit back', () => {
    const path = stationPath('station-1', 'edit 1');
    expect(path).toBe('/stations/station-1?edit=edit%201');
    expect(matchRoute(parsePathname(path))).toEqual({ name: 'station', stationId: 'station-1' });
    expect(stationEditIdFromSearch(path.slice(path.indexOf('?')))).toBe('edit 1');
    expect(stationEditIdFromSearch('')).toBeUndefined();
    expect(stationEditIdFromSearch('?edit=')).toBeUndefined();
  });
});
