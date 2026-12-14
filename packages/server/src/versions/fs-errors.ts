/**
 * Reads the filesystem error code of a thrown value, when present.
 *
 * @param error - Caught error.
 * @returns Error code such as ENOENT, or undefined.
 */
export function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
