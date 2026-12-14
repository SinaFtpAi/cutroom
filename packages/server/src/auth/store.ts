import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { z } from 'zod';

import { CutroomError, finding } from '@cutroom/core';
import { ProjectRoleSchema } from '@cutroom/schema';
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

/** Finding code for an accounts file that cannot be read or fails validation. */
export const ACCOUNT_STORE_CORRUPT_CODE = 'CR-E9510';

/**
 * Builds the error every unreadable accounts file surfaces as, naming
 * the file in both message and hint so the operator knows which file
 * to fix instead of seeing a generic internal error.
 *
 * @param filePath - Path of the accounts file that failed.
 * @param detail - What failed, without a trailing period.
 * @param cause - The underlying parse, validation or read error.
 * @returns The error to throw at the store boundary.
 */
function accountsFileError(filePath: string, detail: string, cause?: unknown): CutroomError {
  const built = finding(ACCOUNT_STORE_CORRUPT_CODE, {
    message: `The accounts file at ${filePath} ${detail}.`,
    hint: `Fix or remove the accounts file at ${filePath}, then recreate accounts with cutroom user add.`,
    data: { filePath },
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Waits briefly before retrying the accounts-file lock.
 *
 * @param milliseconds - How long to wait.
 * @returns A promise that resolves after the wait.
 */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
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

/**
 * One stored date-time: an ISO 8601 string, as `Date.toISOString()`
 * writes it. Validated on read so a hand-edited or truncated file
 * fails with a named accounts-file error, not an Invalid Date that
 * poisons every later comparison.
 */
const StoredDateTimeSchema = z.iso.datetime({ offset: true });

/**
 * One serialized {@link UserRecord} as the dev account file holds it.
 * Strict on purpose: the whole file is rewritten on every mutation,
 * so an unknown key must refuse the read instead of being silently
 * dropped by the next write.
 */
const SerializedUserSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  displayName: z.string(),
  passwordHash: z.string(),
  role: ProjectRoleSchema,
  isAdmin: z.boolean(),
  disabledAt: StoredDateTimeSchema.nullable(),
  createdAt: StoredDateTimeSchema,
});

/** One serialized {@link SessionRecord} as the dev account file holds it. */
const SerializedSessionSchema = z.strictObject({
  id: z.string().min(1),
  userId: z.string().min(1),
  csrfTokenHash: z.string(),
  createdAt: StoredDateTimeSchema,
  expiresAt: StoredDateTimeSchema,
  lastSeenAt: StoredDateTimeSchema,
});

/** On-disk shape of the dev account file (dates as ISO strings). */
const FileStoreSchema = z.strictObject({
  users: z.array(SerializedUserSchema),
  sessions: z.array(SerializedSessionSchema),
});

/** One serialized {@link UserRecord}. */
type SerializedUserRecord = z.infer<typeof SerializedUserSchema>;

/** One serialized {@link SessionRecord}. */
type SerializedSessionRecord = z.infer<typeof SerializedSessionSchema>;

/** On-disk shape of the dev account file (dates as ISO strings). */
type FileStoreShape = z.infer<typeof FileStoreSchema>;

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
  /**
   * Mutation queues keyed by resolved accounts-file path, shared by
   * every store instance in this process: two instances (or a dev
   * server plus in-process user commands) serialize their
   * read-modify-write cycles instead of overwriting each other.
   */
  static readonly #mutationQueues = new Map<string, Promise<void>>();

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
      throw accountsFileError(this.#filePath, 'could not be read', error);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text) as unknown;
    } catch (error) {
      throw accountsFileError(this.#filePath, 'is not valid JSON', error);
    }
    // Validate before trusting any field: a missing array, a bad role
    // or an invalid date must name this file, not surface downstream
    // as a raw TypeError or a generic internal error.
    const parsed = FileStoreSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const details = parsed.error.issues
        .slice(0, 3)
        .map((issue) => [...issue.path.map(String), issue.message].join(' '))
        .join('; ');
      throw accountsFileError(this.#filePath, `has an invalid shape (${details})`, parsed.error);
    }
    const shape: FileStoreShape = parsed.data;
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
    // One temp name per write, never a shared sibling: concurrent
    // writers (now serialized, but a crash or a second process can
    // still race) must not rename each other's temp file away.
    const tempPath = `${this.#filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      // 0600: the file holds password and session digests, so other local
      // users must not read it whatever the process umask allows.
      await writeFile(tempPath, `${JSON.stringify(shape, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      // The mode option applies only when the temp file is created; be
      // explicit so a reused temp name can never keep a looser mode.
      await chmod(tempPath, 0o600);
      await rename(tempPath, this.#filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Whether the lock file at `lockPath` was left by a dead holder: its
   * owner process is gone, or it is far older than any single
   * mutation of this small file can take.
   *
   * @param lockPath - Path of the lock file to inspect.
   * @returns True when the lock may be taken over.
   */
  async #lockIsStale(lockPath: string): Promise<boolean> {
    try {
      const info = await stat(lockPath);
      if (Date.now() - info.mtimeMs > 30_000) {
        return true;
      }
      const owner = await readFile(lockPath, 'utf8');
      const pid = Number.parseInt(owner.split('\n')[0] ?? '', 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (filesystemErrorCode(error) === 'ESRCH') {
            return true;
          }
        }
      }
      return false;
    } catch {
      // The lock vanished (or cannot be read) under us: not stale, the
      // retry loop will simply try to create it again.
      return false;
    }
  }

  /**
   * Takes the cross-process lock for this accounts file by creating
   * `${filePath}.lock` exclusively, retrying while another process
   * holds it. This covers `cutroom serve` running beside a separate
   * `cutroom user` process, which the in-process queue cannot see.
   *
   * @returns The open lock file handle, to release after the mutation.
   */
  async #acquireFileLock(): Promise<FileHandle> {
    const lockPath = `${this.#filePath}.lock`;
    await mkdir(dirname(this.#filePath), { recursive: true });
    // About ten seconds of retries at 15 ms: far longer than one
    // mutation takes, short enough to fail loudly on a stuck holder.
    for (let attempt = 0; attempt < 700; attempt += 1) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(`${String(process.pid)}\n`, 'utf8');
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
          throw error;
        }
        return handle;
      } catch (error) {
        if (filesystemErrorCode(error) !== 'EEXIST') {
          throw error;
        }
        if (await this.#lockIsStale(lockPath)) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
        await delay(15);
      }
    }
    throw new Error(
      `Timed out waiting for the accounts file lock at ${lockPath} (for ${this.#filePath}); another process may be stuck.`,
    );
  }

  /**
   * Releases the cross-process lock taken by {@link #acquireFileLock}.
   *
   * @param handle - The open lock file handle.
   */
  async #releaseFileLock(handle: FileHandle): Promise<void> {
    await handle.close().catch(() => undefined);
    await unlink(`${this.#filePath}.lock`).catch(() => undefined);
  }

  /**
   * Runs one read-modify-write mutation under both locks: first the
   * in-process queue for this file path (shared across instances),
   * then the cross-process lock file. Every mutation goes through
   * here so concurrent requests, including the session touch on
   * every authenticated request, cannot lose each other's writes.
   *
   * @param operation - The read-modify-write cycle to run locked.
   * @returns Whatever the operation returns.
   */
  async #withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const key = resolve(this.#filePath);
    const previous = FileAccountStore.#mutationQueues.get(key) ?? Promise.resolve();
    let releaseQueue: () => void = () => undefined;
    const current = new Promise<void>((resolveCurrent) => {
      releaseQueue = resolveCurrent;
    });
    const queued = previous.then(
      () => current,
      () => current,
    );
    FileAccountStore.#mutationQueues.set(key, queued);
    await previous.catch(() => undefined);
    let handle: FileHandle | undefined;
    try {
      handle = await this.#acquireFileLock();
      return await operation();
    } finally {
      if (handle !== undefined) {
        await this.#releaseFileLock(handle);
      }
      releaseQueue();
      if (FileAccountStore.#mutationQueues.get(key) === queued) {
        FileAccountStore.#mutationQueues.delete(key);
      }
    }
  }

  /**
   * Creates one account and persists it.
   *
   * @param user - The record to store.
   * @returns The stored record.
   */
  async createUser(user: UserRecord): Promise<UserRecord> {
    return this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.users.push(user);
      await this.#writeAll(state);
      return user;
    });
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
    await this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.users = state.users.map((candidate) =>
        candidate.id === userId ? { ...candidate, passwordHash } : candidate,
      );
      await this.#writeAll(state);
    });
  }

  /**
   * Sets or clears one account's disabled stamp and persists it.
   *
   * @param userId - Account to update.
   * @param disabledAt - Stamp to set, or null to re-enable.
   */
  async setUserDisabledAt(userId: string, disabledAt: Date | null): Promise<void> {
    await this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.users = state.users.map((candidate) =>
        candidate.id === userId ? { ...candidate, disabledAt } : candidate,
      );
      await this.#writeAll(state);
    });
  }

  /**
   * Stores one session and persists it.
   *
   * @param session - The record to store.
   * @returns The stored record.
   */
  async createSession(session: SessionRecord): Promise<SessionRecord> {
    return this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.sessions.push(session);
      await this.#writeAll(state);
      return session;
    });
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
    await this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.sessions = state.sessions.map((candidate) =>
        candidate.id === tokenHash ? { ...candidate, lastSeenAt } : candidate,
      );
      await this.#writeAll(state);
    });
  }

  /**
   * Deletes one session and persists the removal.
   *
   * @param tokenHash - Token digest of the session to delete.
   */
  async deleteSession(tokenHash: string): Promise<void> {
    await this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.sessions = state.sessions.filter((candidate) => candidate.id !== tokenHash);
      await this.#writeAll(state);
    });
  }

  /**
   * Deletes every session one account owns and persists the removal.
   *
   * @param userId - Account whose sessions are deleted.
   */
  async deleteSessionsForUser(userId: string): Promise<void> {
    await this.#withMutationLock(async () => {
      const state = await this.#readAll();
      state.sessions = state.sessions.filter((candidate) => candidate.userId !== userId);
      await this.#writeAll(state);
    });
  }
}
