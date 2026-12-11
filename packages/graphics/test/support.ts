import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs one test body inside a fresh temporary directory and removes the
 * directory afterwards, so fixtures never leak between tests. Shared by
 * every graphics test file so the setup lives in one place.
 *
 * @param body - Test body receiving the temporary directory.
 */
export async function withTempDir(
  body: (directory: string) => Promise<void> | void,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'cutroom-graphics-'));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
