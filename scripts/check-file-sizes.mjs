#!/usr/bin/env node
/**
 * CI source-file line limit guard (D-49 / P15.02, C17, C18):
 * fails when any TypeScript source file under `packages/.../src/`
 * exceeds {@link MAX_SOURCE_LINES} lines.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_SOURCE_LINES = 1000;

/**
 * Recursively collects `.ts` and `.tsx` files under `dir`.
 *
 * @param {string} dir - Directory to walk.
 * @returns {string[]} Absolute file paths.
 */
function collectTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') {
        continue;
      }
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Finds every `src` directory inside `packages/` (including nested package roots like `packages/graphics/runtime/src`).
 *
 * @param {string} repoRoot - Repository root path.
 * @returns {string[]} Absolute `src` directories.
 */
function findPackageSrcDirs(repoRoot) {
  const packagesDir = join(repoRoot, 'packages');
  const srcDirs = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'test' ||
        entry.name === 'coverage'
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.name === 'src') {
        srcDirs.push(full);
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(packagesDir, 0);
  return srcDirs.sort();
}

/**
 * Checks all TypeScript source files under `packages/.../src/` against `maxLines`.
 *
 * @param {string} repoRoot - Repository root path.
 * @param {number} [maxLines=MAX_SOURCE_LINES] - Maximum allowed line count.
 * @returns {{ checked: number, violations: Array<{ file: string, lines: number }> }}
 */
export function checkSourceFileSizes(repoRoot, maxLines = MAX_SOURCE_LINES) {
  const srcDirs = findPackageSrcDirs(repoRoot);
  const violations = [];
  let checked = 0;
  for (const srcDir of srcDirs) {
    for (const file of collectTsFiles(srcDir)) {
      checked += 1;
      const content = readFileSync(file, 'utf8');
      const lines =
        content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
      if (lines > maxLines) {
        violations.push({ file: relative(repoRoot, file), lines });
      }
    }
  }
  violations.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
  return { checked, violations };
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === resolve(fileURLToPath(import.meta.url))) {
  const cliRoot = process.argv[2];
  const cliLimit = process.argv[3] === undefined ? MAX_SOURCE_LINES : Number(process.argv[3]);
  const repoRoot =
    cliRoot !== undefined
      ? resolve(cliRoot)
      : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { checked, violations } = checkSourceFileSizes(repoRoot, cliLimit);
  if (violations.length > 0) {
    for (const item of violations) {
      console.error(
        `file size check failed: ${item.file} has ${String(item.lines)} lines (limit ${String(cliLimit)})`,
      );
    }
    process.exitCode = 1;
  } else {
    console.log(
      `file size check passed (${String(checked)} source files, limit ${String(cliLimit)} lines)`,
    );
  }
}
