import type { AuthenticatedSession, PublicUser } from './service.js';

/**
 * Stable account id of the single local-mode operator. It is a UUID so
 * records the API stores and validates (project members, edit authors)
 * keep the same shape in local and server mode across restarts.
 */
export const LOCAL_OWNER_ID = '00000000-0000-4000-8000-000000000053';

/** Fixed session token used only inside the local-mode process. */
export const LOCAL_SESSION_TOKEN = 'local-owner-session';

/** Public view of the single local-mode operator account. */
export const LOCAL_OWNER_USER: PublicUser = {
  id: LOCAL_OWNER_ID,
  name: 'local',
  displayName: 'Local operator',
  role: 'owner',
  isAdmin: true,
  disabled: false,
};

/**
 * Builds the auto-authenticated local owner session. Local mode skips
 * sign-in and CSRF because the server accepts only one trusted operator
 * on the local machine; the route layer consumes the same
 * {@link AuthenticatedSession} shape server mode builds from a cookie.
 *
 * @returns A fresh local owner session (no expiry).
 */
export function localOwnerSession(): AuthenticatedSession {
  return {
    user: LOCAL_OWNER_USER,
    expiresAt: new Date('9999-12-31T23:59:59.999Z'),
  };
}
