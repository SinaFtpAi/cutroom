import type { DisplayFinding } from '../api/findings.js';
import { isAppLanguage } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * The sign-in session (task P10.01): a small state machine for the
 * sign-in form and a storage adapter so a reload keeps the user
 * signed in until they sign out. Browser storage is passed in by the
 * app entry point; tests use an in-memory one.
 */

/**
 * The signed-in user the shell carries.
 */
export interface SessionUser {
  id: string;
  name: string;
  language?: AppLanguage;
}

/**
 * The session state the layout renders from.
 */
export type SessionState =
  | { status: 'signedOut' }
  | { status: 'signingIn' }
  | { status: 'signedIn'; user: SessionUser }
  | { status: 'signInFailed'; findings: DisplayFinding[] };

/**
 * What can happen to a session.
 */
export type SessionAction =
  | { type: 'signInStarted' }
  | { type: 'signInSucceeded'; user: SessionUser }
  | { type: 'signInFailed'; findings: DisplayFinding[] }
  | { type: 'signOut' };

/**
 * Advances the session state machine. An action that does not apply
 * to the current state leaves the state unchanged instead of
 * throwing: a double submit or a late reply must not break the form.
 *
 * @param state - The current session state.
 * @param action - The action to apply.
 * @returns The next session state.
 */
export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'signInStarted':
      return state.status === 'signingIn' ? state : { status: 'signingIn' };
    case 'signInSucceeded':
      return { status: 'signedIn', user: action.user };
    case 'signInFailed':
      return { status: 'signInFailed', findings: action.findings };
    case 'signOut':
      return { status: 'signedOut' };
  }
}

/**
 * Minimal key-value storage, shaped like the part of `localStorage`
 * the shell uses.
 */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Storage key of the saved session user.
 */
export const SESSION_STORAGE_KEY = 'cutwright.session';

/**
 * Saves the signed-in user so a reload keeps the session.
 *
 * @param storage - Browser or in-memory storage.
 * @param user - The user to save.
 */
export function saveSession(storage: KeyValueStorage, user: SessionUser): void {
  storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(user));
}

/**
 * Reads the saved session user, if any. Corrupt or mistyped stored
 * data is no session (and the key is removed), never a crash: a
 * hand-edited or stale value must land the user on the sign-in page.
 *
 * @param storage - Browser or in-memory storage.
 * @returns The saved user, or `undefined`.
 */
export function loadSession(storage: KeyValueStorage): SessionUser | undefined {
  const raw = storage.getItem(SESSION_STORAGE_KEY);
  if (raw === null) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    storage.removeItem(SESSION_STORAGE_KEY);
    return undefined;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('id' in parsed) ||
    !('name' in parsed) ||
    typeof parsed.id !== 'string' ||
    parsed.id === '' ||
    typeof parsed.name !== 'string' ||
    parsed.name === ''
  ) {
    storage.removeItem(SESSION_STORAGE_KEY);
    return undefined;
  }
  const language = 'language' in parsed ? parsed.language : undefined;
  return {
    id: parsed.id,
    name: parsed.name,
    ...(isAppLanguage(language) ? { language } : {}),
  };
}

/**
 * Forgets the saved session user (sign-out).
 *
 * @param storage - Browser or in-memory storage.
 */
export function clearSession(storage: KeyValueStorage): void {
  storage.removeItem(SESSION_STORAGE_KEY);
}
