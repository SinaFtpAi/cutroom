import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CliRunOutcome, CliRunRequest, CliRunner } from '../src/adapters/cli.js';
import type { AgentJob } from '../src/index.js';

/**
 * Test helpers shared by the real-CLI adapter tests (P12.02): one caption
 * job rooted in a temp sandbox, and a recording fake runner that plays
 * back recorded CLI output instead of spawning a real CLI.
 */

/** The wrong Persian caption wording a smoke or recorded run must repair. */
export const OLD_CAPTION_WORDING = 'نسخه‌ی قدیمی';

/** The repaired wording, with the ZWNJ (U+200C) kept exact. */
export const NEW_CAPTION_WORDING = 'نسخه‌ی تازه';

/**
 * Creates one temp sandbox holding an `edit.yaml` with the old caption.
 *
 * @returns The sandbox folder path; the caller removes it.
 */
export async function makeCaptionSandbox(): Promise<string> {
  const sandboxDir = await mkdtemp(join(tmpdir(), 'cutroom-cli-sandbox-'));
  await writeFile(
    join(sandboxDir, 'edit.yaml'),
    `version: 1\ntitle: Demo\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
    'utf8',
  );
  return sandboxDir;
}

/**
 * Removes a temp folder made by {@link makeCaptionSandbox} or a test.
 *
 * @param dir - Folder to remove recursively.
 */
export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/**
 * Builds one `captions` station job for a sandbox, with overridable parts.
 *
 * @param sandboxDir - Folder the adapter may write in.
 * @param overrides - Job fields a test changes (model, account, limits).
 * @returns A minimal station job ready for any adapter.
 */
export function captionJob(
  sandboxDir: string,
  overrides: Partial<AgentJob> = {},
): AgentJob {
  return {
    id: 'job-1',
    role: 'station',
    station: 'captions',
    sandboxDir,
    bundle: {
      skill: 'skill.md',
      playbook: 'playbook.md',
      preset: 'preset.yaml',
      examples: [],
      notes: [
        {
          id: 'note-1',
          stationId: 'captions',
          authorId: 'person-1',
          scope: 'caption',
          ref: 'L01',
          text: 'Fix the wording of L01.',
          resolvedByVersionId: null,
          createdAt: '2026-12-14T00:00:00+03:30',
        },
      ],
      stills: [],
      findings: [],
    },
    mcp: { command: 'cutroom', args: ['mcp', '--edit', sandboxDir, '--scope', 'captions'] },
    model: 'test-model',
    account: 'main',
    maxSeconds: 60,
    ...overrides,
  };
}

/**
 * Reads a sandbox file as UTF-8 text.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative file path.
 * @returns The file text.
 */
export async function readSandboxFile(sandboxDir: string, relativePath: string): Promise<string> {
  return readFile(join(sandboxDir, relativePath), 'utf8');
}

/**
 * Writes a sandbox file, creating parent folders implicitly via the path.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative file path.
 * @param text - File content.
 */
export async function writeSandboxFile(
  sandboxDir: string,
  relativePath: string,
  text: string,
): Promise<void> {
  await writeFile(join(sandboxDir, relativePath), text, 'utf8');
}

/**
 * Repairs the caption in a sandbox exactly as a real agent edit would.
 *
 * @param sandboxDir - Sandbox folder holding `edit.yaml`.
 */
export async function fixCaptionInSandbox(sandboxDir: string): Promise<void> {
  const before = await readSandboxFile(sandboxDir, 'edit.yaml');
  await writeSandboxFile(
    sandboxDir,
    'edit.yaml',
    before.replace(OLD_CAPTION_WORDING, NEW_CAPTION_WORDING),
  );
}

/**
 * One recorded fake runner plus the requests it received, in order.
 */
export interface FakeRunner {
  /** Runner to hand to an adapter factory. */
  runner: CliRunner;
  /** Every request the adapter made, oldest first. */
  calls: CliRunRequest[];
}

/**
 * Creates a fake {@link CliRunner} that records each request and answers
 * through `handler`, which may edit the sandbox (the request `cwd`) to
 * mimic the file changes a real CLI run makes before printing its output.
 *
 * @param handler - Builds one recorded outcome per request.
 * @returns The runner and its call log.
 */
export function fakeRunner(
  handler: (call: CliRunRequest) => Partial<CliRunOutcome> | Promise<Partial<CliRunOutcome>>,
): FakeRunner {
  const calls: CliRunRequest[] = [];
  const runner: CliRunner = async (request) => {
    calls.push(request);
    const partial = await handler(request);
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      ...partial,
    };
  };
  return { runner, calls };
}
