import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { BENCH_DATA_CODE, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { BenchFixturesFileSchema, loadYaml, loadYamlWithSchema } from '@cutroom/schema';
import type { BenchFixturesFile } from '@cutroom/schema';

/**
 * Bench fixtures file loading (task P8.02): the fixtures root
 * resolution and the validated `bench/fixtures.yaml` reader the
 * bench command starts from.
 */

/**
 * Resolves the fixtures root: an explicit option, then
 * `CUTROOM_FIXTURES`, then the default recorded in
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
  if (env.CUTROOM_FIXTURES !== undefined && env.CUTROOM_FIXTURES !== '') {
    return resolve(env.CUTROOM_FIXTURES);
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
          hint: 'Run cutroom bench from a Cutroom checkout that has bench/fixtures.yaml.',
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
