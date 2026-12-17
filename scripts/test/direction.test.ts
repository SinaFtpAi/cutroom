import { readdirSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import type { Linter } from 'eslint';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
 * Cutwright package, while `core` may import `schema`.
 */
describe('package dependency direction', () => {
  it('forbids @cutwright/schema from importing @cutwright/core', async () => {
    const messages = await lintFixtureAs('schema-imports-core.ts', 'schema');
    const ruleIds = messages.map((message) => message.ruleId ?? '(no rule)').join(', ');
    expect(
      messages.some((message) => message.ruleId === 'no-restricted-imports'),
      `expected a no-restricted-imports finding, got rule ids: ${ruleIds}`,
    ).toBe(true);
  }, 60_000);

  it('allows @cutwright/core to import @cutwright/schema', async () => {
    const messages = await lintFixtureAs('core-imports-schema.ts', 'core');
    const restrictedImportMessages = messages.filter(
      (message) => message.ruleId === 'no-restricted-imports',
    );
    expect(
      restrictedImportMessages,
      'expected no no-restricted-imports findings for core importing schema',
    ).toEqual([]);
  }, 60_000);

  it('forbids a deep relative escape from @cutwright/schema to @cutwright/core', async () => {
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

  it('forbids @cutwright/schema from importing @cutwright/core in a .tsx file', async () => {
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

/** Importer and imported package pairs the direction rule must allow. */
const ALLOWED_PAIRS: [string, string][] = [
  ['db', 'schema'],
  ['db', 'core'],
  ['extension-api', 'core'],
  ['agents', 'nodes'],
  ['agents', 'extension-api'],
  ['learn', 'agents'],
  ['server', 'learn'],
  ['server', 'db'],
  ['cli', 'server'],
  ['mcp', 'server'],
  ['app', 'schema'],
];

/** Importer and imported package pairs the direction rule must forbid. */
const FORBIDDEN_PAIRS: [string, string][] = [
  ['db', 'media'],
  ['db', 'graphics'],
  ['extension-api', 'nodes'],
  ['extension-api', 'db'],
  ['agents', 'server'],
  ['agents', 'learn'],
  ['learn', 'server'],
  ['server', 'cli'],
  ['nodes', 'agents'],
  ['app', 'core'],
  ['app', 'server'],
  ['cli', 'app'],
  ['server', 'app'],
];

/**
 * Every workspace package directory. A package added without a tier in
 * `eslint.config.js` gets no direction rule at all, so this list is read
 * from disk, not from the config. Each must refuse a top-tier import:
 * `cli` and `mcp` share the top tier, so each refuses the other, and
 * every other package refuses `cli`.
 */
const COVERAGE_PAIRS: [string, string][] = readdirSync(join(repoRoot, 'packages'), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .map((packageName) => [packageName, packageName === 'cli' ? 'mcp' : 'cli']);

/**
 * Path of the one-import probe for an importer and imported pair.
 *
 * @param importerPackage - Package directory the probe is written to.
 * @param importedPackage - Package directory the probe imports.
 * @returns Absolute probe path under the importer's `src/` folder.
 */
function probePath(importerPackage: string, importedPackage: string): string {
  return join(
    repoRoot,
    'packages',
    importerPackage,
    'src',
    `direction-probe-${String(process.pid)}-${importedPackage}.ts`,
  );
}

/**
 * Factory package direction (`plan/architecture.md` section 2, P9.01):
 * `db` and `extension-api` sit beside `media`; `agents` <- `learn` <-
 * `server` <- (`cli`, `mcp`) above `nodes`; `app` imports only `schema`
 * and nothing imports `app`.
 *
 * The probes are generated rather than committed fixtures because each
 * pair needs only one import line. All of them are written first and
 * linted in one ESLint call, because each ESLint instance builds its own
 * TypeScript program and many separate runs load the machine enough to
 * slow other suites in the parallel root run. The probes are removed
 * afterwards, even when linting throws.
 */
describe('factory package dependency direction', () => {
  const messagesByProbe = new Map<string, Linter.LintMessage[]>();
  const probePaths = [
    ...new Set(
      [...ALLOWED_PAIRS, ...FORBIDDEN_PAIRS, ...COVERAGE_PAIRS].map(([importer, imported]) =>
        probePath(importer, imported),
      ),
    ),
  ];

  beforeAll(async () => {
    for (const [importer, imported] of [...ALLOWED_PAIRS, ...FORBIDDEN_PAIRS, ...COVERAGE_PAIRS]) {
      const probeSource = [
        `import { packageName } from '@cutwright/${imported}';`,
        '',
        '/** Direction probe; removed after linting. */',
        'export const probePackageName: string = packageName;',
        '',
      ].join('\n');
      await writeFile(probePath(importer, imported), probeSource, 'utf8');
    }
    const eslint = new ESLint({ cwd: repoRoot });
    for (const lintResult of await eslint.lintFiles(probePaths)) {
      messagesByProbe.set(
        lintResult.filePath,
        lintResult.messages.filter((message) => message.ruleId === 'no-restricted-imports'),
      );
    }
  }, 180_000);

  afterAll(async () => {
    await Promise.all(probePaths.map((path) => rm(path, { force: true })));
  });

  /**
   * The `no-restricted-imports` messages of one linted probe.
   *
   * @param importer - Package directory the probe was written to.
   * @param imported - Package directory the probe imports.
   * @returns The messages; fails when the probe was not linted.
   */
  function restrictedImportMessages(importer: string, imported: string): Linter.LintMessage[] {
    const messages = messagesByProbe.get(probePath(importer, imported));
    if (messages === undefined) {
      throw new Error(`probe ${importer} -> ${imported} was not linted`);
    }
    return messages;
  }

  it.each(ALLOWED_PAIRS)('allows @cutwright/%s to import @cutwright/%s', (importer, imported) => {
    expect(restrictedImportMessages(importer, imported)).toEqual([]);
  });

  it.each(COVERAGE_PAIRS)(
    'gives @cutwright/%s a direction rule (refuses @cutwright/%s)',
    (importer, imported) => {
      expect(
        restrictedImportMessages(importer, imported).length,
        `packages/${importer} has no tier in eslint.config.js`,
      ).toBeGreaterThan(0);
    },
  );

  it.each(FORBIDDEN_PAIRS)(
    'forbids @cutwright/%s from importing @cutwright/%s',
    (importer, imported) => {
      const messages = restrictedImportMessages(importer, imported);
      expect(messages.length, 'expected a no-restricted-imports finding').toBeGreaterThan(0);
      expect(messages[0]?.message).toContain('plan/architecture.md section 2');
    },
  );
});
