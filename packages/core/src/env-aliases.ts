const LEGACY_PREFIX = 'CUTROOM_';
const CURRENT_PREFIX = 'CUTWRIGHT_';

const warnedKeys = new Set<string>();

/**
 * Copies legacy `CUTROOM_*` environment variables to their `CUTWRIGHT_*`
 * counterparts when the new name is unset, and prints a one-time deprecation
 * warning for each legacy key encountered.
 *
 * @param env - Environment dictionary to normalize in place.
 * @param writeWarning - Warning sink (defaults to `process.stderr.write`).
 * @returns List of legacy environment variable names that were aliased.
 */
export function applyDeprecatedEnvAliases(
  env: Record<string, string | undefined> = process.env,
  writeWarning: (message: string) => void = (message) => {
    process.stderr.write(message);
  },
): string[] {
  const aliased: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(LEGACY_PREFIX) || value === undefined) {
      continue;
    }
    const targetKey = `${CURRENT_PREFIX}${key.slice(LEGACY_PREFIX.length)}`;
    if (env[targetKey] === undefined) {
      env[targetKey] = value;
      aliased.push(key);
    }
    if (!warnedKeys.has(key)) {
      warnedKeys.add(key);
      writeWarning(`warning: ${key} is deprecated; use ${targetKey} instead.\n`);
    }
  }
  return aliased;
}

/**
 * Resets the one-time deprecation warning cache (for unit tests).
 */
export function resetDeprecatedEnvAliasWarnings(): void {
  warnedKeys.clear();
}
