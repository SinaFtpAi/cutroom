import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import type { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/** Directory holding the committed lint fixtures for this suite. */
const fixturesDirectory = join(repoRoot, 'scripts', 'test', 'fixtures');

/**
 * Copies a fixture under a package `src/` directory and lints the copy.
 *
 * Why copy instead of linting the fixture in place: the package direction
 * rules are keyed by the importing file path, so the linted file must really
 * live under `packages/<package>/src/` for the schema rule to apply. The
 * copy is always removed afterwards, even when linting throws.
 *
 * @param fixtureFileName - File name inside `scripts/test/fixtures/`.
 * @param packageName - Package directory name under `packages/`.
 * @returns Every lint message reported for the copied fixture.
 */
async function lintFixtureAs(
  fixtureFileName: string,
  packageName: string,
): Promise<Linter.LintMessage[]> {
  const fixtureSource = await readFile(join(fixturesDirectory, fixtureFileName), 'utf8');
  const destinationDirectory = join(repoRoot, 'packages', packageName, 'src');
  const temporaryFixturePath = join(
    destinationDirectory,
    `direction-fixture-${String(process.pid)}.ts`,
  );
  try {
    await writeFile(temporaryFixturePath, fixtureSource, 'utf8');
    const eslint = new ESLint({ cwd: repoRoot });
    const lintResults = await eslint.lintFiles([temporaryFixturePath]);
    return lintResults.flatMap((lintResult) => lintResult.messages);
  } finally {
    await rm(temporaryFixturePath, { force: true });
  }
}

/**
 * Package dependency direction (`plan/architecture.md` section 2):
 * `schema` sits at the bottom of the stack, so it may import no other
 * Cutroom package, while `core` may import `schema`.
 */
describe('package dependency direction', () => {
  it(
    'forbids @cutroom/schema from importing @cutroom/core',
    async () => {
      const messages = await lintFixtureAs('schema-imports-core.ts', 'schema');
      const ruleIds = messages.map((message) => message.ruleId ?? '(no rule)').join(', ');
      expect(
        messages.some((message) => message.ruleId === 'no-restricted-imports'),
        `expected a no-restricted-imports finding, got rule ids: ${ruleIds}`,
      ).toBe(true);
    },
    60_000,
  );

  it(
    'allows @cutroom/core to import @cutroom/schema',
    async () => {
      const messages = await lintFixtureAs('core-imports-schema.ts', 'core');
      const restrictedImportMessages = messages.filter(
        (message) => message.ruleId === 'no-restricted-imports',
      );
      expect(
        restrictedImportMessages,
        'expected no no-restricted-imports findings for core importing schema',
      ).toEqual([]);
    },
    60_000,
  );
});
