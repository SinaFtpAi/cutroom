/**
 * Secret scan for task P0.07 (constitution C7).
 *
 * The CLI scans blobs, never the working copy (R5b P1 major 12): in
 * `--staged` mode (the local default) every entry of the git index is
 * read with `git cat-file blob`, so a working-copy correction made
 * after staging cannot hide a staged credential; in `--commit <ref>`
 * mode (the CI default, with the target commit from `$GITHUB_SHA` or
 * HEAD) every blob of that commit's tree is read instead. A blob that
 * cannot be read fails the scan rather than being skipped. Binary
 * blobs (containing a NUL byte) contribute only the tracked-env-file
 * naming rule, and lines containing `secret-scan: allow` are skipped
 * for content rules. On any hit it prints `file:line rule-name` per
 * finding and exits 1; the matched secret value is never printed.
 *
 * The exported `scanText` is pure: it scans one text under one file
 * path, so unit tests can verify fake tokens without touching the
 * repository. `selectScanMode`, `parseStagedListing` and
 * `parseCommitListing` are exported for the same reason.
 */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Token-shape rules. Each pattern is written so the pattern text in this
 * source file does not itself match: every prefix is immediately followed by
 * a character class, never by token characters. Patterns carry no global
 * flag, so repeated `.test` calls share no `lastIndex` state.
 */
const SECRET_RULES = [
  { ruleName: 'openrouter-api-key', pattern: /\bsk-or-v1-[A-Za-z0-9_-]{16,}/ },
  { ruleName: 'openai-api-key', pattern: /\bsk-(?!or-v1-)[A-Za-z0-9_-]{16,}/ },
  { ruleName: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { ruleName: 'github-classic-token', pattern: /\bgh[opsur]_[A-Za-z0-9]{20,}\b/ },
  { ruleName: 'github-fine-grained-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { ruleName: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { ruleName: 'huggingface-token', pattern: /\bhf_[A-Za-z0-9]{16,}\b/ },
  { ruleName: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{16,}\b/ },
  {
    ruleName: 'slack-token',
    pattern: /\bxox(?:[bpras]-[A-Za-z0-9-]{10,}|e\.[A-Za-z0-9-]{8,}-[A-Za-z0-9-]{8,})/,
  },
  { ruleName: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

/** Marker that exempts one line from content rules (never the .env rule). */
const ALLOW_MARKER = 'secret-scan: allow';

/** Largest git output buffer any scan command may return, in bytes. */
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/**
 * Decide whether a path names a tracked env file that must never be
 * committed: a basename of `.env` or `.env.<something>`, except the committed
 * `.env.example` template.
 *
 * @param {string} filePath - Path to classify (any separator style).
 * @returns {boolean} True when the path is a forbidden tracked env file.
 */
function isTrackedEnvFile(filePath) {
  const baseName = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  return /^\.env($|\.)/.test(baseName) && baseName !== '.env.example';
}

/**
 * Scan one text for secret shapes under one file path.
 *
 * Findings carry only the file path, the 1-based line number and the rule
 * name. The matched text is deliberately discarded so no caller can print a
 * secret by accident. Lines containing `secret-scan: allow` are skipped for
 * content rules (the tracked-env-file naming rule still applies).
 *
 * @param {string} text - The text to scan.
 * @param {string} filePath - Path the text came from, used in findings and the env-file rule.
 * @returns {{filePath: string, lineNumber: number, ruleName: string}[]} Findings in file order.
 */
export function scanText(text, filePath) {
  const findings = [];
  const safeFilePath = typeof filePath === 'string' ? filePath : '';
  if (isTrackedEnvFile(safeFilePath)) {
    findings.push({ filePath: safeFilePath, lineNumber: 1, ruleName: 'tracked-env-file' });
  }
  const safeText = typeof text === 'string' ? text : '';
  const lines = safeText.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.includes(ALLOW_MARKER)) {
      continue;
    }
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ filePath: safeFilePath, lineNumber: index + 1, ruleName: rule.ruleName });
      }
    }
  }
  return findings;
}

/**
 * Picks which blobs the CLI scans: an explicit `--commit <ref>` wins,
 * then `--staged`, then CI environment (commit mode at `$GITHUB_SHA`,
 * else `$CUTWRIGHT_SCAN_COMMIT`, else HEAD), otherwise the git index.
 *
 * @param {readonly string[]} args - CLI arguments after the script name.
 * @param {Readonly<Record<string, string | undefined>>} env - Environment to read CI markers from.
 * @returns {{kind: 'staged'} | {kind: 'commit', ref: string} | {kind: 'error', message: string}} The chosen mode.
 */
export function selectScanMode(args, env) {
  const safeArgs = Array.isArray(args) ? args : [];
  const commitIndex = safeArgs.indexOf('--commit');
  if (commitIndex >= 0) {
    const ref = safeArgs[commitIndex + 1];
    if (ref === undefined || ref.startsWith('-')) {
      return { kind: 'error', message: '--commit needs a commit ref argument.' };
    }
    return { kind: 'commit', ref };
  }
  if (safeArgs.includes('--staged')) {
    return { kind: 'staged' };
  }
  const ciValue = env?.CI;
  if (ciValue !== undefined && ciValue !== '' && ciValue !== 'false' && ciValue !== '0') {
    const ref = env.GITHUB_SHA || env.CUTWRIGHT_SCAN_COMMIT || 'HEAD';
    return { kind: 'commit', ref };
  }
  return { kind: 'staged' };
}

/**
 * Parses `git ls-files -s -z` output into index entries: each NUL
 * terminated record is `<mode> <blob sha> <stage>\t<path>`.
 *
 * @param {string} listing - Raw listing text.
 * @returns {{blobSha: string, filePath: string}[]} Entries in listing order.
 */
export function parseStagedListing(listing) {
  const entries = [];
  for (const record of String(listing).split('\0')) {
    if (record === '') {
      continue;
    }
    const tabIndex = record.indexOf('\t');
    if (tabIndex < 0) {
      continue;
    }
    const metadata = record.slice(0, tabIndex).split(' ');
    const blobSha = metadata[1] ?? '';
    if (blobSha === '') {
      continue;
    }
    entries.push({ blobSha, filePath: record.slice(tabIndex + 1) });
  }
  return entries;
}

/**
 * Parses `git ls-tree -r -z <ref>` output into blob entries: each NUL
 * terminated record is `<mode> <type> <blob sha>\t<path>`. Non-blob
 * entries (submodule commits) carry no scannable content and are skipped.
 *
 * @param {string} listing - Raw listing text.
 * @returns {{blobSha: string, filePath: string}[]} Blob entries in listing order.
 */
export function parseCommitListing(listing) {
  const entries = [];
  for (const record of String(listing).split('\0')) {
    if (record === '') {
      continue;
    }
    const tabIndex = record.indexOf('\t');
    if (tabIndex < 0) {
      continue;
    }
    const metadata = record.slice(0, tabIndex).split(' ');
    if (metadata[1] !== 'blob') {
      continue;
    }
    const blobSha = metadata[2] ?? '';
    if (blobSha === '') {
      continue;
    }
    entries.push({ blobSha, filePath: record.slice(tabIndex + 1) });
  }
  return entries;
}

/**
 * Resolves the repository the caller is standing in (`git rev-parse
 * --show-toplevel` from the working directory), falling back to the
 * folder holding this script's parent when git cannot answer.
 *
 * @param {string} workingDirectory - Directory to resolve from.
 * @returns {string} The repository root.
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
 * @param {string} repoRoot - Repository to run git in.
 * @param {string[]} args - Git arguments.
 * @returns {string} The listing text.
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
 * @param {string} repoRoot - Repository to run git in.
 * @param {string} blobSha - Blob object id from the index or tree listing.
 * @returns {Buffer} The blob bytes.
 */
function readBlob(repoRoot, blobSha) {
  return execFileSync('git', ['cat-file', 'blob', blobSha], {
    cwd: repoRoot,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
}

/**
 * CLI entry point: scan every blob of the chosen mode (git index by
 * default, the target commit under CI or with `--commit <ref>`).
 * Binary blobs contribute only the tracked-env-file naming rule. A
 * blob that cannot be read is a failure, never a silent skip. Prints
 * `file:line rule-name` per finding and sets a non-zero exit code on
 * any finding, unreadable blob or tool failure.
 *
 * @returns {void}
 */
function main() {
  const repoRoot = repositoryRootFor(process.cwd());
  const mode = selectScanMode(process.argv.slice(2), process.env);
  if (mode.kind === 'error') {
    console.error(`secret scan failed: ${mode.message}`);
    process.exitCode = 1;
    return;
  }

  let entries;
  try {
    entries =
      mode.kind === 'commit'
        ? parseCommitListing(gitListing(repoRoot, ['ls-tree', '-r', '-z', mode.ref]))
        : parseStagedListing(gitListing(repoRoot, ['ls-files', '-s', '-z']));
  } catch (error) {
    const sourceDescription =
      mode.kind === 'commit'
        ? `cannot list blobs of commit ${mode.ref}`
        : 'cannot list the git index';
    console.error(`secret scan failed: ${sourceDescription} (${String(error)})`);
    process.exitCode = 1;
    return;
  }

  const findings = [];
  const unreadable = [];
  for (const entry of entries) {
    let buffer;
    try {
      buffer = readBlob(repoRoot, entry.blobSha);
    } catch {
      // An unreadable blob must fail the scan: skipping it would let
      // a credential hide behind a damaged or missing object.
      unreadable.push(entry);
      continue;
    }
    const contents = buffer.includes(0) ? '' : buffer.toString('utf8');
    findings.push(...scanText(contents, entry.filePath));
  }

  for (const finding of findings) {
    console.error(`${finding.filePath}:${finding.lineNumber} ${finding.ruleName}`);
  }
  for (const entry of unreadable) {
    console.error(`${entry.filePath}:1 cannot-read-blob`);
  }
  if (findings.length > 0 || unreadable.length > 0) {
    console.error(
      `secret scan failed with ${findings.length} finding(s) and ${unreadable.length} unreadable blob(s); ` +
        'secret values are never printed. ' +
        'Remove the secret from the tracked file and rotate it if it was ever real.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(`secret scan passed (${entries.length} tracked files)`);
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
