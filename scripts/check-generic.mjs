/**
 * Genericity check for task P14.08 part a (constitution C17).
 *
 * Cutwright must stay generic and publishable: nothing outside `plan/`
 * names the maintainer's company, people, hosts or private paths. The
 * banned list itself therefore lives outside this repository, in the
 * plain text file named by the `CUTWRIGHT_BANNED_FILE` environment
 * variable on the build machine and in CI. One entry per line: a plain
 * line is a literal banned string matched case-insensitively on word
 * edges (so `name` matches `name/reel` but not inside `isNamed`), a
 * line starting with `re:` is a regular expression (also
 * case-insensitive, for private path shapes), blank lines and lines
 * starting with `#` are ignored.
 *
 * Without `CUTWRIGHT_BANNED_FILE` the check reports SKIP and exits 0: it
 * never reports PASS on an absent list, because that would claim a
 * proof nobody ran. A named list that cannot be read, holds no
 * patterns, or holds an invalid regex fails the check instead of
 * silently skipping. Findings print only `file:line` and the pattern
 * index (`banned-pattern-N`), never the matched term, so the banned
 * list cannot leak into CI logs through this script.
 *
 * Excluded paths mirror the places C17 allows the maintainer's context:
 * everything under `plan/`, every `fixtures.manifest.yaml` (the
 * real-footage manifest), and every `*.real.test.ts` file (the
 * maintainer's real-footage suite). Blob selection reuses the modes of
 * `scripts/scan-secrets.mjs`: the git index by default locally, the
 * target commit under CI or with `--commit <ref>`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseCommitListing, parseStagedListing, selectScanMode } from './scan-secrets.mjs';

/** Largest git output buffer any scan command may return, in bytes. */
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/**
 * Normalizes a repository-relative path for exclusion checks: forward
 * slashes only, no leading `./`.
 *
 * @param filePath - Path to normalize (any separator style).
 * @returns The normalized path.
 */
function normalizePath(filePath) {
  const slashed = String(filePath).replace(/\\/g, '/');
  return slashed.startsWith('./') ? slashed.slice(2) : slashed;
}

/**
 * Decides whether a path sits in a place constitution C17 excludes from
 * the generic check: `plan/**`, any `fixtures.manifest.yaml`, any
 * `*.real.test.ts` or `test_*_real.py` file of the maintainer's real-footage suite, and the
 * maintainer fixture manifest tool with its test (the suite's config).
 * Those are the only files allowed to name the maintainer's fixtures.
 *
 * @param filePath - Repository-relative path to classify.
 * @returns True when the path is excluded from the check.
 */
export function isExcludedPath(filePath) {
  const normalized = normalizePath(filePath);
  const baseName = normalized.split('/').pop() ?? '';
  return (
    normalized.startsWith('plan/') ||
    baseName === 'fixtures.manifest.yaml' ||
    normalized.endsWith('.real.test.ts') ||
    (normalized.includes('/tests/') && baseName.endsWith('_real.py')) ||
    normalized === 'scripts/fixtures.mjs' ||
    normalized === 'scripts/test/fixtures.test.ts'
  );
}

/**
 * Escapes a literal banned string for use inside a RegExp source.
 *
 * @param literal - The plain text to escape.
 * @returns The escaped source text.
 */
function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses banned-list text into matchable entries. Each entry keeps its
 * 1-based pattern index (counted over entries only, in file order) so
 * findings can name the pattern without ever printing its text. An
 * invalid `re:` pattern yields an error carrying only its file line
 * number; the pattern text is deliberately discarded.
 *
 * @param text - Banned list content (one entry per line).
 * @returns Entries in file order, plus one error per invalid regex.
 */
export function parseBannedList(text) {
  const entries = [];
  const errors = [];
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const patternIndex = entries.length + 1;
    if (trimmed.startsWith('re:')) {
      let regex;
      try {
        regex = new RegExp(trimmed.slice(3), 'i');
      } catch {
        // The pattern text must never reach a log, so only the line
        // number is reported; the maintainer fixes the line in place.
        errors.push({ lineNumber: index + 1, reason: 'invalid-regex' });
        continue;
      }
      entries.push({ patternIndex, kind: 'regex', regex });
    } else {
      // Plain words match on edge boundaries so a banned name cannot
      // flag a longer innocent identifier that contains it; a literal
      // starting or ending in punctuation (a path) keeps its shape.
      const leading = /^[\p{L}\p{N}_]/u.test(trimmed) ? '(?<![\\p{L}\\p{N}_])' : '';
      const trailing = /[\p{L}\p{N}_]$/u.test(trimmed) ? '(?![\\p{L}\\p{N}_])' : '';
      entries.push({
        patternIndex,
        kind: 'literal',
        regex: new RegExp(`${leading}${escapeRegExp(trimmed)}${trailing}`, 'iu'),
      });
    }
  }
  return { entries, errors };
}

/**
 * Scans one file path against every banned pattern. A path hit carries
 * line number 0, which the CLI prints without a line suffix. Excluded
 * paths never produce findings.
 *
 * @param filePath - Repository-relative path to check.
 * @param entries - Parsed banned-list entries from {@link parseBannedList}.
 * @returns One finding per matching pattern, in pattern order.
 */
export function scanPath(filePath, entries) {
  if (isExcludedPath(filePath)) {
    return [];
  }
  const findings = [];
  for (const entry of entries) {
    if (entry.regex.test(filePath)) {
      findings.push({ filePath, lineNumber: 0, patternIndex: entry.patternIndex });
    }
  }
  return findings;
}

/**
 * Scans one text for banned patterns under one file path. Findings
 * carry only the file path, the 1-based line number and the pattern
 * index; the matched text is discarded so no caller can print a banned
 * term by accident. Excluded paths never produce findings.
 *
 * @param text - The text to scan.
 * @param filePath - Repository-relative path the text came from.
 * @param entries - Parsed banned-list entries from {@link parseBannedList}.
 * @returns Findings in line order, then pattern order within a line.
 */
export function scanText(text, filePath, entries) {
  if (isExcludedPath(filePath)) {
    return [];
  }
  const findings = [];
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const entry of entries) {
      if (entry.regex.test(line)) {
        findings.push({ filePath, lineNumber: index + 1, patternIndex: entry.patternIndex });
      }
    }
  }
  return findings;
}

/**
 * Reads the banned-list path from the environment, treating an unset,
 * empty or whitespace-only value as "no list named". The value itself
 * is a machine-local path and callers must never print it.
 *
 * @param env - Environment to read `CUTWRIGHT_BANNED_FILE` from.
 * @returns The trimmed path, or undefined when unset.
 */
export function bannedListPathFromEnv(env) {
  const value = env?.CUTWRIGHT_BANNED_FILE;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Resolves the repository the caller is standing in (`git rev-parse
 * --show-toplevel` from the working directory), falling back to the
 * folder holding this script's parent when git cannot answer. Kept in
 * step with `scripts/scan-secrets.mjs`, which does not export its copy.
 *
 * @param workingDirectory - Directory to resolve from.
 * @returns The repository root.
 */
function repositoryRootFor(workingDirectory) {
  try {
    const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: workingDirectory,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    }).trim();
    if (topLevel !== '') {
      return topLevel;
    }
  } catch {
    // Fall through to the script's own checkout below.
  }
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/**
 * Runs one git listing command and returns its stdout as text.
 *
 * @param repoRoot - Repository to run git in.
 * @param args - Git arguments.
 * @returns The listing text.
 */
function gitListing(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
}

/**
 * Reads one blob by SHA from the object store.
 *
 * @param repoRoot - Repository to run git in.
 * @param blobSha - Blob object id from the index or tree listing.
 * @returns {Buffer} The blob bytes.
 */
function readBlob(repoRoot, blobSha) {
  return execFileSync('git', ['cat-file', 'blob', blobSha], {
    cwd: repoRoot,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
}

/**
 * CLI entry point. With no banned list named by `CUTWRIGHT_BANNED_FILE`
 * it prints SKIP and succeeds without scanning. Otherwise it scans
 * every blob of the chosen mode (git index by default, the target
 * commit under CI or with `--commit <ref>`), prints `file:line` plus
 * the pattern index per finding (never the matched term), and sets a
 * non-zero exit code on any finding, unreadable blob, unreadable or
 * empty banned list, or tool failure.
 *
 * @returns {void}
 */
function main() {
  const bannedListPath = bannedListPathFromEnv(process.env);
  if (bannedListPath === undefined) {
    console.log(
      'generic check SKIP: CUTWRIGHT_BANNED_FILE is not set, so the banned list ' +
        'outside the repo is unavailable; this is not a pass.',
    );
    return;
  }

  let listText;
  try {
    listText = readFileSync(bannedListPath, 'utf8');
  } catch {
    // The path is a machine-local location; name only the variable.
    console.error(
      'generic check failed: cannot read the banned list named by CUTWRIGHT_BANNED_FILE.',
    );
    process.exitCode = 1;
    return;
  }
  const { entries, errors } = parseBannedList(listText);
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(
        `generic check failed: banned list line ${error.lineNumber} is an invalid regex.`,
      );
    }
    process.exitCode = 1;
    return;
  }
  if (entries.length === 0) {
    console.error(
      'generic check failed: the banned list named by CUTWRIGHT_BANNED_FILE holds no patterns.',
    );
    process.exitCode = 1;
    return;
  }

  const repoRoot = repositoryRootFor(process.cwd());
  const mode = selectScanMode(process.argv.slice(2), process.env);
  if (mode.kind === 'error') {
    console.error(`generic check failed: ${mode.message}`);
    process.exitCode = 1;
    return;
  }

  let blobs;
  try {
    blobs =
      mode.kind === 'commit'
        ? parseCommitListing(gitListing(repoRoot, ['ls-tree', '-r', '-z', mode.ref]))
        : parseStagedListing(gitListing(repoRoot, ['ls-files', '-s', '-z']));
  } catch (error) {
    const sourceDescription =
      mode.kind === 'commit'
        ? `cannot list blobs of commit ${mode.ref}`
        : 'cannot list the git index';
    console.error(`generic check failed: ${sourceDescription} (${String(error)})`);
    process.exitCode = 1;
    return;
  }

  // A banned list accidentally placed inside the repo must not flag its
  // own contents; the list belongs outside, and this only avoids noise.
  const resolvedListPath = resolve(bannedListPath);
  const listInsideRepo = resolvedListPath.startsWith(`${repoRoot}${sep}`)
    ? normalizePath(relative(repoRoot, resolvedListPath))
    : undefined;

  const findings = [];
  const unreadable = [];
  for (const entry of blobs) {
    if (listInsideRepo !== undefined && entry.filePath === listInsideRepo) {
      continue;
    }
    findings.push(...scanPath(entry.filePath, entries));
    let buffer;
    try {
      buffer = readBlob(repoRoot, entry.blobSha);
    } catch {
      // An unreadable blob must fail the check: skipping it would let a
      // banned term hide behind a damaged or missing object.
      unreadable.push(entry);
      continue;
    }
    const contents = buffer.includes(0) ? '' : buffer.toString('utf8');
    findings.push(...scanText(contents, entry.filePath, entries));
  }

  for (const finding of findings) {
    if (finding.lineNumber === 0) {
      console.error(`${finding.filePath} banned-path-pattern-${finding.patternIndex}`);
    } else {
      console.error(
        `${finding.filePath}:${finding.lineNumber} banned-pattern-${finding.patternIndex}`,
      );
    }
  }
  for (const entry of unreadable) {
    console.error(`${entry.filePath}:1 cannot-read-blob`);
  }
  if (findings.length > 0 || unreadable.length > 0) {
    console.error(
      `generic check failed with ${findings.length} finding(s) and ${unreadable.length} unreadable blob(s); ` +
        'banned terms are never printed. Remove the term or move the file under plan/, or fix the banned list outside the repo.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `generic check passed (${blobs.length} tracked files, ${entries.length} banned patterns)`,
  );
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
