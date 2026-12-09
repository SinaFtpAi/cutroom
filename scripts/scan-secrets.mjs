/**
 * Secret scan for task P0.07 (constitution C7).
 *
 * Run as a CLI it reads every `git ls-files` tracked file (skipping binary
 * files and lines containing `secret-scan: allow`) and reports token-shaped
 * strings for OpenRouter, OpenAI, AWS, GitHub, GitLab, Hugging Face, Google
 * and Slack keys, private-key headers, and tracked `.env` files other than
 * `.env.example`. On any hit it prints `file:line rule-name` per finding and
 * exits 1. The matched secret value is never printed, logged or included in
 * a finding.
 *
 * The exported `scanText` is pure: it scans one text under one file path, so
 * unit tests can verify fake tokens without touching the repository.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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

/**
 * Decide whether a path names a tracked env file that must never be
 * committed: a basename of `.env` or `.env.<something>`, except the committed
 * `.env.example` template.
 *
 * @param {string} filePath - Path to classify (any separator style).
 * @returns {boolean} True when the path is a forbidden tracked env file.
 */
function isTrackedEnvFile(filePath) {
  const baseName = basename(filePath.replace(/\\/g, '/'));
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
 * CLI entry point: scan every tracked file in the repository. Binary files
 * (containing a NUL byte) contribute only the tracked-env-file naming rule.
 * Prints `file:line rule-name` per finding and sets a non-zero exit code on
 * any finding or tool failure.
 *
 * @returns {void}
 */
function main() {
  const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
  const repoRoot = dirname(scriptsDirectory);

  let trackedFiles;
  try {
    const listing = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    trackedFiles = listing.split('\0').filter((entry) => entry !== '');
  } catch (error) {
    console.error(`secret scan failed: cannot list tracked files (${String(error)})`);
    process.exitCode = 1;
    return;
  }

  const findings = [];
  for (const relativePath of trackedFiles) {
    const absolutePath = join(repoRoot, relativePath);
    if (!existsSync(absolutePath)) {
      continue;
    }
    let contents = '';
    try {
      const buffer = readFileSync(absolutePath);
      if (!buffer.includes(0)) {
        contents = buffer.toString('utf8');
      }
    } catch {
      // An unreadable tracked file still gets the naming rule below via an
      // empty text; content rules cannot run without the bytes.
      contents = '';
    }
    findings.push(...scanText(contents, relativePath));
  }

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.filePath}:${finding.lineNumber} ${finding.ruleName}`);
    }
    console.error(
      `secret scan failed with ${findings.length} finding(s); secret values are never printed. ` +
        'Remove the secret from the tracked file and rotate it if it was ever real.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(`secret scan passed (${trackedFiles.length} tracked files)`);
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
