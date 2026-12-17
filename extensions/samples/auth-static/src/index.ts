import { createHash, timingSafeEqual } from 'node:crypto';

import { CutwrightError, EXTENSION_CONFIG_INVALID_CODE, finding } from '@cutwright/extension-api';
import type {
  AuthIdentity,
  AuthProvider,
  AuthRoleGrant,
  CutwrightExtension,
} from '@cutwright/extension-api';

/**
 * Sample `auth` extension (P14.09d): a static user list from the
 * extension config, with each secret named by an environment variable
 * in config (`secretEnv`) so no credential ever sits in a config file.
 * It shows the section 19 `AuthProvider` contract; a real directory
 * provider would answer the same three questions from its own store.
 */

/**
 * One static user as the config block declares it.
 */
export interface StaticUserConfig {
  /** Sign-in name. */
  name: string;
  /** Human display name. */
  displayName: string;
  /** Environment variable holding the user's secret (by name only). */
  secretEnv: string;
  /** Whether the user administers the instance. */
  isAdmin: boolean;
  /** True while sign-in must be refused. */
  disabled: boolean;
  /** Project role grants for this user. */
  roles: AuthRoleGrant[];
}

/**
 * One resolved static user, secret digested for constant-time compare.
 */
interface StaticUser extends Omit<StaticUserConfig, 'secretEnv'> {
  /** SHA-256 digest of the resolved secret, never the secret itself. */
  secretDigest: Buffer;
}

/**
 * Compares two secrets by digest so length and prefix timing leak
 * nothing about the stored secret.
 *
 * @param offered - The secret offered at sign-in.
 * @param storedDigest - Digest of the configured secret.
 * @returns True when the digests match.
 */
function secretMatches(offered: string, storedDigest: Buffer): boolean {
  const offeredDigest = createHash('sha256').update(offered).digest();
  return timingSafeEqual(offeredDigest, storedDigest);
}

/**
 * Creates the static auth provider from resolved users.
 *
 * @param users - Users with their secrets already resolved from env.
 * @returns The provider.
 */
export function createStaticAuthProvider(users: readonly StaticUser[]): AuthProvider {
  const toIdentity = (user: StaticUser): AuthIdentity => ({
    externalId: user.name,
    name: user.name,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
    disabled: user.disabled,
  });
  return {
    name: 'static-sample',
    verify: (credentials) => {
      const user = users.find((entry) => entry.name === credentials.name);
      if (user === undefined) {
        // Still spend one compare so an unknown name looks like a
        // wrong secret (the contract's one-message rule).
        secretMatches(credentials.secret, createHash('sha256').update('').digest());
        return Promise.resolve({ ok: false, reason: 'unknown-user' });
      }
      if (!secretMatches(credentials.secret, user.secretDigest)) {
        return Promise.resolve({ ok: false, reason: 'wrong-secret' });
      }
      if (user.disabled) {
        return Promise.resolve({ ok: false, reason: 'disabled' });
      }
      return Promise.resolve({ ok: true, identity: toIdentity(user) });
    },
    listUsers: () => Promise.resolve(users.map(toIdentity)),
    rolesFor: (identity) => {
      const user = users.find((entry) => entry.name === identity.name);
      return Promise.resolve(user === undefined ? [] : user.roles.slice());
    },
  };
}

/**
 * Parses the `users` list of the extension config, resolving each
 * `secretEnv` through the host env reader. A missing env value is a
 * config error the loader surfaces, never a silent empty secret.
 *
 * @param config - The extension config block.
 * @param env - Environment reader for secret names.
 * @returns The resolved users.
 * @throws {CutwrightError} `CR-E9901` for a malformed users list.
 */
export function staticUsersFromConfig(
  config: Readonly<Record<string, unknown>>,
  env: (name: string) => string | undefined,
): StaticUser[] {
  const rawUsers = config.users;
  if (!Array.isArray(rawUsers)) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The static auth sample needs a users list in its config.',
        hint: 'Add users: [{name, displayName, secretEnv, isAdmin, disabled, roles}] to the extension config.',
      }),
    );
  }
  return rawUsers.map((entry) => {
    const record = entry as Partial<StaticUserConfig>;
    if (
      typeof record.name !== 'string' ||
      typeof record.secretEnv !== 'string' ||
      typeof record.displayName !== 'string'
    ) {
      throw new CutwrightError(
        finding(EXTENSION_CONFIG_INVALID_CODE, {
          message: 'Each static auth user needs name, displayName and secretEnv.',
          hint: 'Fix the users entry in the extension config of factory.yaml.',
        }),
      );
    }
    const secret = env(record.secretEnv);
    if (secret === undefined) {
      throw new CutwrightError(
        finding(EXTENSION_CONFIG_INVALID_CODE, {
          message: `Environment variable ${record.secretEnv} is not set for user ${record.name}.`,
          hint: `Set ${record.secretEnv} in the server env file; the config names it but never holds its value.`,
          data: { user: record.name },
        }),
      );
    }
    return {
      name: record.name,
      displayName: record.displayName,
      isAdmin: record.isAdmin === true,
      disabled: record.disabled === true,
      roles: Array.isArray(record.roles) ? record.roles : [],
      secretDigest: createHash('sha256').update(secret).digest(),
    };
  });
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-auth-static',
  points: ['auth'],
  register(api) {
    api.register(
      'auth',
      createStaticAuthProvider(
        staticUsersFromConfig(api.context.config, (name) => api.context.env(name)),
      ),
    );
  },
};
