import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { BENCH_DATA_CODE, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { BenchFixturesFileSchema, loadYaml, loadYamlWithSchema } from '@cutwright/schema';
import type { BenchFixturesFile } from '@cutwright/schema';
import { z } from 'zod';

/**
 * Bench fixtures file loading (task P8.02): the fixtures root
 * resolution and the validated `bench/fixtures.yaml` reader the
 * bench command starts from.
 */

/**
 * Resolves the fixtures root: an explicit option, then
 * `CUTWRIGHT_FIXTURES`, then the default recorded in
 * `fixtures.manifest.yaml` at the repo root.
 *
 * @param repoRoot - Repo root holding the manifest.
 * @param env - Environment read by name only.
 * @param explicitRoot - Caller-provided root, when given.
 * @returns The fixtures root path, or undefined when unknown.
 */
export async function resolveFixturesRoot(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  explicitRoot?: string,
): Promise<string | undefined> {
  if (explicitRoot !== undefined) {
    return resolve(explicitRoot);
  }
  if (env.CUTWRIGHT_FIXTURES !== undefined && env.CUTWRIGHT_FIXTURES !== '') {
    return resolve(env.CUTWRIGHT_FIXTURES);
  }
  try {
    const manifestText = await readFile(join(repoRoot, 'fixtures.manifest.yaml'), 'utf8');
    const loaded = loadYaml(manifestText, { file: 'fixtures.manifest.yaml', env });
    if (
      typeof loaded.data === 'object' &&
      loaded.data !== null &&
      'fixtures_root_default' in loaded.data &&
      typeof (loaded.data as { fixtures_root_default?: unknown }).fixtures_root_default === 'string'
    ) {
      return resolve((loaded.data as { fixtures_root_default: string }).fixtures_root_default);
    }
  } catch {
    // A missing manifest leaves the root unknown; fixtures record why.
  }
  return undefined;
}

/**
 * One recorded file of a manifest fixture: the fixtures-root-relative
 * path the bench resolver joins onto the fixtures root. The manifest
 * is maintainer configuration outside the bench schemas, so it is
 * read loosely here and only the lists the resolver needs are kept.
 */
const ManifestFileEntrySchema = z.looseObject({
  path: z.string().min(1),
});

/**
 * The footage and transcript lists of one manifest fixture entry.
 */
const ManifestFixtureEntrySchema = z.looseObject({
  footage: z.array(ManifestFileEntrySchema).optional(),
  transcripts: z.array(ManifestFileEntrySchema).optional(),
});

/**
 * The part of `fixtures.manifest.yaml` the bench resolver reads:
 * fixture id to its recorded footage and transcript paths.
 */
const BenchManifestSchema = z.looseObject({
  fixtures: z.record(z.string(), ManifestFixtureEntrySchema),
});

/**
 * The recorded files of one manifest fixture: fixtures-root-relative
 * footage and transcript paths in manifest order.
 */
export interface ManifestFixtureFiles {
  /** Footage paths under the fixtures root. */
  footage: string[];
  /** Transcript paths under the fixtures root. */
  transcripts: string[];
}

/**
 * Loads the recorded footage and transcript paths of one fixture
 * from `fixtures.manifest.yaml` at the repo root, so a bench fixture
 * can name its media by file name (task P14.08) while the private
 * paths stay in the maintainer's manifest only.
 *
 * @param repoRoot - Repo root holding the manifest.
 * @param env - Environment for YAML expansion checks.
 * @param fixtureId - Manifest fixture id, such as RW-1.
 * @returns The recorded files, or undefined when the manifest or the
 *   fixture entry cannot be read.
 */
export async function loadManifestFixtureFiles(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  fixtureId: string,
): Promise<ManifestFixtureFiles | undefined> {
  let manifestText: string;
  try {
    manifestText = await readFile(join(repoRoot, 'fixtures.manifest.yaml'), 'utf8');
  } catch {
    return undefined;
  }
  const loaded = loadYaml(manifestText, { file: 'fixtures.manifest.yaml', env });
  const parsed = BenchManifestSchema.safeParse(loaded.data);
  if (!parsed.success) {
    return undefined;
  }
  const entry = parsed.data.fixtures[fixtureId];
  if (entry === undefined) {
    return undefined;
  }
  return {
    footage: (entry.footage ?? []).map((file) => file.path),
    transcripts: (entry.transcripts ?? []).map((file) => file.path),
  };
}

/**
 * Loads and validates `bench/fixtures.yaml` at the repo root.
 *
 * @param repoRoot - Repo root holding the bench folder.
 * @param env - Environment for YAML expansion checks.
 * @returns The parsed fixtures file, or the findings that stop it.
 */
export async function loadBenchFixturesFile(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ fixturesFile?: BenchFixturesFile; findings: Finding[] }> {
  let fixturesText: string;
  try {
    fixturesText = await readFile(join(repoRoot, 'bench', 'fixtures.yaml'), 'utf8');
  } catch {
    return {
      findings: [
        finding(BENCH_DATA_CODE, {
          message: 'Could not read bench/fixtures.yaml.',
          hint: 'Run cutwright bench from a Cutwright checkout that has bench/fixtures.yaml.',
          location: { file: 'bench/fixtures.yaml' },
        }),
      ],
    };
  }
  const loaded = loadYamlWithSchema(fixturesText, BenchFixturesFileSchema, {
    file: 'bench/fixtures.yaml',
    env,
  });
  if (!loaded.ok) {
    return {
      findings: loaded.findings.map((item) =>
        finding(BENCH_DATA_CODE, {
          message: item.message,
          hint: item.hint,
          location: {
            ...(item.location.file === undefined ? {} : { file: item.location.file }),
            line: item.location.line,
            column: item.location.column,
            ...(item.location.keyPath === undefined ? {} : { keyPath: item.location.keyPath }),
          },
        }),
      ),
    };
  }
  return { fixturesFile: loaded.data, findings: [] };
}
