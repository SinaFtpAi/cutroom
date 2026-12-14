import { hash, verify } from '@node-rs/argon2';

/**
 * Password hashing for local accounts (P9.03, `plan/architecture.md`
 * section 11): argon2id PHC strings, as the stack table prescribes
 * (`@node-rs/argon2`). The library default algorithm is argon2id (its
 * `Algorithm` is an ambient const enum this codebase's
 * `verbatimModuleSyntax` cannot reference), and its cost defaults
 * target the current OWASP second recommendation (m=19456 KiB, t=2,
 * p=1); both stay library defaults so a pin bump moves them once.
 * A unit test pins the `$argon2id$` prefix so a default change fails.
 *
 * @param password - The plaintext password; never logged or stored.
 * @returns The PHC string to persist in `users.password_hash`.
 */
export async function hashPassword(password: string): Promise<string> {
  return hash(password);
}

/**
 * Checks one plaintext password against a stored PHC string.
 *
 * A malformed stored value (an empty string, a hash from a future
 * scheme) answers false instead of throwing, so a corrupt row behaves
 * like a wrong password at the sign-in boundary.
 *
 * @param storedHash - The stored PHC string.
 * @param password - The plaintext password offered at sign-in.
 * @returns True only when the password matches the stored hash.
 */
export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  if (storedHash === '') {
    return false;
  }
  try {
    return await verify(storedHash, password);
  } catch {
    return false;
  }
}
