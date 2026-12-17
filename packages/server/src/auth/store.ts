import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from '@cutwright/core';
import { ProjectRoleSchema } from '@cutwright/schema';
import type { ProjectRole } from '@cutwright/schema';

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

/** Finding code for creating an account whose name is taken. */
export const USER_EXISTS_CODE = 'CR-E9508';

/** Finding code for an accounts file that cannot be read or fails validation. */
export const ACCOUNT_STORE_CORRUPT_CODE = 'CR-E9510';

/** Finding code for an accounts-file lock a live holder never releases. */
export const ACCOUNT_STORE_LOCK_TIMEOUT_CODE = 'CR-E9511';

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
function accountsFileError(filePath: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(ACCOUNT_STORE_CORRUPT_CODE, {
    message: `The accounts file at ${filePath} ${detail}.`,
    hint: `Fix or remove the accounts file at ${filePath}, then recreate accounts with cutwright user add.`,
    data: { filePath },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Builds the error a lock-acquisition timeout surfaces as, naming both
 * the lock file (what is stuck) and the accounts file it guards, so
 * the HTTP layer shows this finding instead of a generic internal
 * error with the lock detail discarded.
 *
 * @param lockPath - Path of the lock file that was never released.
 * @param filePath - Path of the accounts file the lock guards.
 * @returns The error to throw at the store boundary.
 */
function accountsLockTimeoutError(lockPath: string, filePath: string): CutwrightError {
  return new CutwrightError(
    finding(ACCOUNT_STORE_LOCK_TIMEOUT_CODE, {
      message: `Timed out waiting for the accounts file lock at ${lockPath} for the accounts file at ${filePath}; another process may be stuck.`,
      hint: `Stop the process holding the lock at ${lockPath}, or remove that lock file if the process is gone, then run again. The accounts file is ${filePath}.`,
      data: { filePath, lockPath },
    }),
  );
}

/**
 * Builds the duplicate-name error both stores refuse a creation with.
 * The service pre-check is only a fast path: password hashing awaits
 * between it and the store insert (and a second process never sees the
 * first one's pre-check at all), so the stores re-check the name where
 * they can do so atomically and throw this same finding.
 *
 * @param name - Sign-in name that is already taken.
 * @returns The error to throw at the store boundary.
 */
function userExistsError(name: string): CutwrightError {
  return new CutwrightError(
    finding(USER_EXISTS_CODE, {
      message: `User ${name} already exists.`,
      data: { name },
    }),
  );
}

/**
 * Identity and owner of one accounts-file lock file at one instant.
 * Device, inode and mtime name the exact file (a replacement at the
 * same path gets a new inode), and the pid plus token name its owner,
 * so a snapshot taken now can be re-verified unchanged before the
 * file at that path is unlinked.
 */
interface LockFileSnapshot {
  /** Device id of the lock file. */
  dev: number;
  /** Inode number of the lock file. */
  ino: number;
  /** Last modification time of the lock file, in milliseconds. */
  mtimeMs: number;
  /** Owner pid, or undefined when the body has no usable pid line. */
  pid: number | undefined;
  /** Owner token (second body line), or undefined for a legacy pid-only body. */
  token: string | undefined;
}

/**
 * One held accounts-file lock: the open handle, its unique owner
 * token, and the snapshot of the lock file this process created, so
 * release can prove the path still names this exact file.
 */
interface HeldFileLock {
  /** Open lock file handle, held until release. */
  handle: FileHandle;
  /** Unique owner token written as the lock body's second line. */
  token: string;
  /** Snapshot of the lock file as created by this acquisition. */
  snapshot: LockFileSnapshot;
}

/**
 * Parses a lock file body (`pid` line, then owner-token line).
 *
 * @param body - Lock file content.
 * @returns The owner pid and token, each undefined when absent or unusable.
 */
function parseLockBody(body: string): { pid: number | undefined; token: string | undefined } {
  const lines = body.split('\n');
  const parsedPid = Number.parseInt(lines[0] ?? '', 10);
  const token = lines[1]?.trim();
  return {
    pid: Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : undefined,
    token: token === undefined || token === '' ? undefined : token,
  };
}

/**
 * Whether two lock snapshots name the exact same file and owner.
 *
 * @param first - Snapshot taken first.
 * @param second - Snapshot taken second.
 * @returns True when device, inode, mtime, pid and token all match.
 */
function sameLockSnapshot(first: LockFileSnapshot, second: LockFileSnapshot): boolean {
  return (
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.mtimeMs === second.mtimeMs &&
    first.pid === second.pid &&
    first.token === second.token
  );
}

/**
 * Whether a pid currently belongs to a live process. `EPERM` means the
 * process exists but this user may not signal it, so it counts as
 * alive; only `ESRCH` proves the process is gone.
 *
 * @param pid - Process id to probe, without signalling it.
 * @returns True when the process exists (or its state is unknown).
 */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return filesystemErrorCode(error) !== 'ESRCH';
  }
}

/**
 * Whether the lock a snapshot describes may be taken over. A snapshot
 * naming a live pid is never stale, however old its mtime is: the
 * holder may just be slow, or resumed after a pause, and stealing its
 * lock would let two writers mutate the accounts file at once. Only a
 * dead pid is stale at once; a body with no usable pid (a holder that
 * died between creating the file and writing it) is stale only once
 * it is far older than any single mutation can take.
 *
 * @param snapshot - Lock file snapshot to judge.
 * @returns True when the lock may be taken over.
 */
function lockSnapshotIsStale(snapshot: LockFileSnapshot): boolean {
  if (snapshot.pid === undefined) {
    return Date.now() - snapshot.mtimeMs > 30_000;
  }
  if (snapshot.pid === process.pid || processIsAlive(snapshot.pid)) {
    return false;
  }
  return true;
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
 * `cutwright serve --dev` plus `cutwright user`.
 */
export interface AccountStore {
  /**
   * Creates one account and returns the stored record. Implementations
   * refuse a duplicate sign-in name atomically, at the moment of the
   * insert, rather than trusting a caller's earlier check.
   *
   * @throws {CutwrightError} `CR-E9508` when the name is taken.
   */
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
   * Creates one account, replacing nothing. The name check and the
   * insert run in one synchronous block, before any promise settles,
   * so parallel creations cannot both pass; a duplicate name instead
   * returns a rejected promise, as this interface promises.
   *
   * @param user - The record to store.
   * @returns The stored record, or a rejection for a duplicate name.
   * @throws {CutwrightError} `CR-E9508` when another account has the name.
   */
  createUser(user: UserRecord): Promise<UserRecord> {
    for (const storedUser of this.#usersById.values()) {
      if (storedUser.name === user.name) {
        return Promise.reject(userExistsError(user.name));
      }
    }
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
 * JSON-file account store for `cutwright serve --dev` and `cutwright user`:
 * one small file (default `<workspace>/.cutwright/accounts.json`, which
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
   * the first `cutwright user add` needs no setup step.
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
   * Snapshots the lock file at `lockPath`: identity (device, inode,
   * mtime) bracketed around the body read, plus the owner pid and
   * token in the body. The bracketing stats matter: without them a
   * file replaced between the stat and the read would pair one
   * file's identity with another file's owner. Returns null when the
   * lock is missing, unreadable, or changed under the read; callers
   * treat null as "not provably stale, retry" rather than unlinking.
   *
   * @param lockPath - Path of the lock file to inspect.
   * @returns The snapshot, or null when it cannot be taken cleanly.
   */
  async #inspectLockFile(lockPath: string): Promise<LockFileSnapshot | null> {
    try {
      const before = await stat(lockPath);
      const body = await readFile(lockPath, 'utf8');
      const after = await stat(lockPath);
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.mtimeMs !== after.mtimeMs
      ) {
        return null;
      }
      const { pid, token } = parseLockBody(body);
      return { dev: before.dev, ino: before.ino, mtimeMs: before.mtimeMs, pid, token };
    } catch {
      return null;
    }
  }

  /**
   * Unlinks the lock file only when a fresh inspection, taken
   * immediately before the unlink, still shows the exact snapshot the
   * caller captured. Two waiters racing one dead holder, or a holder
   * resuming after its lock was taken over, must never delete the
   * successor's live lock by path alone.
   *
   * @param lockPath - Path of the lock file to unlink.
   * @param expected - Snapshot taken when the lock was judged stale (take-over) or acquired (release).
   */
  async #unlinkLockIfUnchanged(lockPath: string, expected: LockFileSnapshot): Promise<void> {
    const current = await this.#inspectLockFile(lockPath);
    if (current === null || !sameLockSnapshot(current, expected)) {
      return;
    }
    await unlink(lockPath).catch(() => undefined);
  }

  /**
   * Takes the cross-process lock for this accounts file by creating
   * `${filePath}.lock` exclusively, retrying while another process
   * holds it. This covers `cutwright serve` running beside a separate
   * `cutwright user` process, which the in-process queue cannot see.
   * A lock from a dead holder is taken over only after the snapshot
   * that proved it dead is re-verified unchanged just before the
   * unlink, and the fresh lock is verified to still name this
   * process's file before it is handed out.
   *
   * @returns The held lock, to release after the mutation.
   */
  async #acquireFileLock(): Promise<HeldFileLock> {
    const lockPath = `${this.#filePath}.lock`;
    await mkdir(dirname(this.#filePath), { recursive: true });
    // About ten seconds of retries at 15 ms: far longer than one
    // mutation takes, short enough to fail loudly on a stuck holder.
    for (let attempt = 0; attempt < 700; attempt += 1) {
      let handle: FileHandle;
      try {
        handle = await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if (filesystemErrorCode(error) !== 'EEXIST') {
          throw error;
        }
        const snapshot = await this.#inspectLockFile(lockPath);
        if (snapshot !== null && lockSnapshotIsStale(snapshot)) {
          await this.#unlinkLockIfUnchanged(lockPath, snapshot);
          continue;
        }
        await delay(15);
        continue;
      }
      const token = randomUUID();
      // Identity of the file this attempt just created, captured before
      // the body write so a failed write can still clean up by inode.
      let created: { dev: number; ino: number } | undefined;
      try {
        const opened = await handle.stat();
        created = { dev: opened.dev, ino: opened.ino };
        await handle.writeFile(`${String(process.pid)}\n${token}\n`, 'utf8');
        const info = await handle.stat();
        const held: HeldFileLock = {
          handle,
          token,
          snapshot: {
            dev: info.dev,
            ino: info.ino,
            mtimeMs: info.mtimeMs,
            pid: process.pid,
            token,
          },
        };
        const current = await this.#inspectLockFile(lockPath);
        if (current !== null && sameLockSnapshot(current, held.snapshot)) {
          return held;
        }
        // The path no longer names the file this attempt created (a
        // take-over raced us): close without unlinking, retry.
        await handle.close().catch(() => undefined);
        continue;
      } catch (error) {
        // Remove only the file this attempt created: an inode match
        // proves the path is still that file, whatever the failed
        // write left in its body.
        if (created !== undefined) {
          const current = await this.#inspectLockFile(lockPath);
          if (current !== null && current.dev === created.dev && current.ino === created.ino) {
            await unlink(lockPath).catch(() => undefined);
          }
        }
        await handle.close().catch(() => undefined);
        throw error;
      }
    }
    throw accountsLockTimeoutError(lockPath, this.#filePath);
  }

  /**
   * Releases the cross-process lock taken by {@link #acquireFileLock}.
   * The lock file is unlinked only when a fresh inspection still
   * shows this acquisition's exact file and owner token, so a holder
   * that outlived a take-over never deletes its successor's lock.
   *
   * @param held - The held lock to release.
   */
  async #releaseFileLock(held: HeldFileLock): Promise<void> {
    try {
      await this.#unlinkLockIfUnchanged(`${this.#filePath}.lock`, held.snapshot);
    } finally {
      await held.handle.close().catch(() => undefined);
    }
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
    let held: HeldFileLock | undefined;
    try {
      held = await this.#acquireFileLock();
      return await operation();
    } finally {
      if (held !== undefined) {
        await this.#releaseFileLock(held);
      }
      releaseQueue();
      if (FileAccountStore.#mutationQueues.get(key) === queued) {
        FileAccountStore.#mutationQueues.delete(key);
      }
    }
  }

  /**
   * Creates one account and persists it. The duplicate-name check runs
   * here, inside the mutation lock and after the read, because that is
   * the only point where a competing process's finished creation is
   * visible: a check before the lock could pass for two racing writers
   * whose inserts then both land.
   *
   * @param user - The record to store.
   * @returns The stored record.
   * @throws {CutwrightError} `CR-E9508` when another account has the name.
   */
  async createUser(user: UserRecord): Promise<UserRecord> {
    return this.#withMutationLock(async () => {
      const state = await this.#readAll();
      if (state.users.some((storedUser) => storedUser.name === user.name)) {
        throw userExistsError(user.name);
      }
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
