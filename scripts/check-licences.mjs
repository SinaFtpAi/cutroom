/**
 * Licence check for task P0.07 (constitution C6, rulings R-04 and R-06).
 *
 * Run as a CLI it checks `pnpm licenses list --json` and, when a Python
 * workspace exists, `uv run pip-licenses --format=json` against
 * `scripts/licences.allow.json`. Any package whose name matches a banned
 * pattern (Remotion) fails regardless of licence, and every other licence
 * expression must be allowed: an `OR` expression passes when at least one
 * branch is allowed, an `AND` (or `;`-separated) expression passes only when
 * every branch is allowed. Exits 0 on pass and 1 with per-package findings.
 *
 * The exported checkers are pure: they take already-parsed tool output and
 * an allowlist value, so unit tests can feed fake GPL or `@remotion/*`
 * entries without running pnpm or uv.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Banned package patterns applied when the allowlist does not name any. */
const DEFAULT_BANNED_PACKAGE_PATTERNS = ['^remotion$', '^@remotion/'];

/**
 * Normalise a licence name for comparison: trim, collapse whitespace runs to
 * single spaces and lowercase, so `MIT License` matches `mit  license`.
 * Hyphens are significant (`Apache-2.0` differs from `Apache 2.0`).
 *
 * @param {unknown} value - The licence name to normalise.
 * @returns {string} The normalised licence name, or '' for non-strings.
 */
function normaliseLicenceName(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Normalise a package name for the first-party ignore list, where pip names
 * may use underscores where the allowlist uses hyphens (`cutroom_py`).
 *
 * @param {unknown} value - The package name to normalise.
 * @returns {string} The normalised package name, or '' for non-strings.
 */
function normaliseIgnoredName(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-');
}

/**
 * Reduce a caller-supplied allow value to the sets and patterns the checkers
 * use. Accepts the parsed `licences.allow.json` object (with the American
 * spelling aliases `allowedLicenses`/`licenses` tolerated) or a bare array of
 * allowed licence names, in which case the default banned patterns apply.
 *
 * @param {unknown} allow - The allowlist value supplied by the caller.
 * @returns {{allowedLicenceNames: Set<string>, bannedPatterns: RegExp[], ignoredPackageNames: Set<string>}} The normalised allowlist.
 */
function normaliseAllow(allow) {
  const readStringList = (value) =>
    Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
  let allowedLicenceNames = new Set();
  let bannedPatternTexts = DEFAULT_BANNED_PACKAGE_PATTERNS;
  let ignoredPackageNames = new Set();
  if (Array.isArray(allow)) {
    allowedLicenceNames = new Set(readStringList(allow).map(normaliseLicenceName));
  } else if (typeof allow === 'object' && allow !== null) {
    const record = /** @type {Record<string, unknown>} */ (allow);
    const allowedSource =
      record.allowedLicences ?? record.allowedLicenses ?? record.licences ?? record.licenses;
    allowedLicenceNames = new Set(readStringList(allowedSource).map(normaliseLicenceName));
    const bannedSource = record.bannedPackagePatterns ?? record.bannedLicencePatterns;
    if (Array.isArray(bannedSource) && bannedSource.length > 0) {
      bannedPatternTexts = readStringList(bannedSource);
    }
    const ignoredSource = record.ignoredPackages ?? record.ignoredPackageNames;
    ignoredPackageNames = new Set(readStringList(ignoredSource).map(normaliseIgnoredName));
  }
  const bannedPatterns = bannedPatternTexts.map((pattern) => new RegExp(pattern, 'i'));
  return { allowedLicenceNames, bannedPatterns, ignoredPackageNames };
}

/**
 * Strip parentheses that are unbalanced within one conjunct, which happens
 * when an `OR`/`AND` split cuts through a parenthesised group such as
 * `(MIT OR Apache-2.0)`. Balanced inner parentheses (for example in
 * `Mozilla Public License 2.0 (MPL 2.0)`) are preserved.
 *
 * @param {string} part - One conjunct of a licence expression.
 * @returns {string} The conjunct with unbalanced outer parentheses removed.
 */
function stripUnbalancedParens(part) {
  let result = part.trim();
  const countOf = (character) => result.split(character).length - 1;
  while (result.startsWith('(') && countOf('(') > countOf(')')) {
    result = result.slice(1).trim();
  }
  while (result.endsWith(')') && countOf(')') > countOf('(')) {
    result = result.slice(0, -1).trim();
  }
  return result;
}

/**
 * Decide whether a licence expression satisfies an already-normalised
 * allowlist. `OR` branches pass when any branch passes; each branch is a
 * conjunction over `AND` and `;`, which passes only when every conjunct is
 * allowed. Parenthesised groups are flattened (see stripUnbalancedParens),
 * which is exact for the flat expressions these tools emit.
 *
 * @param {{allowedLicenceNames: Set<string>}} normalisedAllow - The normalised allowlist.
 * @param {unknown} expression - The licence expression to test.
 * @returns {boolean} True when the expression is allowed.
 */
function isExpressionAllowed(normalisedAllow, expression) {
  if (typeof expression !== 'string' || expression.trim() === '') {
    return false;
  }
  const orBranches = expression.split(/\s+OR\s+/i);
  return orBranches.some((branch) => {
    const conjuncts = branch
      .split(/\s+AND\s+/i)
      .flatMap((part) => part.split(';'))
      .map((part) => stripUnbalancedParens(part))
      .filter((part) => part !== '');
    return (
      conjuncts.length > 0 &&
      conjuncts.every((conjunct) =>
        normalisedAllow.allowedLicenceNames.has(normaliseLicenceName(conjunct)),
      )
    );
  });
}

/**
 * Test one licence expression against an allowlist value.
 *
 * @param {string} expression - Licence expression, for example `MIT OR Apache-2.0`.
 * @param {unknown} allow - Parsed `licences.allow.json` object or a bare array of allowed names.
 * @returns {boolean} True when at least one `OR` branch is fully allowed.
 */
export function isLicenceExpressionAllowed(expression, allow) {
  return isExpressionAllowed(normaliseAllow(allow), expression);
}

/**
 * Read one string field from a tool-output record, trying alias keys.
 *
 * @param {Record<string, unknown>} record - One package record from tool output.
 * @param {string[]} keys - Field names to try, first match wins.
 * @returns {string} The field value, or '' when absent or not a string.
 */
function readStringField(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
}

/**
 * Extract `{name, licence}` pairs from either tool's output shape: the pnpm
 * dict keyed by licence whose values are package lists, or the flat array of
 * records both tools can emit.
 *
 * @param {unknown} data - Parsed JSON output from `pnpm licenses` or `pip-licenses`.
 * @returns {{name: string, licence: string}[]} The extracted packages.
 */
function extractPackages(data) {
  const packages = [];
  const readRecord = (entry, fallbackLicence) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return;
    }
    const record = /** @type {Record<string, unknown>} */ (entry);
    const name = readStringField(record, ['name', 'Name']);
    const licence =
      readStringField(record, ['license', 'License', 'licence', 'Licence']) || fallbackLicence;
    if (name !== '') {
      packages.push({ name, licence });
    }
  };
  if (Array.isArray(data)) {
    for (const entry of data) {
      readRecord(entry, '');
    }
  } else if (typeof data === 'object' && data !== null) {
    const record = /** @type {Record<string, unknown>} */ (data);
    for (const [licenceKey, entries] of Object.entries(record)) {
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          readRecord(entry, licenceKey);
        }
      }
    }
  }
  return packages;
}

/**
 * Check extracted packages against a normalised allowlist.
 *
 * @param {{name: string, licence: string}[]} packages - Packages to check.
 * @param {ReturnType<typeof normaliseAllow>} normalisedAllow - The normalised allowlist.
 * @param {'node' | 'python'} source - Which ecosystem the packages came from.
 * @returns {{source: string, packageName: string, licence: string, reason: string}[]} One violation per offending package.
 */
function checkPackages(packages, normalisedAllow, source) {
  const violations = [];
  for (const pkg of packages) {
    if (normalisedAllow.ignoredPackageNames.has(normaliseIgnoredName(pkg.name))) {
      continue;
    }
    if (normalisedAllow.bannedPatterns.some((pattern) => pattern.test(pkg.name))) {
      violations.push({
        source,
        packageName: pkg.name,
        licence: pkg.licence,
        reason: 'banned-package',
      });
      continue;
    }
    if (!isExpressionAllowed(normalisedAllow, pkg.licence)) {
      violations.push({
        source,
        packageName: pkg.name,
        licence: pkg.licence,
        reason: 'licence-not-allowed',
      });
    }
  }
  return violations;
}

/**
 * Check node packages from `pnpm licenses list --json` output.
 *
 * @param {unknown} data - Parsed pnpm licence output (dict or array shape).
 * @param {unknown} allow - Parsed `licences.allow.json` object or a bare array of allowed names.
 * @returns {{source: string, packageName: string, licence: string, reason: string}[]} Licence violations; empty means pass.
 */
export function checkNodeLicences(data, allow) {
  return checkPackages(extractPackages(data), normaliseAllow(allow), 'node');
}

/**
 * Check python packages from `pip-licenses --format=json` output.
 *
 * @param {unknown} data - Parsed pip-licenses output (array of Name/Version/License records).
 * @param {unknown} allow - Parsed `licences.allow.json` object or a bare array of allowed names.
 * @returns {{source: string, packageName: string, licence: string, reason: string}[]} Licence violations; empty means pass.
 */
export function checkPythonLicences(data, allow) {
  return checkPackages(extractPackages(data), normaliseAllow(allow), 'python');
}

/**
 * Run a command, capture its stdout as UTF-8 and parse it as JSON.
 *
 * @param {string} command - Executable name.
 * @param {string[]} args - Command arguments.
 * @param {string} cwd - Working directory for the command.
 * @returns {unknown} The parsed JSON value printed by the command.
 */
function runJsonCommand(command, args, cwd) {
  const stdout = execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

/**
 * CLI entry point: check the real node and (when present) python dependency
 * trees and print one line per violation. Sets a non-zero exit code on any
 * violation or tool failure instead of throwing a stack trace at the user.
 *
 * @returns {void}
 */
function main() {
  const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
  const repoRoot = dirname(scriptsDirectory);
  let allow;
  try {
    allow = JSON.parse(readFileSync(join(scriptsDirectory, 'licences.allow.json'), 'utf8'));
  } catch (error) {
    console.error(`licence check failed: cannot read licences.allow.json (${String(error)})`);
    process.exitCode = 1;
    return;
  }

  const violations = [];
  let nodeCount;
  let pythonCount = 0;

  try {
    const nodeData = runJsonCommand('pnpm', ['licenses', 'list', '--json'], repoRoot);
    nodeCount = extractPackages(nodeData).length;
    violations.push(...checkNodeLicences(nodeData, allow));
  } catch (error) {
    console.error(`licence check failed: cannot run pnpm licenses (${String(error)})`);
    process.exitCode = 1;
    return;
  }

  const pythonRoot = join(repoRoot, 'py');
  if (existsSync(join(pythonRoot, 'pyproject.toml'))) {
    try {
      const pythonData = runJsonCommand('uv', ['run', 'pip-licenses', '--format=json'], pythonRoot);
      pythonCount = extractPackages(pythonData).length;
      violations.push(...checkPythonLicences(pythonData, allow));
    } catch (error) {
      console.error(`licence check failed: cannot run pip-licenses (${String(error)})`);
      process.exitCode = 1;
      return;
    }
  }

  if (violations.length > 0) {
    console.error(`licence check failed with ${violations.length} violation(s):`);
    for (const violation of violations) {
      const licenceText = violation.licence === '' ? 'no licence stated' : violation.licence;
      console.error(
        `${violation.source} ${violation.packageName} (${licenceText}): ${violation.reason}`,
      );
    }
    console.error(
      'Fix: remove the package, replace it with an allowed-licence alternative, ' +
        'or extend scripts/licences.allow.json under constitution C6.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(`licence check passed (${nodeCount} node packages, ${pythonCount} python packages)`);
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
