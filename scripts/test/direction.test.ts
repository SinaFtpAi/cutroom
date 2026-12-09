import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import type { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/** Directory holding the committed lint fixtures for this suite. */
const fixturesDirectory = join(repoRoot, 'scripts', 'test', 'fixtures');

/**
 * Copies a fixture to an explicit path under a package and lints the copy.
 *
 * Why copy instead of linting the fixture in place: the package direction
 * rules are keyed by the importing file path, so the linted file must really
 * live under `packages/<package>/src/` for the schema rule to apply. The
 * copy is always removed afterwards, even when linting throws.
 *
 * @param fixtureFileName - File name inside `scripts/test/fixtures/`.
 * @param destinationRelativePath - Destination path relative to the repo
 * root, for example `packages/schema/src/a/b/probe.ts` (deep relative
 * escape) or `packages/schema/src/probe.tsx` (`.tsx` glob).
 * @returns Every lint message reported for the copied fixture.
 */
async function lintFixtureAt(
  fixtureFileName: string,
  destinationRelativePath: string,
): Promise<Linter.LintMessage[]> {
  const fixtureSource = await readFile(join(fixturesDirectory, fixtureFileName), 'utf8');
  const temporaryFixturePath = join(repoRoot, destinationRelativePath);
  const temporaryDirectory = dirname(temporaryFixturePath);
  await mkdir(temporaryDirectory, { recursive: true });
  try {
    await writeFile(temporaryFixturePath, fixtureSource, 'utf8');
    const eslint = new ESLint({ cwd: repoRoot });
    const lintResults = await eslint.lintFiles([temporaryFixturePath]);
    return lintResults.flatMap((lintResult) => lintResult.messages);
  } finally {
    await rm(temporaryFixturePath, { force: true });
    // Remove directories created for nested probe paths (for example
    // `src/a/b/`); removing a directory that still holds real files (for
    // example `src/` itself) fails and is ignored.
    await rmdir(temporaryDirectory).catch(() => undefined);
    await rmdir(dirname(temporaryDirectory)).catch(() => undefined);
  }
}

/**
 * Copies a fixture under a package `src/` directory and lints the copy.
 *
 * @param fixtureFileName - File name inside `scripts/test/fixtures/`.
 * @param packageName - Package directory name under `packages/`.
 * @returns Every lint message reported for the copied fixture.
 */
function lintFixtureAs(
  fixtureFileName: string,
  packageName: string,
): Promise<Linter.LintMessage[]> {
  return lintFixtureAt(
    fixtureFileName,
    join('packages', packageName, 'src', `direction-fixture-${String(process.pid)}.ts`),
  );
}

/**
 * Package dependency direction (`plan/architecture.md` section 2):
 * `schema` sits at the bottom of the stack, so it may import no other
 * Cutroom package, while `core` may import `schema`.
 */
describe('package dependency direction', () => {
  it('forbids @cutroom/schema from importing @cutroom/core', async () => {
    const messages = await lintFixtureAs('schema-imports-core.ts', 'schema');
    const ruleIds = messages.map((message) => message.ruleId ?? '(no rule)').join(', ');
    expect(
      messages.some((message) => message.ruleId === 'no-restricted-imports'),
      `expected a no-restricted-imports finding, got rule ids: ${ruleIds}`,
    ).toBe(true);
  }, 60_000);

  it('allows @cutroom/core to import @cutroom/schema', async () => {
    const messages = await lintFixtureAs('core-imports-schema.ts', 'core');
    const restrictedImportMessages = messages.filter(
      (message) => message.ruleId === 'no-restricted-imports',
    );
    expect(
      restrictedImportMessages,
      'expected no no-restricted-imports findings for core importing schema',
    ).toEqual([]);
  }, 60_000);

  it('forbids a deep relative escape from @cutroom/schema to @cutroom/core', async () => {
    const messages = await lintFixtureAt(
      'schema-deep-imports-core.ts',
      join('packages', 'schema', 'src', 'a', 'b', 'probe.ts'),
    );
    const ruleIds = messages.map((message) => message.ruleId ?? '(no rule)').join(', ');
    expect(
      messages.some((message) => message.ruleId === 'no-restricted-imports'),
      `expected a no-restricted-imports finding, got rule ids: ${ruleIds}`,
    ).toBe(true);
  }, 60_000);

  it('forbids @cutroom/schema from importing @cutroom/core in a .tsx file', async () => {
    const messages = await lintFixtureAt(
      'schema-imports-core.ts',
      join('packages', 'schema', 'src', 'probe.tsx'),
    );
    const ruleIds = messages.map((message) => message.ruleId ?? '(no rule)').join(', ');
    expect(
      messages.some((message) => message.ruleId === 'no-restricted-imports'),
      `expected a no-restricted-imports finding, got rule ids: ${ruleIds}`,
    ).toBe(true);
    expect(
      messages.filter((message) => message.ruleId === null),
      'expected no parser crash for the .tsx file (no findings without a rule id)',
    ).toEqual([]);
  }, 60_000);
});
