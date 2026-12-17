#!/usr/bin/env node
/**
 * Playbook shape checker (task P11.14, feature F-82).
 *
 * Runs the format importer's playbook shape check against a folder
 * tree — the repository `demo/` by default — and fails when any
 * playbook breaks the shape: rules grouped under one heading per
 * station on the format's line, every rule citing `(source: ...)`, and
 * a rubric section per station in `rubric.md` or the playbook `rubric`
 * section. Errors block the check, so `demo/` must report zero findings.
 *
 * Usage: node scripts/test-playbooks.mjs [--dir <path>]
 *
 * The checker logic lives in `packages/server/src/import/sources.ts`
 * so `cutwright import --formats` and CI judge one shape. This script
 * re-executes itself once with `--experimental-transform-types` and
 * the same `.js` to `.ts` loader the `cutwright` binary registers (see
 * `packages/cli/bin/cutwright`), because workspace packages export
 * TypeScript source that plain Node cannot load directly.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Environment flag marking the re-executed checker child process. */
const CHILD_ENV = 'CUTWRIGHT_PLAYBOOK_SHAPE_CHILD';

/** Repository root, derived from this script's location (`scripts/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Re-executes this script as the checker child and exits with its code,
 * so the TypeScript importer can load under Node's transform types.
 */
function reexecAsChild() {
  const child = spawnSync(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit', env: { ...process.env, [CHILD_ENV]: '1' } },
  );
  process.exit(child.status ?? 1);
}

if (process.env[CHILD_ENV] !== '1') {
  reexecAsChild();
}

// The child registers the bin's specifier loader, then loads the one
// canonical importer: this script never re-implements the shape check.
const { register } = await import('node:module');
const LOADER_SOURCE = `
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();
    const tsPath = join(dirname(parentPath), specifier.slice(0, -3) + '.ts');
    if (existsSync(tsPath)) {
      return { url: pathToFileURL(tsPath).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`, import.meta.url);

/**
 * Reads the `--dir` value (or the first positional argument) from argv.
 *
 * @param argv - Command-line arguments after the script name.
 * @returns The folder to check; the repository `demo/` by default.
 */
function targetDirFromArgv(argv) {
  const flagIndex = argv.indexOf('--dir');
  if (flagIndex >= 0) {
    const value = argv[flagIndex + 1];
    return value === undefined ? resolve(repoRoot, 'demo') : resolve(value);
  }
  const positional = argv.find((arg) => !arg.startsWith('-'));
  return positional === undefined ? resolve(repoRoot, 'demo') : resolve(positional);
}

const targetDir = targetDirFromArgv(process.argv.slice(2));

try {
  const importerUrl = pathToFileURL(
    resolve(repoRoot, 'packages', 'server', 'src', 'import', 'formats.ts'),
  ).href;
  const { loadFormatSources } = await import(importerUrl);
  const { findings } = await loadFormatSources(targetDir);
  let errorCount = 0;
  let warningCount = 0;
  for (const item of findings) {
    const where =
      item.location?.file === undefined
        ? ''
        : `${item.location.file}${item.location.line === undefined ? '' : `:${item.location.line}`}: `;
    console.log(`${item.code} ${where}${item.message}`);
    if (item.severity === 'error') {
      errorCount += 1;
    } else if (item.severity === 'warning') {
      warningCount += 1;
    }
  }
  console.log(
    `playbook shape: ${String(errorCount)} errors, ${String(warningCount)} warnings in ${targetDir}`,
  );
  process.exit(errorCount > 0 ? 1 : 0);
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`playbook shape check failed to run in ${targetDir}: ${detail}`);
  process.exit(1);
}
