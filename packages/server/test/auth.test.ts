import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AuthService,
  FileAccountStore,
  InMemoryAccountStore,
  hashPassword,
  verifyPassword,
} from '../src/index.js';

/** Temp directories this file created, removed after each test. */
const tempDirs: string[] = [];

/** Creates one temp directory and tracks it for cleanup. */
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cutroom-auth-'));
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

describe('FileAccountStore (cutroom serve --dev and cutroom user)', () => {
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
});
