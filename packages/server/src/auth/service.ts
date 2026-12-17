import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { CutwrightError, finding } from '@cutwright/core';
import type { ProjectRole } from '@cutwright/schema';

import { hashPassword, verifyPassword } from './password.js';
import { USER_EXISTS_CODE } from './store.js';
import type { AccountStore, UserRecord } from './store.js';

/**
 * Default session lifetime: seven days. Long enough that an approver
 * signing in on a phone is not signed out mid-review (F-104), short
 * enough that a leaked cookie ages out on its own. Named here because
 * `factory.yaml` does not carry a session key yet.
 */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Name of the session cookie set at sign-in. */
export const SESSION_COOKIE_NAME = 'cutwright_session';

/** Header mutating requests send the session CSRF secret in. */
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** Finding code for a missing or expired session (401). */
export const UNAUTHENTICATED_CODE = 'CR-E9501';

/** Finding code for a role below a route minimum (403). */
export const FORBIDDEN_CODE = 'CR-E9502';

/** Finding code for any failed sign-in (401); one message for every reason. */
export const LOGIN_FAILED_CODE = 'CR-E9503';

/** Finding code for a rate-limited sign-in (429). */
export const LOGIN_RATE_LIMITED_CODE = 'CR-E9504';

/** Finding code for a request the zod schemas refuse (400). */
export const INVALID_REQUEST_CODE = 'CR-E9505';

/** Finding code for a missing or wrong CSRF token (403). */
export const CSRF_FAILED_CODE = 'CR-E9506';

/** Finding code for an account name or id that does not exist. */
export const USER_NOT_FOUND_CODE = 'CR-E9507';

// The duplicate-name code lives in the store, which now enforces it at
// insert time; re-exported here so existing importers keep one source.
export { USER_EXISTS_CODE };

/** Finding code for a path no route matches (404). */
export const ROUTE_NOT_FOUND_CODE = 'CR-E9509';

/**
 * One account as API responses and {@link AuthService.listUsers} show
 * it: never the password hash, so a listing cannot leak it.
 */
export interface PublicUser {
  /** Stable account id (UUID). */
  id: string;
  /** Sign-in name. */
  name: string;
  /** Human display name. */
  displayName: string;
  /** Highest project role. */
  role: ProjectRole;
  /** Instance admins pass every route minimum. */
  isAdmin: boolean;
  /** True while the account may not sign in. */
  disabled: boolean;
}

/**
 * Input for {@link AuthService.createUser}.
 */
export interface CreateUserInput {
  /** Sign-in name; must be unique in the store. */
  name: string;
  /** Human display name. */
  displayName: string;
  /** Plaintext password; hashed before it reaches the store. */
  password: string;
  /** Highest project role granted to the new account. */
  role: ProjectRole;
  /** Whether the new account administers the instance. */
  isAdmin: boolean;
}

/**
 * One authenticated session as the route layer consumes it. The CSRF
 * secret itself never travels on this shape (only its digest is
 * stored); the route layer checks offered secrets through
 * {@link AuthService.verifyCsrf}.
 */
export interface AuthenticatedSession {
  /** The account the session belongs to, as a public view. */
  user: PublicUser;
  /** When the session stops being accepted. */
  expiresAt: Date;
}

/**
 * Result of a successful sign-in: the cookie token (only its SHA-256
 * hex is stored), the CSRF secret, and the account's public view.
 */
export interface LoginResult {
  /** Plaintext session token for the cookie; never stored as-is. */
  token: string;
  /** CSRF secret for mutating requests on this session. */
  csrfToken: string;
  /** The signed-in account, as a public view. */
  user: PublicUser;
  /** When the session stops being accepted. */
  expiresAt: Date;
}

/**
 * Knobs for {@link AuthService}; every field has a safe default.
 */
export interface AuthServiceOptions {
  /** Session lifetime in seconds. Default {@link SESSION_TTL_SECONDS}. */
  sessionTtlSeconds?: number;
  /** Failed sign-ins allowed per client key per window. Default 5. */
  loginMaxAttempts?: number;
  /** Sign-in failure window in seconds. Default 900 (15 minutes). */
  loginWindowSeconds?: number;
  /** Clock, injectable so expiry and lockout tests stay fast. */
  now?: () => Date;
}

/**
 * Computes the SHA-256 hex digest sessions are keyed by.
 *
 * @param value - Plaintext token or CSRF secret.
 * @returns Lowercase hex digest.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Narrows one stored record to its public view.
 *
 * @param user - Stored account record.
 * @returns The public view, with no hash.
 */
export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    name: user.name,
    displayName: user.displayName,
    role: user.role,
    isAdmin: user.isAdmin,
    disabled: user.disabledAt !== null,
  };
}

/**
 * Builds the one sign-in failure error every reason shares, so a
 * response never reveals whether a name exists or is disabled (the
 * `AuthProvider` contract in `@cutwright/core` states the same rule).
 *
 * @returns The error to throw at the auth boundary.
 */
function loginFailedError(): CutwrightError {
  return new CutwrightError(finding(LOGIN_FAILED_CODE));
}

/**
 * Local accounts, sessions and the sign-in rate limit (P9.03 split b):
 * argon2id passwords, cookie sessions keyed by SHA-256, CSRF secrets
 * per session, and a per-client failure lockout. Persistence sits
 * behind {@link AccountStore} until P9.02's queries exist.
 */
export class AuthService {
  /** Account and session persistence. */
  readonly store: AccountStore;

  /** Session lifetime in seconds. */
  readonly #sessionTtlSeconds: number;

  /** Failed sign-ins allowed per client key per window. */
  readonly #loginMaxAttempts: number;

  /** Sign-in failure window in seconds. */
  readonly #loginWindowSeconds: number;

  /** Clock used for every stamp. */
  readonly #now: () => Date;

  /** Failed sign-in timestamps per client key, pruned by the window. */
  readonly #failuresByClient = new Map<string, number[]>();

  /** Dummy hash unknown names verify against, generated on first use. */
  #dummyHash: string | undefined;

  /**
   * @param store - Account and session persistence.
   * @param options - Session lifetime, lockout knobs and clock.
   */
  constructor(store: AccountStore, options: AuthServiceOptions = {}) {
    this.store = store;
    this.#sessionTtlSeconds = options.sessionTtlSeconds ?? SESSION_TTL_SECONDS;
    this.#loginMaxAttempts = options.loginMaxAttempts ?? 5;
    this.#loginWindowSeconds = options.loginWindowSeconds ?? 900;
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * Creates one account with an argon2id-hashed password.
   *
   * @param input - Name, display name, plaintext password, role, admin.
   * @returns The stored record, hash included for the caller (the CLI).
   * @throws {CutwrightError} `CR-E9508` when the name is taken.
   */
  async createUser(input: CreateUserInput): Promise<UserRecord> {
    // Fast path only: hashing below awaits, and another process never
    // sees this check, so the store re-checks the name atomically at
    // insert time and throws the same CR-E9508 for a racing creation.
    const existing = await this.store.findUserByName(input.name);
    if (existing !== undefined) {
      throw new CutwrightError(
        finding(USER_EXISTS_CODE, {
          message: `User ${input.name} already exists.`,
          data: { name: input.name },
        }),
      );
    }
    return this.store.createUser({
      id: randomUUID(),
      name: input.name,
      displayName: input.displayName,
      passwordHash: await hashPassword(input.password),
      role: input.role,
      isAdmin: input.isAdmin,
      disabledAt: null,
      createdAt: this.#now(),
    });
  }

  /**
   * Lists every account as public views (no password hashes).
   *
   * @returns Public views in creation order.
   */
  async listUsers(): Promise<PublicUser[]> {
    const users = await this.store.listUsers();
    return users.map(toPublicUser);
  }

  /**
   * Replaces one account's password with a fresh argon2id hash and
   * drops its existing sessions, so a changed password signs old
   * cookies out everywhere.
   *
   * @param userId - Account to update.
   * @param password - The new plaintext password.
   * @throws {CutwrightError} `CR-E9507` when the id does not exist.
   */
  async setPassword(userId: string, password: string): Promise<void> {
    const user = await this.store.findUserById(userId);
    if (user === undefined) {
      throw new CutwrightError(finding(USER_NOT_FOUND_CODE, { data: { userId } }));
    }
    await this.store.setPasswordHash(userId, await hashPassword(password));
    await this.store.deleteSessionsForUser(userId);
  }

  /**
   * Replaces one account's password by sign-in name (the CLI form).
   *
   * @param name - Sign-in name to update.
   * @param password - The new plaintext password.
   * @throws {CutwrightError} `CR-E9507` when the name does not exist.
   */
  async setPasswordByName(name: string, password: string): Promise<void> {
    const user = await this.store.findUserByName(name);
    if (user === undefined) {
      throw new CutwrightError(finding(USER_NOT_FOUND_CODE, { data: { name } }));
    }
    await this.setPassword(user.id, password);
  }

  /**
   * Disables or re-enables one account; a disabled account cannot sign
   * in and its live sessions are dropped.
   *
   * @param userId - Account to update.
   * @param disabled - True to disable, false to re-enable.
   * @throws {CutwrightError} `CR-E9507` when the id does not exist.
   */
  async setUserDisabled(userId: string, disabled: boolean): Promise<void> {
    const user = await this.store.findUserById(userId);
    if (user === undefined) {
      throw new CutwrightError(finding(USER_NOT_FOUND_CODE, { data: { userId } }));
    }
    await this.store.setUserDisabledAt(userId, disabled ? this.#now() : null);
    if (disabled) {
      await this.store.deleteSessionsForUser(userId);
    }
  }

  /**
   * Signs one account in: rate-limit first, then password, then a new
   * session. Every failure reason throws the same `CR-E9503` error.
   *
   * @param name - Sign-in name offered.
   * @param password - Plaintext password offered.
   * @param clientKey - Rate-limit key (the caller's address).
   * @returns The session token, CSRF secret and public view.
   * @throws {CutwrightError} `CR-E9504` when locked out, `CR-E9503` otherwise.
   */
  async login(name: string, password: string, clientKey: string): Promise<LoginResult> {
    const lockKey = `${clientKey}\n${name}`;
    this.#pruneFailures(lockKey);
    const failures = this.#failuresByClient.get(lockKey) ?? [];
    if (failures.length >= this.#loginMaxAttempts) {
      throw new CutwrightError(finding(LOGIN_RATE_LIMITED_CODE, { data: { name } }));
    }
    // Reserve this attempt's failure slot before the first await, so
    // parallel attempts consume the lockout budget instead of all
    // passing the check above while verification is in flight. A
    // success below deletes the key, releasing the reservation along
    // with any earlier failures.
    failures.push(this.#now().getTime());
    this.#failuresByClient.set(lockKey, failures);
    const user = await this.store.findUserByName(name);
    // Unknown names verify against one dummy hash, generated once per
    // service, so the work (and the failure) looks the same whether or
    // not the account exists.
    const storedHash = user?.passwordHash ?? (await this.#dummyPasswordHash());
    const passwordOk = await verifyPassword(storedHash, password);
    if (user?.disabledAt !== null || !passwordOk) {
      // The slot reserved above already counts this failure.
      throw loginFailedError();
    }
    this.#failuresByClient.delete(lockKey);
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const createdAt = this.#now();
    const expiresAt = new Date(createdAt.getTime() + this.#sessionTtlSeconds * 1000);
    await this.store.createSession({
      id: sha256Hex(token),
      userId: user.id,
      csrfTokenHash: sha256Hex(csrfToken),
      createdAt,
      expiresAt,
      lastSeenAt: createdAt,
    });
    return { token, csrfToken, user: toPublicUser(user), expiresAt };
  }

  /**
   * Returns the dummy password hash unknown names verify against,
   * generating it once from random bytes nobody knows.
   *
   * @returns The cached dummy argon2id hash.
   */
  async #dummyPasswordHash(): Promise<string> {
    this.#dummyHash ??= await hashPassword(randomBytes(32).toString('base64url'));
    return this.#dummyHash;
  }

  /**
   * Resolves one session cookie token to its account, expiring stale
   * sessions on the way (an expired session is deleted, then absent).
   *
   * @param token - Plaintext cookie token.
   * @returns The authenticated session, or undefined when not signed in.
   */
  async authenticate(token: string): Promise<AuthenticatedSession | undefined> {
    const tokenHash = sha256Hex(token);
    const session = await this.store.findSessionByTokenHash(tokenHash);
    if (session === undefined) {
      return undefined;
    }
    const now = this.#now();
    if (session.expiresAt.getTime() <= now.getTime()) {
      await this.store.deleteSession(tokenHash);
      return undefined;
    }
    const user = await this.store.findUserById(session.userId);
    if (user?.disabledAt !== null) {
      await this.store.deleteSession(tokenHash);
      return undefined;
    }
    await this.store.touchSession(tokenHash, now);
    return { user: toPublicUser(user), expiresAt: session.expiresAt };
  }

  /**
   * Whether an offered CSRF secret matches a session's stored digest.
   *
   * @param token - Plaintext session token from the cookie.
   * @param offeredCsrf - Secret offered in the CSRF header.
   * @returns True only when the digests match.
   */
  async verifyCsrf(token: string, offeredCsrf: string): Promise<boolean> {
    const session = await this.store.findSessionByTokenHash(sha256Hex(token));
    if (session === undefined || offeredCsrf === '') {
      return false;
    }
    return session.csrfTokenHash === sha256Hex(offeredCsrf);
  }

  /**
   * Ends one session; an unknown token is already signed out.
   *
   * @param token - Plaintext cookie token.
   */
  async logout(token: string): Promise<void> {
    await this.store.deleteSession(sha256Hex(token));
  }

  /**
   * Drops failure timestamps outside the lockout window for one key.
   *
   * @param lockKey - Client key whose failures are pruned.
   */
  #pruneFailures(lockKey: string): void {
    const cutoff = this.#now().getTime() - this.#loginWindowSeconds * 1000;
    const failures = this.#failuresByClient.get(lockKey);
    if (failures === undefined) {
      return;
    }
    const kept = failures.filter((stamp) => stamp > cutoff);
    if (kept.length === 0) {
      this.#failuresByClient.delete(lockKey);
    } else {
      this.#failuresByClient.set(lockKey, kept);
    }
  }
}
