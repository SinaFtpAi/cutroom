import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P0.07 secret scanning (constitution C7): the pure
 * `scanText` in `scripts/scan-secrets.mjs` must flag fake key strings with
 * file:line and rule name without ever echoing the secret value, and the
 * real CLI must pass over the tracked files of this repository.
 *
 * Every fake secret below is assembled at runtime from fragments, so this
 * test file itself never contains a contiguous token-shaped string and the
 * real scanner stays green on the repository (including this file).
 *
 * The scanner module is loaded by URL and narrowed from `unknown` because
 * the strict TypeScript config cannot type a bare `.mjs` import (TS7016).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** One secret-scan finding: where it is, never what matched. */
interface SecretFinding {
  filePath: string;
  lineNumber: number;
  ruleName: string;
}

/** Narrowed type of the dynamically loaded `scripts/scan-secrets.mjs`. */
interface SecretScannerModule {
  scanText: (text: string, filePath: string) => SecretFinding[];
}

/**
 * Join fragments into one runtime string. Fake secrets are built this way so
 * no contiguous token-shaped text ever appears in this source file.
 *
 * @param parts - The fragments to concatenate.
 * @returns The assembled runtime string (never written to disk by these tests).
 */
function assemble(...parts: string[]): string {
  return parts.join('');
}

/** Fake secrets, assembled at runtime only; never present as literals here. */
const fakeSecrets = {
  githubClassic: assemble('gh', 'p_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2'),
  githubOAuth: assemble('gh', 'o_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2'),
  githubServerToServer: assemble('gh', 's_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2'),
  githubUserToServer: assemble('gh', 'u_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2'),
  githubRefresh: assemble('gh', 'r_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2'),
  githubFineGrained: assemble('github', '_pat_', '11ABCDEFG0a1b2c3d4e5f6g7h8'),
  openAi: assemble('sk-', 'live9f8e7d6c5b4a39281706f5e4d3c2b1a09'),
  openRouter: assemble('sk-', 'or-v1-', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'),
  awsAccessKey: assemble('AK', 'IA', '7KLMN0PQ2RSTUVWX'),
  awsTemporaryAccessKey: assemble('AS', 'IA', '7KLMN0PQ2RSTUVWX'),
  gitlab: assemble('gl', 'pat-', 'x9KlmN0pQrStUvWxYz2Ab'),
  huggingFace: assemble('h', 'f_', 'Ab3dEf7h1JkLmN0pQrStUvWxYz2Ab3d'),
  google: assemble('AI', 'za', 'SyD9Ab3dEf7h1JkLmN0pQrStUvWxYz2Ab3'),
  slack: assemble('xox', 'b-', '1234567890-abcdEF12gh'),
  privateKey: assemble('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'),
} as const;

/**
 * Load `scripts/scan-secrets.mjs` by URL and narrow its exports. Loading by
 * URL with a computed specifier avoids TS7016 for the untyped `.mjs` import
 * under the strict root tsconfig.
 *
 * @returns The narrowed scanner module.
 */
async function loadSecretScannerModule(): Promise<SecretScannerModule> {
  const moduleUrl = new URL('../scan-secrets.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    throw new Error('scan-secrets.mjs module must be a plain object');
  }
  const record = loaded as Record<string, unknown>;
  const scanText = record.scanText;
  if (typeof scanText !== 'function') {
    throw new Error('scan-secrets.mjs must export a scanText function');
  }
  return { scanText: scanText as SecretScannerModule['scanText'] };
}

/**
 * Cases every required token shape must be caught by, with the rule name the
 * scanner is expected to report.
 */
const secretCases = [
  {
    label: 'GitHub classic token',
    fake: fakeSecrets.githubClassic,
    ruleName: 'github-classic-token',
  },
  {
    label: 'GitHub OAuth token',
    fake: fakeSecrets.githubOAuth,
    ruleName: 'github-classic-token',
  },
  {
    label: 'GitHub server-to-server token',
    fake: fakeSecrets.githubServerToServer,
    ruleName: 'github-classic-token',
  },
  {
    label: 'GitHub user-to-server token',
    fake: fakeSecrets.githubUserToServer,
    ruleName: 'github-classic-token',
  },
  {
    label: 'GitHub refresh token',
    fake: fakeSecrets.githubRefresh,
    ruleName: 'github-classic-token',
  },
  {
    label: 'GitHub fine-grained token',
    fake: fakeSecrets.githubFineGrained,
    ruleName: 'github-fine-grained-token',
  },
  { label: 'OpenAI key', fake: fakeSecrets.openAi, ruleName: 'openai-api-key' },
  { label: 'OpenRouter key', fake: fakeSecrets.openRouter, ruleName: 'openrouter-api-key' },
  { label: 'AWS access key id', fake: fakeSecrets.awsAccessKey, ruleName: 'aws-access-key-id' },
  {
    label: 'AWS temporary access key id',
    fake: fakeSecrets.awsTemporaryAccessKey,
    ruleName: 'aws-access-key-id',
  },
  { label: 'GitLab token', fake: fakeSecrets.gitlab, ruleName: 'gitlab-token' },
  { label: 'Hugging Face token', fake: fakeSecrets.huggingFace, ruleName: 'huggingface-token' },
  { label: 'Google API key', fake: fakeSecrets.google, ruleName: 'google-api-key' },
  { label: 'Slack token', fake: fakeSecrets.slack, ruleName: 'slack-token' },
  { label: 'private key header', fake: fakeSecrets.privateKey, ruleName: 'private-key' },
] as const;

describe('scanText secret shapes', () => {
  it.each(secretCases)(
    'flags a fake $label with file:line and never echoes the value',
    async (secretCase) => {
      const scanner = await loadSecretScannerModule();
      const text = [
        '// an innocent first line',
        `const example = "${secretCase.fake}";`,
        '// an innocent third line',
      ].join('\n');
      const findings = scanner.scanText(text, 'src/example.ts');
      const matching = findings.filter((finding) => finding.ruleName === secretCase.ruleName);
      expect(
        matching,
        `expected a ${secretCase.ruleName} finding, got: ${JSON.stringify(findings)}`,
      ).toHaveLength(1);
      expect(matching[0]?.filePath).toBe('src/example.ts');
      expect(matching[0]?.lineNumber).toBe(2);
      expect(JSON.stringify(findings)).not.toContain(secretCase.fake);
    },
  );

  it('passes clean text with no findings', async () => {
    const scanner = await loadSecretScannerModule();
    const findings = scanner.scanText(
      'export const greeting = "hello";\nconst answer = 42;\n',
      'src/clean.ts',
    );
    expect(findings).toEqual([]);
  });

  it('skips a line carrying the secret-scan: allow marker', async () => {
    const scanner = await loadSecretScannerModule();
    const text = `const example = "${fakeSecrets.openAi}"; // secret-scan: allow\n`;
    expect(scanner.scanText(text, 'src/example.ts')).toEqual([]);
  });

  it('flags tracked .env files but allows .env.example', async () => {
    const scanner = await loadSecretScannerModule();
    expect(scanner.scanText('', '.env')).toEqual([
      { filePath: '.env', lineNumber: 1, ruleName: 'tracked-env-file' },
    ]);
    const localFindings = scanner.scanText('EXAMPLE=value\n', 'config/.env.local');
    expect(localFindings).toEqual([
      { filePath: 'config/.env.local', lineNumber: 1, ruleName: 'tracked-env-file' },
    ]);
    expect(scanner.scanText('EXAMPLE=value\n', '.env.example')).toEqual([]);
  });
});

/** Absolute path of the scanner script under test. */
const scannerScriptPath = resolve(repoRoot, 'scripts/scan-secrets.mjs');

/**
 * Runs one git command in a scratch repository, expecting success.
 *
 * @param repositoryDirectory - Scratch repository folder.
 * @param args - Git arguments.
 * @returns The command stdout.
 */
function runGit(repositoryDirectory: string, args: readonly string[]): string {
  const run = spawnSync('git', [...args], { cwd: repositoryDirectory, encoding: 'utf8' });
  expect(run.status, `git ${args.join(' ')} failed: ${run.stderr}`).toBe(0);
  return run.stdout;
}

/**
 * Creates a scratch git repository holding one staged clean file.
 *
 * @returns The repository directory.
 */
function makeScratchRepository(): string {
  const repositoryDirectory = mkdtempSync(join(tmpdir(), 'cutwright-secret-scan-'));
  runGit(repositoryDirectory, ['init', '-q']);
  runGit(repositoryDirectory, ['config', 'user.email', 'scan-test@example.invalid']);
  runGit(repositoryDirectory, ['config', 'user.name', 'Scan Test']);
  writeFileSync(join(repositoryDirectory, 'example.txt'), 'clean content\n', 'utf8');
  runGit(repositoryDirectory, ['add', 'example.txt']);
  return repositoryDirectory;
}

/**
 * Runs the scanner CLI in one scratch repository.
 *
 * @param repositoryDirectory - Scratch repository folder.
 * @param args - Scanner arguments.
 * @param env - Extra environment for the scanner process.
 * @returns The scanner exit code and combined output.
 */
function runScanner(
  repositoryDirectory: string,
  args: readonly string[],
  env: Record<string, string> = {},
): { status: number; output: string } {
  const run = spawnSync('node', [scannerScriptPath, ...args], {
    cwd: repositoryDirectory,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: run.status ?? -1, output: `${run.stdout}\n${run.stderr}` };
}

describe('scan-secrets.mjs staged and commit modes (R5b P1 major 12)', () => {
  it('scans the git index blob, not the working copy, in --staged mode', () => {
    const repositoryDirectory = makeScratchRepository();
    try {
      writeFileSync(
        join(repositoryDirectory, 'example.txt'),
        `token = "${fakeSecrets.openAi}"\n`,
        'utf8',
      );
      const unstaged = runScanner(repositoryDirectory, ['--staged']);
      expect(unstaged.status, unstaged.output).toBe(0);

      runGit(repositoryDirectory, ['add', 'example.txt']);
      const staged = runScanner(repositoryDirectory, ['--staged']);
      expect(staged.status, staged.output).toBe(1);
      expect(staged.output).toContain('example.txt:1 openai-api-key');
      expect(staged.output).not.toContain(fakeSecrets.openAi);
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('scans target-commit blobs in --commit mode even when the working copy is clean', () => {
    const repositoryDirectory = makeScratchRepository();
    try {
      writeFileSync(
        join(repositoryDirectory, 'example.txt'),
        `token = "${fakeSecrets.openAi}"\n`,
        'utf8',
      );
      runGit(repositoryDirectory, ['add', 'example.txt']);
      runGit(repositoryDirectory, ['commit', '-qm', 'plant fake secret']);
      writeFileSync(join(repositoryDirectory, 'example.txt'), 'clean again\n', 'utf8');
      const committed = runScanner(repositoryDirectory, ['--commit', 'HEAD']);
      expect(committed.status, committed.output).toBe(1);
      expect(committed.output).toContain('example.txt:1 openai-api-key');
      expect(committed.output).not.toContain(fakeSecrets.openAi);
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('defaults to the index locally and to the target commit under CI', () => {
    const repositoryDirectory = makeScratchRepository();
    try {
      runGit(repositoryDirectory, ['commit', '-qm', 'clean baseline']);
      writeFileSync(
        join(repositoryDirectory, 'example.txt'),
        `token = "${fakeSecrets.openAi}"\n`,
        'utf8',
      );
      runGit(repositoryDirectory, ['add', 'example.txt']);
      const localDefault = runScanner(repositoryDirectory, [], { CI: '' });
      expect(localDefault.status, localDefault.output).toBe(1);
      const ciDefault = runScanner(repositoryDirectory, [], { CI: 'true' });
      expect(ciDefault.status, ciDefault.output).toBe(0);
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });

  it('fails when a staged blob cannot be read', () => {
    const repositoryDirectory = makeScratchRepository();
    try {
      const listing = runGit(repositoryDirectory, ['ls-files', '-s']);
      const blobSha = listing.trim().split(/\s+/)[1] ?? '';
      expect(blobSha).toMatch(/^[0-9a-f]{40}$/);
      const objectPath = join(
        repositoryDirectory,
        '.git',
        'objects',
        blobSha.slice(0, 2),
        blobSha.slice(2),
      );
      expect(existsSync(objectPath)).toBe(true);
      rmSync(objectPath);
      const run = runScanner(repositoryDirectory, ['--staged']);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain('example.txt');
      expect(run.output).toContain('cannot-read-blob');
    } finally {
      rmSync(repositoryDirectory, { recursive: true, force: true });
    }
  });
});

describe('node scripts/scan-secrets.mjs (real tracked files)', () => {
  it('passes over the repository and prints none of the fake values', () => {
    const run = spawnSync('node', ['scripts/scan-secrets.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (run.error !== undefined) {
      throw run.error;
    }
    const combinedOutput = `${run.stdout}\n${run.stderr}`;
    expect(run.status, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
    for (const fake of Object.values(fakeSecrets)) {
      expect(combinedOutput).not.toContain(fake);
    }
  }, 120_000);
});
