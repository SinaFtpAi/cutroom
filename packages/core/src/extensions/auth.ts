import type { ProjectRole } from '@cutwright/schema';

/**
 * The `auth` extension point (`plan/architecture.md` section 19): who may
 * sign in and which project roles they hold. Built in: local accounts
 * (argon2id, P9.03). Contract test: sign in, disabled user, role mapping.
 */

/**
 * A person as the provider knows them.
 */
export interface AuthIdentity {
  /** Stable id at the provider; the server maps it to its `users` row. */
  externalId: string;
  /** Sign-in name. */
  name: string;
  displayName: string;
  isAdmin: boolean;
  disabled: boolean;
}

/**
 * Why a sign-in failed. The server shows every reason to the person as
 * the same generic message, so the reason never reveals which names exist.
 */
export type AuthFailureReason = 'unknown-user' | 'wrong-secret' | 'disabled';

/**
 * Result of {@link AuthProvider.verify}.
 */
export type AuthVerifyResult =
  { ok: true; identity: AuthIdentity } | { ok: false; reason: AuthFailureReason };

/**
 * One project role the provider grants (a group or claim mapped to a role).
 */
export interface AuthRoleGrant {
  /** Project name or id the role applies to. */
  project: string;
  role: ProjectRole;
}

/**
 * An identity provider.
 */
export interface AuthProvider {
  readonly name: string;
  /** Checks one sign-in. The secret is never logged or stored by the caller. */
  verify(credentials: { name: string; secret: string }): Promise<AuthVerifyResult>;
  listUsers(): Promise<AuthIdentity[]>;
  /** The project roles of one identity, for the server's role mapping. */
  rolesFor(identity: AuthIdentity): Promise<AuthRoleGrant[]>;
}
