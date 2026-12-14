import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { ProjectRole } from '@cutroom/schema';

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * One account as the store keeps it (the `users` row of
 * `plan/architecture.md` section 11, plus the dev-store role below).
 *
 * `role` is the account's highest project role and stands in for the
 * `project_members` lookup until P9.02 lands its typed queries: the
 * route gate compares this one role, and per-project membership checks
 * join this store when the projects queries exist.
 */
export interface UserRecord {
  /** Stable account id (UUID). */
  id: string;
  /** Sign-in name; unique in the store. */
  name: string;
  /** Human display name shown in the app. */
  displayName: string;
  /** argon2id PHC string, or empty for an account the store cannot sign in. */
  passwordHash: string;
  /** Highest project role, compared by the route gate. */
  role: ProjectRole;
  /** Instance admins pass every route minimum. */
  isAdmin: boolean;
  /** Set while the account may not sign in. */
  disabledAt: Date | null;
  /** When the account was created. */
  createdAt: Date;
}

/**
 * One session as the store keeps it (the `sessions` row of section 11):
 * `id` is the SHA-256 hex of the cookie token, never the token itself,
 * and `csrfTokenHash` likewise keys the CSRF secret by its digest so a
 * leaked store row cannot be replayed as a credential.
 */
export interface SessionRecord {
  /** SHA-256 hex of the session token. */
  id: string;
  /** Owning account id. */
  userId: string;
  /** SHA-256 hex of the session's CSRF secret. */
  csrfTokenHash: string;
  /** When the session was created. */
  createdAt: Date;
  /** When the session stops being accepted. */
  expiresAt: Date;
  /** Last authenticated use, refreshed on each request. */
  lastSeenAt: Date;
}

/**
 * The account and session persistence the auth service needs.
 *
 * P9.02's typed queries will implement this interface over PostgreSQL;
 * until then the in-memory store serves tests and the file store serves
 * `cutroom serve --dev` plus `cutroom user`.
 */
export interface AccountStore {
  /** Creates one account and returns the stored record. */
  createUser(user: UserRecord): Promise<UserRecord>;
  /** Finds one account by its unique sign-in name. */
  findUserByName(name: string): Promise<UserRecord | undefined>;
  /** Finds one account by id. */
  findUserById(id: string): Promise<UserRecord | undefined>;
  /** Lists every account, in creation order. */
  listUsers(): Promise<UserRecord[]>;
  /** Replaces one account's password hash. */
  setPasswordHash(userId: string, passwordHash: string): Promise<void>;
  /** Sets or clears one account's disabled stamp. */
  setUserDisabledAt(userId: string, disabledAt: Date | null): Promise<void>;
  /** Stores one session. */
  createSession(session: SessionRecord): Promise<SessionRecord>;
  /** Finds one session by the SHA-256 hex of its token. */
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | undefined>;
  /** Refreshes one session's last-seen stamp. */
  touchSession(tokenHash: string, lastSeenAt: Date): Promise<void>;
  /** Deletes one session; a missing session is not an error. */
  deleteSession(tokenHash: string): Promise<void>;
  /** Deletes every session one account owns (password change, disable). */
  deleteSessionsForUser(userId: string): Promise<void>;
}

/**
 * Process-local account store for tests and short-lived dev servers.
 * Every method resolves immediately; state dies with the process.
 */
export class InMemoryAccountStore implements AccountStore {
  /** Accounts by id, in creation order. */
  readonly #usersById = new Map<string, UserRecord>();

  /** Sessions by token hash. */
  readonly #sessionsByTokenHash = new Map<string, SessionRecord>();

  /**
   * Creates one account, replacing nothing: the service refuses a
   * duplicate name before calling, and a repeated id overwrites.
   *
   * @param user - The record to store.
   * @returns The stored record.
   */
  createUser(user: UserRecord): Promise<UserRecord> {
    this.#usersById.set(user.id, user);
    return Promise.resolve(user);
  }

  /**
   * Finds one account by its unique sign-in name.
   *
   * @param name - Sign-in name to look up.
   * @returns The record, or undefined when no account has that name.
   */
  findUserByName(name: string): Promise<UserRecord | undefined> {
    for (const user of this.#usersById.values()) {
      if (user.name === name) {
        return Promise.resolve(user);
      }
    }
    return Promise.resolve(undefined);
  }

  /**
   * Finds one account by id.
   *
   * @param id - Account id to look up.
   * @returns The record, or undefined when absent.
   */
  findUserById(id: string): Promise<UserRecord | undefined> {
    return Promise.resolve(this.#usersById.get(id));
  }

  /**
   * Lists every account, in creation order.
   *
   * @returns Every stored account.
   */
  listUsers(): Promise<UserRecord[]> {
    return Promise.resolve([...this.#usersById.values()]);
  }

  /**
   * Replaces one account's password hash.
   *
   * @param userId - Account to update.
   * @param passwordHash - The new argon2id PHC string.
   */
  setPasswordHash(userId: string, passwordHash: string): Promise<void> {
    const user = this.#usersById.get(userId);
    if (user !== undefined) {
      this.#usersById.set(userId, { ...user, passwordHash });
    }
    return Promise.resolve();
  }

  /**
   * Sets or clears one account's disabled stamp.
   *
   * @param userId - Account to update.
   * @param disabledAt - Stamp to set, or null to re-enable.
   */
  setUserDisabledAt(userId: string, disabledAt: Date | null): Promise<void> {
    const user = this.#usersById.get(userId);
    if (user !== undefined) {
      this.#usersById.set(userId, { ...user, disabledAt });
    }
    return Promise.resolve();
  }

  /**
   * Stores one session.
   *
   * @param session - The record to store.
   * @returns The stored record.
   */
  createSession(session: SessionRecord): Promise<SessionRecord> {
    this.#sessionsByTokenHash.set(session.id, session);
    return Promise.resolve(session);
  }

  /**
   * Finds one session by the SHA-256 hex of its token.
   *
   * @param tokenHash - Token digest to look up.
   * @returns The record, or undefined when absent.
   */
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | undefined> {
    return Promise.resolve(this.#sessionsByTokenHash.get(tokenHash));
  }

  /**
   * Refreshes one session's last-seen stamp.
   *
   * @param tokenHash - Token digest of the session.
   * @param lastSeenAt - Stamp to record.
   */
  touchSession(tokenHash: string, lastSeenAt: Date): Promise<void> {
    const session = this.#sessionsByTokenHash.get(tokenHash);
    if (session !== undefined) {
      this.#sessionsByTokenHash.set(tokenHash, { ...session, lastSeenAt });
    }
    return Promise.resolve();
  }

  /**
   * Deletes one session; a missing session is not an error.
   *
   * @param tokenHash - Token digest of the session to delete.
   */
  deleteSession(tokenHash: string): Promise<void> {
    this.#sessionsByTokenHash.delete(tokenHash);
    return Promise.resolve();
  }

  /**
   * Deletes every session one account owns.
   *
   * @param userId - Account whose sessions are deleted.
   */
  deleteSessionsForUser(userId: string): Promise<void> {
    for (const [tokenHash, session] of this.#sessionsByTokenHash) {
      if (session.userId === userId) {
        this.#sessionsByTokenHash.delete(tokenHash);
      }
    }
    return Promise.resolve();
  }
}

/** On-disk shape of the dev account file (dates as ISO strings). */
interface FileStoreShape {
  users: SerializedUserRecord[];
  sessions: SerializedSessionRecord[];
}

/** One serialized {@link UserRecord}. */
interface SerializedUserRecord extends Omit<UserRecord, 'disabledAt' | 'createdAt'> {
  disabledAt: string | null;
  createdAt: string;
}

/** One serialized {@link SessionRecord}. */
interface SerializedSessionRecord extends Omit<
  SessionRecord,
  'createdAt' | 'expiresAt' | 'lastSeenAt'
> {
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

/**
 * Serializes one user record for the dev account file.
 *
 * @param user - Record to serialize.
 * @returns The JSON-ready record.
 */
function serializeUser(user: UserRecord): SerializedUserRecord {
  return {
    ...user,
    disabledAt: user.disabledAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * Serializes one session record for the dev account file.
 *
 * @param session - Record to serialize.
 * @returns The JSON-ready record.
 */
function serializeSession(session: SessionRecord): SerializedSessionRecord {
  return {
    ...session,
    createdAt: session.createdAt.toISOString(),
    expiresAt: session.expiresAt.toISOString(),
    lastSeenAt: session.lastSeenAt.toISOString(),
  };
}

/**
 * Parses one serialized user record back, trusting the file the dev
 * commands themselves wrote (same trust as a workspace file).
 *
 * @param record - Serialized record.
 * @returns The in-memory record.
 */
function deserializeUser(record: SerializedUserRecord): UserRecord {
  return {
    ...record,
    disabledAt: record.disabledAt === null ? null : new Date(record.disabledAt),
    createdAt: new Date(record.createdAt),
  };
}

/**
 * Parses one serialized session record back.
 *
 * @param record - Serialized record.
 * @returns The in-memory record.
 */
function deserializeSession(record: SerializedSessionRecord): SessionRecord {
  return {
    ...record,
    createdAt: new Date(record.createdAt),
    expiresAt: new Date(record.expiresAt),
    lastSeenAt: new Date(record.lastSeenAt),
  };
}

/**
 * JSON-file account store for `cutroom serve --dev` and `cutroom user`:
 * one small file (default `<workspace>/.cutroom/accounts.json`, which
 * the repo gitignores) rewritten atomically on every mutation, so the
 * dev server and the user command share accounts across processes.
 * Development only: P9.02's PostgreSQL queries replace it in
 * production, and the file format is never a public surface.
 */
export class FileAccountStore implements AccountStore {
  /** Absolute path of the JSON account file. */
  readonly #filePath: string;

  /**
   * @param filePath - Path of the JSON account file to read and rewrite.
   */
  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  /**
   * Reads the whole store; a missing file reads as an empty store, so
   * the first `cutroom user add` needs no setup step.
   *
   * @returns Every user and session currently on disk.
   */
  async #readAll(): Promise<{ users: UserRecord[]; sessions: SessionRecord[] }> {
    let text: string;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      // Only a missing file means an empty store. Any other read failure
      // (permissions, a directory, I/O) must surface: treating it as empty
      // would let the next mutation replace accounts that still exist.
      if (filesystemErrorCode(error) === 'ENOENT') {
        return { users: [], sessions: [] };
      }
      throw error;
    }
    const shape = JSON.parse(text) as FileStoreShape;
    return {
      users: shape.users.map(deserializeUser),
      sessions: shape.sessions.map(deserializeSession),
    };
  }

  /**
   * Rewrites the whole file through a sibling temp file and a rename,
   * so an interrupted write never leaves a half-written store (C4).
   *
   * @param state - The full state to persist.
   */
  async #writeAll(state: { users: UserRecord[]; sessions: SessionRecord[] }): Promise<void> {
    const shape: FileStoreShape = {
      users: state.users.map(serializeUser),
      sessions: state.sessions.map(serializeSession),
    };
    await mkdir(dirname(this.#filePath), { recursive: true });
    const tempPath = `${this.#filePath}.tmp`;
    // 0600: the file holds password and session digests, so other local
    // users must not read it whatever the process umask allows.
    await writeFile(tempPath, `${JSON.stringify(shape, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    // The mode option applies only when the temp file is created; a retry
    // after a crash may find one left by an earlier run with a looser mode.
    await chmod(tempPath, 0o600);
    await rename(tempPath, this.#filePath);
  }

  /**
   * Creates one account and persists it.
   *
   * @param user - The record to store.
   * @returns The stored record.
   */
  async createUser(user: UserRecord): Promise<UserRecord> {
    const state = await this.#readAll();
    state.users.push(user);
    await this.#writeAll(state);
    return user;
  }

  /**
   * Finds one account by its unique sign-in name.
   *
   * @param name - Sign-in name to look up.
   * @returns The record, or undefined when no account has that name.
   */
  async findUserByName(name: string): Promise<UserRecord | undefined> {
    const state = await this.#readAll();
    return state.users.find((candidate) => candidate.name === name);
  }

  /**
   * Finds one account by id.
   *
   * @param id - Account id to look up.
   * @returns The record, or undefined when absent.
   */
  async findUserById(id: string): Promise<UserRecord | undefined> {
    const state = await this.#readAll();
    return state.users.find((candidate) => candidate.id === id);
  }

  /**
   * Lists every account, in creation order.
   *
   * @returns Every stored account.
   */
  async listUsers(): Promise<UserRecord[]> {
    const state = await this.#readAll();
    return state.users;
  }

  /**
   * Replaces one account's password hash and persists it.
   *
   * @param userId - Account to update.
   * @param passwordHash - The new argon2id PHC string.
   */
  async setPasswordHash(userId: string, passwordHash: string): Promise<void> {
    const state = await this.#readAll();
    state.users = state.users.map((candidate) =>
      candidate.id === userId ? { ...candidate, passwordHash } : candidate,
    );
    await this.#writeAll(state);
  }

  /**
   * Sets or clears one account's disabled stamp and persists it.
   *
   * @param userId - Account to update.
   * @param disabledAt - Stamp to set, or null to re-enable.
   */
  async setUserDisabledAt(userId: string, disabledAt: Date | null): Promise<void> {
    const state = await this.#readAll();
    state.users = state.users.map((candidate) =>
      candidate.id === userId ? { ...candidate, disabledAt } : candidate,
    );
    await this.#writeAll(state);
  }

  /**
   * Stores one session and persists it.
   *
   * @param session - The record to store.
   * @returns The stored record.
   */
  async createSession(session: SessionRecord): Promise<SessionRecord> {
    const state = await this.#readAll();
    state.sessions.push(session);
    await this.#writeAll(state);
    return session;
  }

  /**
   * Finds one session by the SHA-256 hex of its token.
   *
   * @param tokenHash - Token digest to look up.
   * @returns The record, or undefined when absent.
   */
  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | undefined> {
    const state = await this.#readAll();
    return state.sessions.find((candidate) => candidate.id === tokenHash);
  }

  /**
   * Refreshes one session's last-seen stamp and persists it.
   *
   * @param tokenHash - Token digest of the session.
   * @param lastSeenAt - Stamp to record.
   */
  async touchSession(tokenHash: string, lastSeenAt: Date): Promise<void> {
    const state = await this.#readAll();
    state.sessions = state.sessions.map((candidate) =>
      candidate.id === tokenHash ? { ...candidate, lastSeenAt } : candidate,
    );
    await this.#writeAll(state);
  }

  /**
   * Deletes one session and persists the removal.
   *
   * @param tokenHash - Token digest of the session to delete.
   */
  async deleteSession(tokenHash: string): Promise<void> {
    const state = await this.#readAll();
    state.sessions = state.sessions.filter((candidate) => candidate.id !== tokenHash);
    await this.#writeAll(state);
  }

  /**
   * Deletes every session one account owns and persists the removal.
   *
   * @param userId - Account whose sessions are deleted.
   */
  async deleteSessionsForUser(userId: string): Promise<void> {
    const state = await this.#readAll();
    state.sessions = state.sessions.filter((candidate) => candidate.userId !== userId);
    await this.#writeAll(state);
  }
}
