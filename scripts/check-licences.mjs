/**
 * Licence check for task P0.07 (constitution C6, rulings R-04 and R-06).
 *
 * Run as a CLI it checks `pnpm licenses list --json` and, when a Python
 * workspace exists, `uv run pip-licenses --format=json` against
 * `scripts/licences.allow.json`. Any package whose name matches a banned
 * pattern (Remotion) fails regardless of licence, and every other licence
 * expression must be allowed: an `OR` expression passes when at least one
 * branch is allowed, an `AND` (or `;`-separated) expression passes only when
 * every branch is allowed, with `AND`/`;` binding tighter than `OR` and
 * parentheses grouping sub-expressions. Exits 0 on pass and 1 with
 * per-package findings.
 *
 * The exported checkers are pure: they take already-parsed tool output and
 * an allowlist value, so unit tests can feed fake GPL or `@remotion/*`
 * entries without running pnpm or uv.
 *
 * A package named in the allowlist's `packageLicences` map is checked
 * against the licence expression recorded there instead of the licence
 * text the tool printed: the recording is an explicit, per-package
 * exception reviewed in the allowlist. That path exists for tools whose
 * printed licence field is not a licence name at all (`pip-licenses`
 * prints the whole bundled licence texts for `numpy`, `pandas` and
 * `scipy`, whose own licence is BSD-3-Clause, and prints `UNKNOWN` when a
 * wheel ships without licence metadata, as for `DeepFilterLib`, whose
 * upstream project is MIT), for packages whose printed licence is a
 * proprietary runtime redistributed unmodified with torch (the
 * `nvidia-*-cu12` CUDA wheels), and for the one LGPL dynamic-link native
 * library in the ML tree (`soxr`, via librosa). A recording never rescues
 * a GPL, AGPL or non-commercial licence: those stay hard-banned even when
 * recorded (constitution C6).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Banned package patterns applied when the allowlist does not name any. */
const DEFAULT_BANNED_PACKAGE_PATTERNS = ['^remotion$', '^@remotion/'];

/**
 * Licence patterns no recording may rescue (constitution C6 hard rule):
 * GPL and AGPL in any SPDX form, and non-commercial terms. The GPL pattern
 * requires a word boundary before `GPL`, so `LGPL-2.1-or-later` (whose
 * `GPL` substring follows an `L`) is not matched by it.
 */
const HARD_BANNED_LICENCE_PATTERNS = [
  /\bAGPL(?:-|$|\s)/i,
  /\bGPL(?:-|$|\s)/i,
  /-NC(?:-|$|\s)/i,
  /\bnon-?commercial\b/i,
];

/**
 * Decide whether a recorded licence expression is hard-banned however it
 * was recorded: any GPL or AGPL token, or a non-commercial marker.
 *
 * @param {string} expression - The recorded licence expression.
 * @returns {boolean} True when the expression must fail.
 */
function isHardBannedLicence(expression) {
  return HARD_BANNED_LICENCE_PATTERNS.some((pattern) => pattern.test(expression));
}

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
 * may use underscores where the allowlist uses hyphens (`cutwright_py`).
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
 * @returns {{allowedLicenceNames: Set<string>, bannedPatterns: RegExp[], ignoredPackageNames: Set<string>, packageLicences: Map<string, string>}} The normalised allowlist.
 */
function normaliseAllow(allow) {
  const readStringList = (value) =>
    Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
  let allowedLicenceNames = new Set();
  let bannedPatternTexts = DEFAULT_BANNED_PACKAGE_PATTERNS;
  let ignoredPackageNames = new Set();
  let packageLicences = new Map();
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
    const packageLicenceSource = record.packageLicences ?? record.packageLicenses;
    if (
      typeof packageLicenceSource === 'object' &&
      packageLicenceSource !== null &&
      !Array.isArray(packageLicenceSource)
    ) {
      packageLicences = new Map(
        Object.entries(packageLicenceSource)
          .filter((entry) => typeof entry[1] === 'string')
          .map(([name, expression]) => [normaliseIgnoredName(name), expression]),
      );
    }
  }
  const bannedPatterns = bannedPatternTexts.map((pattern) => new RegExp(pattern, 'i'));
  return { allowedLicenceNames, bannedPatterns, ignoredPackageNames, packageLicences };
}

/**
 * Find the index of the `)` matching the `(` at `openIndex`, or -1 when the
 * parentheses are unbalanced.
 *
 * @param {string} text - The text to search.
 * @param {number} openIndex - Index of the opening parenthesis.
 * @returns {number} Index of the matching closing parenthesis, or -1.
 */
function findMatchingParen(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const character = text[index];
    if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * Decide whether the word `word` (an `AND`/`OR` operator) occurs at `index`
 * as a standalone word: not glued to letters or digits on either side, so
 * licence names merely containing those letters are not read as operators.
 * Whitespace, parentheses, `;` and the ends of the text are boundaries.
 *
 * @param {string} text - The text to search.
 * @param {number} index - Index where the word would start.
 * @param {string} word - The operator word to look for, e.g. `OR`.
 * @returns {boolean} True when `word` stands alone at `index`.
 */
function isOperatorWordAt(text, index, word) {
  if (index + word.length > text.length) {
    return false;
  }
  if (text.slice(index, index + word.length).toLowerCase() !== word.toLowerCase()) {
    return false;
  }
  const isBoundary = (character) =>
    character === undefined ||
    character === '(' ||
    character === ')' ||
    character === ';' ||
    /\s/.test(character);
  const before = index === 0 ? undefined : text[index - 1];
  const afterIndex = index + word.length;
  const after = afterIndex >= text.length ? undefined : text[afterIndex];
  return isBoundary(before) && isBoundary(after);
}

/**
 * Decide whether `content` contains an operator (`AND`, `OR` or `;`) at its
 * top level. A parenthesised fragment without one is a label belonging to
 * the preceding licence name (for example `(MPL 2.0)`), not a group.
 *
 * @param {string} content - Text between a pair of parentheses.
 * @returns {boolean} True when the content is an expression, not a label.
 */
function containsTopLevelOperator(content) {
  let depth = 0;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    } else if (depth === 0) {
      if (character === ';') {
        return true;
      }
      if (isOperatorWordAt(content, index, 'AND') || isOperatorWordAt(content, index, 'OR')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Decide whether a licence expression satisfies an already-normalised
 * allowlist, using a small recursive-descent parser instead of splitting:
 *
 *   expression := orExpr
 *   orExpr     := andExpr (OR andExpr)*
 *   andExpr    := primary ((AND | ';') primary)*
 *   primary    := '(' expression ')' | licence-name
 *
 * `AND` and `;` bind tighter than `OR`, and parenthesised groups are
 * evaluated as units, so `GPL-3.0-only AND (MIT OR Apache-2.0)` fails even
 * though the group alone would pass. A licence name is the text up to the
 * next top-level operator, `;` or closing parenthesis; a parenthetical
 * label with no operator inside (for example in `Mozilla Public License
 * 2.0 (MPL 2.0)` or `ISC License (ISCL)`) stays part of that name, while a
 * `(` at the start of a primary is a grouping parenthesis. Malformed or
 * unbalanced input fails closed (not allowed).
 *
 * @param {{allowedLicenceNames: Set<string>}} normalisedAllow - The normalised allowlist.
 * @param {unknown} expression - The licence expression to test.
 * @returns {boolean} True when the expression is allowed.
 */
function isExpressionAllowed(normalisedAllow, expression) {
  if (typeof expression !== 'string' || expression.trim() === '') {
    return false;
  }
  const text = expression;
  let position = 0;
  let failed = false;

  const skipWhitespace = () => {
    while (position < text.length && /\s/.test(text[position])) {
      position += 1;
    }
  };

  /**
   * Parse one licence name starting at the cursor and report whether that
   * single name is on the allowlist. Advances the cursor to the operator,
   * `;`, closing parenthesis or end of text that terminated the name.
   *
   * @returns {boolean} True when the licence name is allowed.
   */
  function parseLicenceName() {
    const start = position;
    let index = position;
    while (index < text.length) {
      const character = text[index];
      if (character === ';' || character === ')') {
        break;
      }
      if (character === '(') {
        const matching = findMatchingParen(text, index);
        if (matching === -1) {
          failed = true;
          break;
        }
        if (containsTopLevelOperator(text.slice(index + 1, matching))) {
          // An expression group glued to a name is not a label; stop here
          // and let the caller fail closed on the unexpected parenthesis.
          break;
        }
        index = matching + 1;
        continue;
      }
      if (isOperatorWordAt(text, index, 'AND') || isOperatorWordAt(text, index, 'OR')) {
        break;
      }
      index += 1;
    }
    position = index;
    const licenceName = text.slice(start, index).trim();
    if (failed || licenceName === '') {
      failed = true;
      return false;
    }
    return normalisedAllow.allowedLicenceNames.has(normaliseLicenceName(licenceName));
  }

  /**
   * Parse one primary: a parenthesised expression or a licence name.
   *
   * @returns {boolean} True when the primary is allowed.
   */
  function parsePrimary() {
    skipWhitespace();
    if (position >= text.length) {
      failed = true;
      return false;
    }
    if (text[position] === '(') {
      position += 1;
      const value = parseOrExpression();
      skipWhitespace();
      if (failed || position >= text.length || text[position] !== ')') {
        failed = true;
        return false;
      }
      position += 1;
      return value;
    }
    if (text[position] === ')' || text[position] === ';') {
      failed = true;
      return false;
    }
    return parseLicenceName();
  }

  /**
   * Parse a conjunction: primaries joined by `AND` or `;`, every one of
   * which must be allowed.
   *
   * @returns {boolean} True when every conjunct is allowed.
   */
  function parseAndExpression() {
    let value = parsePrimary();
    while (!failed) {
      skipWhitespace();
      if (position < text.length && text[position] === ';') {
        position += 1;
      } else if (isOperatorWordAt(text, position, 'AND')) {
        position += 'AND'.length;
      } else {
        break;
      }
      const right = parsePrimary();
      value = value && right;
    }
    return value;
  }

  /**
   * Parse a disjunction: conjunctions joined by `OR`, any one of which may
   * be allowed.
   *
   * @returns {boolean} True when any disjunct is allowed.
   */
  function parseOrExpression() {
    let value = parseAndExpression();
    while (!failed) {
      skipWhitespace();
      if (!isOperatorWordAt(text, position, 'OR')) {
        break;
      }
      position += 'OR'.length;
      const right = parseAndExpression();
      value = value || right;
    }
    return value;
  }

  const value = parseOrExpression();
  skipWhitespace();
  if (failed || position < text.length) {
    return false;
  }
  return value;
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
    const recordedLicence = normalisedAllow.packageLicences.get(normaliseIgnoredName(pkg.name));
    if (recordedLicence !== undefined) {
      // A recorded licence is an explicit per-package exception, so it is
      // not re-checked against the global allowlist; the hard GPL, AGPL
      // and non-commercial ban still applies to it. An empty recording
      // fails closed, like an empty printed licence.
      if (recordedLicence.trim() === '' || isHardBannedLicence(recordedLicence)) {
        violations.push({
          source,
          packageName: pkg.name,
          licence: recordedLicence,
          reason: 'licence-not-allowed',
        });
      }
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
