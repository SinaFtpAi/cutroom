import { describe, expect, it } from 'vitest';

import { CLIENT_FAILURE_CODE } from '../src/api/findings.js';
import { matchRoute, parsePathname, resolveRoute } from '../src/router/router.js';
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
    storage.setItem('cutroom.session', 'not json');
    expect(loadSession(storage)).toBeUndefined();
    storage.setItem('cutroom.session', JSON.stringify({ id: 3 }));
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

  it('redirects signed-out users to login and signed-in users from login to inbox', () => {
    expect(resolveRoute('/inbox', false)).toEqual({ name: 'redirect', to: '/login' });
    expect(resolveRoute('/login', true)).toEqual({ name: 'redirect', to: '/' });
    expect(resolveRoute('/login', false)).toEqual({ name: 'login' });
    expect(resolveRoute('/', true)).toEqual({ name: 'inbox' });
    expect(resolveRoute('/nowhere', true)).toEqual({ name: 'redirect', to: '/' });
  });
});
