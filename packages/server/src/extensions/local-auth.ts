import { randomBytes } from 'node:crypto';

import type { AuthProvider, AuthRoleGrant, CutwrightExtension } from '@cutwright/core';

import { hashPassword, verifyPassword } from '../auth/password.js';
import type { AuthService } from '../auth/service.js';
import { toPublicUser } from '../auth/service.js';
import type { UserRecord } from '../auth/store.js';

/**
 * The built-in local accounts as an `auth` provider (`plan/architecture.md`
 * section 19, P14.09c): the server's argon2id accounts behind the
 * provider contract, so a host can swap local accounts for a directory
 * without touching the routes. Sign-in failure reasons stay internal:
 * unknown names verify against one dummy hash so the work and the
 * answer look the same whether the name exists or not (the rule the
 * `AuthProvider` contract states, and `AuthService.login` already
 * follows for sessions).
 */

/**
 * Adapts the local `AuthService` account store to an `AuthProvider`.
 * Sessions and CSRF stay with `AuthService`; the provider answers the
 * three contract questions (verify, list, roles) only.
 *
 * @param service - The auth service holding the account store.
 * @returns The provider.
 */
export function localAuthProvider(service: AuthService): AuthProvider {
  let dummyHash: string | undefined;
  const dummyPasswordHash = async (): Promise<string> => {
    // Generated once per provider from bytes nobody knows, so an
    // unknown name costs the same argon2id work as a known one.
    dummyHash ??= await hashPassword(randomBytes(32).toString('base64url'));
    return dummyHash;
  };
  const findByName = (name: string): Promise<UserRecord | undefined> =>
    service.store.findUserByName(name);
  return {
    name: 'local',
    verify: async (credentials) => {
      const user = await findByName(credentials.name);
      const storedHash = user?.passwordHash ?? (await dummyPasswordHash());
      const passwordOk = await verifyPassword(storedHash, credentials.secret);
      if (user === undefined) {
        return { ok: false, reason: 'unknown-user' };
      }
      if (!passwordOk) {
        return { ok: false, reason: 'wrong-secret' };
      }
      if (user.disabledAt !== null) {
        return { ok: false, reason: 'disabled' };
      }
      const publicUser = toPublicUser(user);
      return {
        ok: true,
        identity: {
          externalId: publicUser.id,
          name: publicUser.name,
          displayName: publicUser.displayName,
          isAdmin: publicUser.isAdmin,
          disabled: publicUser.disabled,
        },
      };
    },
    listUsers: async () => {
      const users = await service.store.listUsers();
      return users.map((user) => {
        const publicUser = toPublicUser(user);
        return {
          externalId: publicUser.id,
          name: publicUser.name,
          displayName: publicUser.displayName,
          isAdmin: publicUser.isAdmin,
          disabled: publicUser.disabled,
        };
      });
    },
    rolesFor: async (identity) => {
      const user = await service.store.findUserById(identity.externalId);
      if (user === undefined) {
        return [];
      }
      // Local accounts carry one instance-wide role, not per-project
      // grants; `*` names that scope so the server's role check can
      // widen it to every project the user may enter.
      const grants: AuthRoleGrant[] = [{ project: '*', role: toPublicUser(user).role }];
      return grants;
    },
  };
}

/**
 * Builds the extension that registers the local accounts provider.
 *
 * @param service - The auth service holding the account store.
 * @returns The `@cutwright/auth-local` extension shape.
 */
export function createLocalAuthExtension(service: AuthService): CutwrightExtension {
  return {
    name: '@cutwright/auth-local',
    points: ['auth'],
    register(api) {
      api.register('auth', localAuthProvider(service));
    },
  };
}
