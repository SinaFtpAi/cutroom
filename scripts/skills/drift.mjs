#!/usr/bin/env node
/**
 * CI drift check for the generated skill references (task P11.20,
 * `plan/skills.md`). Recomputes every generated reference from the live
 * sources and fails when a committed file is stale, missing or unexpected, so
 * changing a schema key, finding, command, tool, block or HyperFrames pin
 * without regenerating fails CI.
 *
 * Usage: node scripts/skills/drift.mjs [--repo <dir>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listGeneratedFiles, renderGeneratedFiles } from './gen-references.mjs';

/** Repository root, derived from this script's location (`scripts/skills/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Compares the generated files in a repository with what the generator
 * produces right now.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {Promise<{ok: boolean, stale: string[], missing: string[], unexpected: string[]}>} Drift report.
 */
export async function checkDrift(targetRepoRoot) {
  const expected = await renderGeneratedFiles(targetRepoRoot);
  const actualPaths = listGeneratedFiles(targetRepoRoot);
  const stale = [];
  const missing = [];
  const unexpected = [];
  for (const [relativePath, content] of Object.entries(expected)) {
    const absolutePath = join(targetRepoRoot, relativePath);
    if (!existsSync(absolutePath)) {
      missing.push(relativePath);
    } else if (readFileSync(absolutePath, 'utf8') !== content) {
      stale.push(relativePath);
    }
  }
  for (const relativePath of actualPaths) {
    if (expected[relativePath] === undefined) {
      unexpected.push(relativePath);
    }
  }
  stale.sort();
  missing.sort();
  unexpected.sort();
  return {
    ok: stale.length === 0 && missing.length === 0 && unexpected.length === 0,
    stale,
    missing,
    unexpected,
  };
}

/**
 * CLI entry point: runs the drift check and prints the files that need
 * regeneration. Exits non-zero on any drift.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const args = process.argv.slice(2);
  let targetRepoRoot = repoRoot;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--repo') {
      const value = args[index + 1];
      if (value === undefined) {
        console.error('drift: --repo needs a folder');
        process.exitCode = 1;
        return;
      }
      targetRepoRoot = resolve(value);
      index += 1;
    } else if (args[index] !== '--check') {
      console.error(`drift: unknown argument ${args[index] ?? ''}`);
      process.exitCode = 1;
      return;
    }
  }
  try {
    const result = await checkDrift(targetRepoRoot);
    if (!result.ok) {
      console.error('skill references are out of date:');
      for (const path of result.stale) {
        console.error(`- stale: ${path}`);
      }
      for (const path of result.missing) {
        console.error(`- missing: ${path}`);
      }
      for (const path of result.unexpected) {
        console.error(`- unexpected: ${path}`);
      }
      console.error('Run `node scripts/skills/gen-references.mjs` to regenerate them.');
      process.exitCode = 1;
      return;
    }
    console.log('skill references are up to date');
  } catch (error) {
    console.error(
      `skill references drift check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  await main();
}
