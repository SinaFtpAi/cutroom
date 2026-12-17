import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { CutwrightError } from '@cutwright/core';

import {
  AuthService,
  FileAccountStore,
  InMemoryAccountStore,
  hashPassword,
  verifyPassword,
} from '../src/index.js';
import type { SessionRecord, UserRecord } from '../src/index.js';

/** Temp directories this file created, removed after each test. */
const tempDirs: string[] = [];

/** Creates one temp directory and tracks it for cleanup. */
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cutwright-auth-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('password hashing (argon2id)', () => {
  it('hashes to an argon2id PHC string that verifies', async () => {
    const hash = await hashPassword('a-password-that-is-long-enough');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(hash).not.toContain('a-password-that-is-long-enough');
    await expect(verifyPassword(hash, 'a-password-that-is-long-enough')).resolves.toBe(true);
    await expect(verifyPassword(hash, 'a-different-password-entirely')).resolves.toBe(false);
  });

  it('salts every hash, so two hashes of one password differ', async () => {
    const first = await hashPassword('a-password-that-is-long-enough');
    const second = await hashPassword('a-password-that-is-long-enough');
    expect(first).not.toBe(second);
  });

  it('returns false for a malformed stored hash instead of throwing', async () => {
    await expect(verifyPassword('not-a-phc-string', 'whatever-password')).resolves.toBe(false);
    await expect(verifyPassword('', 'whatever-password')).resolves.toBe(false);
  });
});

describe('AuthService over an in-memory store', () => {
  it('creates a user, refuses a duplicate name, and lists public views', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    const user = await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'operator',
      isAdmin: false,
    });
    expect(user.name).toBe('nadia');
    expect(user.passwordHash.startsWith('$argon2id$')).toBe(true);
    await expect(
      service.createUser({
        name: 'nadia',
        displayName: 'Nadia Again',
        password: 'a-password-that-is-long-enough',
        role: 'viewer',
        isAdmin: false,
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9508' } });
    const listed = await service.listUsers();
    expect(listed).toEqual([
      {
        id: user.id,
        name: 'nadia',
        displayName: 'Nadia',
        role: 'operator',
        isAdmin: false,
        disabled: false,
      },
    ]);
    // The public view must never carry the hash.
    expect(JSON.stringify(listed)).not.toContain('argon2id');
  });

  it('lets one of ten parallel duplicate-name creations win over an in-memory store', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    // Hashing awaits between the service pre-check and the store insert,
    // so every call can pass the pre-check on an empty store. The store's
    // atomic duplicate-name refusal is the only thing leaving one account.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_unused, index) =>
        service.createUser({
          name: 'nadia',
          displayName: `Nadia ${String(index)}`,
          password: 'a-password-that-is-long-enough',
          role: 'viewer',
          isAdmin: false,
        }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const codes = results.map((result) =>
      result.status === 'rejected' && result.reason instanceof CutwrightError
        ? result.reason.finding.code
        : 'not-a-duplicate-name-failure',
    );
    expect(codes.filter((code) => code === 'CR-E9508')).toHaveLength(9);
    const listed = await service.listUsers();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe('nadia');
  });

  it('rejects parallel duplicate-name creations at the in-memory store', async () => {
    const store = new InMemoryAccountStore();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_unused, index) =>
        store.createUser({ ...makeUser(index), name: 'nadia' }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const codes = results.map((result) =>
      result.status === 'rejected' && result.reason instanceof CutwrightError
        ? result.reason.finding.code
        : 'not-a-duplicate-name-failure',
    );
    expect(codes.filter((code) => code === 'CR-E9508')).toHaveLength(9);
    expect(await store.listUsers()).toHaveLength(1);
  });

  it('changes a password and signs in with only the new one', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    const user = await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    await service.setPassword(user.id, 'a-brand-new-password-123456');
    await expect(
      service.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1'),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E9503' },
    });
    const session = await service.login('nadia', 'a-brand-new-password-123456', '127.0.0.1');
    expect(session.user.name).toBe('nadia');
    const authenticated = await service.authenticate(session.token);
    expect(authenticated?.user.id).toBe(user.id);
  });

  it('reports an unknown user id on password change as CR-E9507', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    await expect(
      service.setPassword('no-such-id', 'a-brand-new-password-123456'),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9507' } });
  });

  it('stores only the SHA-256 of a session token, never the token', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    const session = await service.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');
    expect(session.token.length).toBeGreaterThanOrEqual(32);
    const record = await service.store.findSessionByTokenHash(await sha256Hex(session.token));
    expect(record).toBeDefined();
    expect(JSON.stringify(record)).not.toContain(session.token);
  });

  it('limits parallel wrong-password sign-ins to the lockout budget', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    // Fire all attempts before any can finish verifying, so a lockout
    // checked only after the first await would let every attempt through.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        service.login('nadia', 'a-wrong-password-entirely', '127.0.0.1'),
      ),
    );
    const codes = results.map((result) =>
      result.status === 'rejected' && result.reason instanceof CutwrightError
        ? result.reason.finding.code
        : 'not-a-login-failure',
    );
    const failed = codes.filter((code) => code === 'CR-E9503').length;
    const rateLimited = codes.filter((code) => code === 'CR-E9504').length;
    expect(failed).toBeLessThanOrEqual(5);
    expect(rateLimited).toBe(10 - failed);
    expect(rateLimited).toBeGreaterThanOrEqual(5);
  });

  it('gives every login a distinct token and CSRF secret', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    const first = await service.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');
    const second = await service.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');
    expect(first.token).not.toBe(second.token);
    expect(first.csrfToken).not.toBe(second.csrfToken);
  });
});

/**
 * Computes the SHA-256 hex digest of one token, mirroring how sessions
 * are keyed at rest.
 *
 * @param value - The plaintext value to hash.
 * @returns The lowercase hex digest.
 */
async function sha256Hex(value: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(value).digest('hex');
}

describe('FileAccountStore (cutwright serve --dev and cutwright user)', () => {
  it('persists users across instances without the plaintext password', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const first = new AuthService(new FileAccountStore(filePath));
    await first.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'approver',
      isAdmin: false,
    });
    const onDisk = readFileSync(filePath, 'utf8');
    expect(onDisk).toContain('$argon2id$');
    expect(onDisk).not.toContain('a-password-that-is-long-enough');

    const second = new AuthService(new FileAccountStore(filePath));
    const session = await second.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');
    expect(session.user.role).toBe('approver');
  });

  it('persists sessions, so a restarted dev server keeps its sign-ins', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const first = new AuthService(new FileAccountStore(filePath));
    await first.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    const session = await first.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');

    const second = new AuthService(new FileAccountStore(filePath));
    const authenticated = await second.authenticate(session.token);
    expect(authenticated?.user.name).toBe('nadia');

    await second.logout(session.token);
    const third = new AuthService(new FileAccountStore(filePath));
    await expect(third.authenticate(session.token)).resolves.toBeUndefined();
  });

  it('keeps the credential file readable by its owner only', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const service = new AuthService(new FileAccountStore(filePath));
    await service.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    // The file holds password and session digests, so other local users
    // must not read it even when the process umask is permissive.
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('fails on an account path it cannot read instead of treating it as empty', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    mkdirSync(filePath);
    // A silent empty store here would let the next write replace accounts
    // that exist but are temporarily unreadable.
    await expect(new FileAccountStore(filePath).listUsers()).rejects.toThrow();
  });

  it('names the accounts file when its JSON is corrupt', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    writeFileSync(filePath, '{not json', 'utf8');
    await expectAccountsFileError(() => new FileAccountStore(filePath).listUsers(), filePath);
  });

  it('names the accounts file when the users and sessions arrays are missing', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    writeFileSync(filePath, '{}\n', 'utf8');
    await expectAccountsFileError(() => new FileAccountStore(filePath).listUsers(), filePath);
  });

  it('names the accounts file when a stored date or role is invalid', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const badDate = join(tempDir(), 'bad-date.json');
    writeFileSync(
      badDate,
      JSON.stringify({
        users: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'nadia',
            displayName: 'Nadia',
            passwordHash: '$argon2id$unused-in-this-test',
            role: 'viewer',
            isAdmin: false,
            disabledAt: null,
            createdAt: 'not-a-date',
          },
        ],
        sessions: [],
      }),
      'utf8',
    );
    await expectAccountsFileError(() => new FileAccountStore(badDate).listUsers(), badDate);

    const badRole = join(tempDir(), 'bad-role.json');
    writeFileSync(
      badRole,
      JSON.stringify({
        users: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'nadia',
            displayName: 'Nadia',
            passwordHash: '$argon2id$unused-in-this-test',
            role: 'superuser',
            isAdmin: false,
            disabledAt: null,
            createdAt: '2026-12-14T00:00:00.000Z',
          },
        ],
        sessions: [],
      }),
      'utf8',
    );
    await expectAccountsFileError(() => new FileAccountStore(badRole).listUsers(), badRole);
    // The first temp file must stay untouched by the second case.
    expect(existsSync(filePath)).toBe(false);
  });

  it('keeps every concurrent user and session across two store instances', async () => {
    const directory = tempDir();
    const filePath = join(directory, 'accounts.json');
    const first = new FileAccountStore(filePath);
    const second = new FileAccountStore(filePath);
    const users = Array.from({ length: 20 }, (_unused, index) => makeUser(index));
    await Promise.all(
      users.map((user, index) => (index % 2 === 0 ? first : second).createUser(user)),
    );
    const sessions = users.map((user, index) => makeSession(index, user.id));
    await Promise.all(
      sessions.map((session, index) => (index % 2 === 0 ? second : first).createSession(session)),
    );
    // authenticate() touches a session on every request, so concurrent
    // touches must not lose the rename or overwrite each other.
    await Promise.all(
      sessions.map((session, index) =>
        (index % 2 === 0 ? first : second).touchSession(
          session.id,
          new Date('2026-12-14T01:00:00.000Z'),
        ),
      ),
    );

    const reread = new FileAccountStore(filePath);
    const storedUsers = await reread.listUsers();
    expect(storedUsers.map((user) => user.name).sort()).toEqual(
      users.map((user) => user.name).sort(),
    );
    for (const session of sessions) {
      const stored = await reread.findSessionByTokenHash(session.id);
      expect(stored?.userId, session.id).toBe(session.userId);
      expect(stored?.lastSeenAt.toISOString()).toBe('2026-12-14T01:00:00.000Z');
    }
    // No lock or temp file may survive a completed mutation.
    expect(readdirSync(directory)).toEqual(['accounts.json']);
  });

  it('stores one user when two file instances race on a duplicate name', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const first = new FileAccountStore(filePath);
    const second = new FileAccountStore(filePath);
    // Two store instances share one file, so neither the service pre-check
    // nor any single instance can see the other's in-flight creation. The
    // duplicate-name refusal inside the mutation lock must leave one user.
    const racers = Array.from({ length: 10 }, (_unused, index) => ({
      ...makeUser(index),
      name: 'nadia',
    }));
    const results = await Promise.allSettled(
      racers.map((user, index) => (index % 2 === 0 ? first : second).createUser(user)),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const codes = results.map((result) =>
      result.status === 'rejected' && result.reason instanceof CutwrightError
        ? result.reason.finding.code
        : 'not-a-duplicate-name-failure',
    );
    expect(codes.filter((code) => code === 'CR-E9508')).toHaveLength(9);
    const winner = results.find(
      (result): result is PromiseFulfilledResult<UserRecord> => result.status === 'fulfilled',
    );
    const storedUsers = await new FileAccountStore(filePath).listUsers();
    expect(storedUsers).toHaveLength(1);
    expect(storedUsers[0]?.name).toBe('nadia');
    expect(storedUsers[0]?.id).toBe(winner?.value.id);
  });

  it('keeps sessions valid under concurrent authenticate calls', async () => {
    const filePath = join(tempDir(), 'accounts.json');
    const first = new AuthService(new FileAccountStore(filePath));
    await first.createUser({
      name: 'nadia',
      displayName: 'Nadia',
      password: 'a-password-that-is-long-enough',
      role: 'viewer',
      isAdmin: false,
    });
    const session = await first.login('nadia', 'a-password-that-is-long-enough', '127.0.0.1');
    const second = new AuthService(new FileAccountStore(filePath));
    const authenticated = await Promise.all(
      Array.from({ length: 12 }, (_unused, index) =>
        (index % 2 === 0 ? first : second).authenticate(session.token),
      ),
    );
    for (const result of authenticated) {
      expect(result?.user.name).toBe('nadia');
    }
    await expect(second.authenticate(session.token)).resolves.toMatchObject({
      user: { name: 'nadia' },
    });
  });

  it('takes over a lock left behind by a dead process', async () => {
    const directory = tempDir();
    const filePath = join(directory, 'accounts.json');
    // A holder that already exited: its lock file must not block the
    // next writer forever (the serve-plus-user cross-process case).
    const child = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    expect(child.pid).toBeDefined();
    writeFileSync(`${filePath}.lock`, `${String(child.pid)}\n`, 'utf8');

    const store = new FileAccountStore(filePath);
    await store.createUser(makeUser(99));
    expect(await store.listUsers()).toHaveLength(1);
    expect(readdirSync(directory)).toEqual(['accounts.json']);
  });

  it('times out as a named finding on a live lock, however old its mtime is', async () => {
    const directory = tempDir();
    const filePath = join(directory, 'accounts.json');
    const lockPath = `${filePath}.lock`;
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      expect(holder.pid).toBeDefined();
      const lockBody = `${String(holder.pid)}\nheld-by-live-process\n`;
      writeFileSync(lockPath, lockBody, 'utf8');
      // Age alone must never make a live holder stale: a resumed holder
      // whose lock was stolen mid-mutation would lose the other
      // writer's update. The wait must time out as this finding instead.
      const longAgo = new Date(Date.now() - 120_000);
      utimesSync(lockPath, longAgo, longAgo);

      let caught: unknown;
      try {
        await new FileAccountStore(filePath).createUser(makeUser(100));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CutwrightError);
      if (caught instanceof CutwrightError) {
        expect(caught.finding.code).toBe('CR-E9511');
        expect(caught.finding.message).toContain(lockPath);
        expect(caught.finding.message).toContain(filePath);
        expect(caught.finding.hint).toContain(lockPath);
        expect(caught.finding.hint).toContain(filePath);
        expect(caught.finding.data).toEqual({ filePath, lockPath });
      }
      // The live holder's lock and the missing accounts file stay put.
      expect(readFileSync(lockPath, 'utf8')).toBe(lockBody);
      expect(existsSync(filePath)).toBe(false);
    } finally {
      holder.kill('SIGKILL');
    }
  }, 30_000);

  it('keeps every write when two processes race to take over a dead lock', async () => {
    const directory = tempDir();
    const filePath = join(directory, 'accounts.json');
    const scriptPath = writeLockWriterScript(tempDir());
    // A holder that already exited, in the new pid-plus-token body:
    // both spawned writers must contend for the take-over, and only
    // one may hold the lock at a time or updates are lost.
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    expect(dead.pid).toBeDefined();
    writeFileSync(`${filePath}.lock`, `${String(dead.pid)}\ndead-holder-token\n`, 'utf8');

    const count = 12;
    const [alpha, beta] = await Promise.all([
      runLockWriter(scriptPath, filePath, 'alpha', count),
      runLockWriter(scriptPath, filePath, 'beta', count),
    ]);
    for (const run of [alpha, beta]) {
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain('done');
      expect(run.stderr).toBe('');
    }

    const names = (await new FileAccountStore(filePath).listUsers())
      .map((user) => user.name)
      .sort();
    const expected = [
      ...Array.from({ length: count }, (_unused, index) => `alpha-${String(index)}`),
      ...Array.from({ length: count }, (_unused, index) => `beta-${String(index)}`),
    ].sort();
    expect(names).toEqual(expected);
    // No lock, writer script or temp file may survive in the data dir.
    expect(readdirSync(directory)).toEqual(['accounts.json']);
  }, 60_000);
});

/**
 * Builds one stored user record for direct FileAccountStore tests.
 *
 * @param index - Distinguishes the record id and sign-in name.
 * @returns The user record to store.
 */
function makeUser(index: number): UserRecord {
  return {
    id: randomUUID(),
    name: `user-${String(index)}`,
    displayName: `User ${String(index)}`,
    passwordHash: '$argon2id$unused-in-this-test',
    role: 'viewer',
    isAdmin: false,
    disabledAt: null,
    createdAt: new Date('2026-12-14T00:00:00.000Z'),
  };
}

/**
 * Builds one stored session record for direct FileAccountStore tests.
 *
 * @param index - Distinguishes the session id.
 * @param userId - Owning account id.
 * @returns The session record to store.
 */
function makeSession(index: number, userId: string): SessionRecord {
  const stamp = new Date('2026-12-14T00:00:00.000Z');
  return {
    id: `session-${String(index)}-${randomUUID()}`,
    userId,
    csrfTokenHash: `csrf-${String(index)}`,
    createdAt: stamp,
    expiresAt: new Date('2026-12-21T00:00:00.000Z'),
    lastSeenAt: stamp,
  };
}

/**
 * Asserts that one store read fails as a corrupt-accounts finding
 * naming the file, instead of a raw parse error.
 *
 * @param run - The read to run against the corrupt file.
 * @param filePath - The corrupt accounts file path.
 */
async function expectAccountsFileError(
  run: () => Promise<unknown>,
  filePath: string,
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  if (caught instanceof CutwrightError) {
    expect(caught.finding.code).toBe('CR-E9510');
    expect(caught.finding.message).toContain(filePath);
    expect(caught.finding.hint).toContain(filePath);
  }
}

/**
 * Writes the spawned lock-writer child script into `directory`. The
 * child mirrors the loader of `packages/cli/bin/cutwright` (Node 22
 * cannot resolve the `.js` specifiers in workspace TypeScript sources
 * to their `.ts` twins), then imports the file store directly and
 * creates sequentially numbered users, so two children exercise the
 * cross-process lock exactly as two `cutwright user` processes would.
 *
 * @param directory - Directory to write the child script into.
 * @returns The absolute path of the written script.
 */
function writeLockWriterScript(directory: string): string {
  const storePath = join(dirname(fileURLToPath(import.meta.url)), '../src/auth/store.ts');
  const loaderSource = [
    "import { existsSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    'export async function resolve(specifier, context, nextResolve) {',
    "  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {",
    '    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();',
    "    const tsPath = join(dirname(parentPath), specifier.slice(0, -3) + '.ts');",
    '    if (existsSync(tsPath)) {',
    '      return { url: pathToFileURL(tsPath).href, shortCircuit: true };',
    '    }',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  const lines = [
    "import { register } from 'node:module';",
    "import { randomUUID } from 'node:crypto';",
    `const LOADER_SOURCE = ${JSON.stringify(loaderSource)};`,
    'register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`, import.meta.url);',
    'const [filePath, prefix, countText] = process.argv.slice(2);',
    'const count = Number(countText);',
    `const { FileAccountStore } = await import(${JSON.stringify(pathToFileURL(storePath).href)});`,
    'const store = new FileAccountStore(filePath);',
    'for (let index = 0; index < count; index += 1) {',
    '  await store.createUser({',
    '    id: randomUUID(),',
    '    name: `${prefix}-${String(index)}`,',
    '    displayName: `${prefix} ${String(index)}`,',
    "    passwordHash: '$argon2id$unused-in-this-test',",
    "    role: 'viewer',",
    '    isAdmin: false,',
    '    disabledAt: null,',
    "    createdAt: new Date('2026-12-14T00:00:00.000Z'),",
    '  });',
    '}',
    "process.stdout.write('done\\n');",
  ];
  const scriptPath = join(directory, 'lock-writer.mjs');
  writeFileSync(scriptPath, `${lines.join('\n')}\n`, 'utf8');
  return scriptPath;
}

/**
 * Runs one spawned lock-writer child to completion.
 *
 * @param scriptPath - Child script written by {@link writeLockWriterScript}.
 * @param filePath - Accounts file both writers contend for.
 * @param prefix - Name prefix distinguishing this writer's users.
 * @param count - How many users the writer creates.
 * @returns The child's exit code and captured output streams.
 */
function runLockWriter(
  scriptPath: string,
  filePath: string,
  prefix: string,
  count: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        scriptPath,
        filePath,
        prefix,
        String(count),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (code: number | null) => {
      resolveRun({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}
