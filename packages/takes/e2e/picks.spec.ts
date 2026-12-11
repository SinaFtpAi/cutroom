import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

/**
 * End-to-end picks gate test (task P4.02, the Done-when): the real
 * `cutroom picks --open` binary starts the managed server, the
 * browser picks two takes and saves, and `cutroom picks --read`
 * then validates the saved choices against takes.yaml. The proxy is
 * a tiny generated clip (testsrc plus a sine tone), so clip
 * rendering runs the real ffmpeg path. The server child is stopped
 * by its exact pid from the state file.
 */

/** Path of the committed cutroom binary, two levels up from this spec. */
const BIN_PATH = join(fileURLToPath(new URL('.', import.meta.url)), '../../cli/bin/cutroom');

/**
 * Allocates a currently-free loopback port for the fixture server, so
 * the spec never depends on one hard-coded port being free.
 *
 * @returns A free port number.
 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolvePromise) => {
    probe.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = probe.address();
  if (address === null || typeof address === 'string') {
    throw new Error('could not allocate a free port');
  }
  const port = address.port;
  await new Promise<void>((resolvePromise) => {
    probe.close(() => {
      resolvePromise();
    });
  });
  return port;
}

/** The takes document of the fixture reel (port filled in by beforeAll). */
const TAKES_YAML_TEMPLATE = [
  'title: Picks e2e reel',
  'key: picks-e2e-reel',
  'port: __PICKS_PORT__',
  'source: footage/TEST.MOV',
  'proxy: tmp/take-choice/proxy.mp4',
  'transcript: transcripts/TEST.json',
  'handles: 0.4',
  'region_pad: 2',
  'intro: Pick one take per line.',
  'questions:',
  '  - id: layout',
  '    text: Which layout for the graphics?',
  '    options:',
  '      - {id: split, label: "Graphic on top, face below", pick: true}',
  '      - {id: full, label: "Full frame"}',
  'lines:',
  '  - id: 1',
  '    script: "First fixture line"',
  '    takes:',
  '      - {start: 1, end: 2.5}',
  '      - {start: 3, end: 4.5, pick: true, note: "suggested"}',
  '  - id: 2',
  '    script: "Second fixture line"',
  '    takes:',
  '      - {start: 5, end: 6.5, pick: true}',
  '      - {start: 7, end: 8.5}',
  '',
].join('\n');

/** Fixture reel root, server pid and URL, filled by `beforeAll`. */
let reelDir = '';
let serverPid = 0;
let serverUrl = '';

/**
 * Runs one command and resolves with its exit code and output.
 *
 * @param program - Program to run.
 * @param args - Arguments.
 * @param cwd - Working directory.
 * @returns Exit code, stdout and stderr.
 */
function runProgram(
  program: string,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(program, args, { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code: number | null) => {
      resolvePromise({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Polls a condition until it holds or the deadline passes.
 *
 * @param check - True once ready.
 * @param description - What is being waited for.
 */
async function waitFor(check: () => boolean, description: string): Promise<void> {
  const deadlineMs = Date.now() + 30_000;
  while (Date.now() < deadlineMs) {
    if (check()) {
      return;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 100);
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  reelDir = mkdtempSync(join(tmpdir(), 'cutroom-picks-e2e-'));
  const editDir = join(reelDir, 'edit');
  mkdirSync(editDir, { recursive: true });
  mkdirSync(join(reelDir, 'transcripts'), { recursive: true });
  const proxyDir = join(reelDir, 'tmp', 'take-choice');
  mkdirSync(proxyDir, { recursive: true });
  const takesYaml = TAKES_YAML_TEMPLATE.replace('__PICKS_PORT__', String(await freePort()));
  writeFileSync(join(editDir, 'takes.yaml'), takesYaml);
  writeFileSync(
    join(reelDir, 'transcripts', 'TEST.json'),
    JSON.stringify({
      words: [
        { text: 'First', start: 1.1, end: 1.4 },
        { text: 'fixture', start: 1.5, end: 1.9 },
        { text: 'line', start: 2.0, end: 2.4 },
        { text: 'Second', start: 5.1, end: 5.5 },
      ],
    }),
  );
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x568:rate=10:duration=12',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=12',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      join(proxyDir, 'proxy.mp4'),
    ],
    { stdio: 'pipe' },
  );

  const opened = await runProgram(BIN_PATH, ['picks', reelDir, '--open'], reelDir);
  expect(opened.exitCode, opened.stderr).toBe(0);

  // Record the pid before asserting on output, so afterAll can always
  // stop the managed server even when an assertion below fails.
  const statePath = join(reelDir, '.cutroom', 'picks-server.json');
  await waitFor(() => existsSync(statePath), 'the managed server state file');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { pid: number; url: string };
  serverPid = state.pid;
  serverUrl = state.url;
  expect(opened.stdout).toContain(serverUrl);
});

test.afterAll(async () => {
  if (serverPid > 0) {
    process.kill(serverPid, 'SIGTERM');
    await waitFor(
      () => !existsSync(join(reelDir, '.cutroom', 'picks-server.json')),
      'the managed server to stop and remove its state',
    ).catch(() => undefined);
  }
  rmSync(reelDir, { recursive: true, force: true });
});

test('picks two takes on the page and saves the choices', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Choose the takes' })).toBeVisible();
  await expect(page.locator('#line-1')).toBeVisible();

  // The agent's suggested picks are badged and pre-selected, and the
  // transcript excerpt of take 1 is on the page.
  await expect(page.getByText("Agent's pick").first()).toBeVisible();
  await expect(page.locator('#line-1 .transcript').first()).toContainText('First fixture');
  await expect(page.locator('input[name="1"][value="take-2"]')).toBeChecked();
  await expect(page.locator('input[name="2"][value="take-1"]')).toBeChecked();
  await expect(page.locator('input[name="question-layout"][value="split"]')).toBeChecked();

  // Pick the non-suggested take on both lines, so the save below
  // fails if clicking another take does not take effect.
  await page.locator('input[name="1"][value="take-1"]').check();
  await page.locator('input[name="2"][value="take-2"]').check();
  await page.locator('#note-1').fill('first take reads cleaner');
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText('All 2 lines saved');

  const saved = JSON.parse(readFileSync(join(reelDir, 'edit', 'choices.json'), 'utf8')) as {
    lines: Record<string, { choice: string; take?: number; note: string }>;
  };
  expect(saved.lines['1']).toMatchObject({
    choice: 'take',
    take: 1,
    note: 'first take reads cleaner',
  });
  expect(saved.lines['2']).toMatchObject({ choice: 'take', take: 2 });
});

test('other range, skip and a changed question save and validate', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();

  await page.locator('input[name="1"][value="other"]').check();
  await page.locator('#other-1').fill('1.20 - 2.10');
  await page.locator('input[name="2"][value="skip"]').check();
  await page.locator('input[name="question-layout"][value="full"]').check();
  await page.locator('#question-note-layout').fill('full frame this time');
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText('All 2 lines saved');

  const saved = JSON.parse(readFileSync(join(reelDir, 'edit', 'choices.json'), 'utf8')) as {
    lines: Record<string, { choice: string; start?: number; end?: number }>;
    answers: Record<string, { options: string[]; note: string }>;
  };
  expect(saved.lines['1']).toMatchObject({ choice: 'other', start: 1.2, end: 2.1 });
  expect(saved.lines['2']).toMatchObject({ choice: 'skip' });
  expect(saved.answers.layout).toEqual({ options: ['full'], note: 'full frame this time' });

  const read = await runProgram(BIN_PATH, ['picks', reelDir, '--read'], reelDir);
  expect(read.exitCode, read.stderr).toBe(0);
  expect(read.stdout).toContain('other');
  expect(read.stdout).toContain('full');
});

test('a refused save shows the server reason with a single period', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();
  // The server refuses the save with a reason that already ends in a
  // period; the page must not add a second one after it.
  await page.route('**/choices', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'text/plain',
      body: 'The choices file could not be saved.',
    });
  });
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText(
    'Save failed (500): The choices file could not be saved. Your choices are still on this page. Try again.',
  );
});

test('cutroom picks --read validates the saved choices past the gate', async () => {
  const read = await runProgram(BIN_PATH, ['picks', reelDir, '--read'], reelDir);
  expect(read.exitCode, read.stderr).toBe(0);
  // Line 1 is now the typed other range 1.20 to 2.10: length 0.90.
  expect(read.stdout).toContain('0.90');
  expect(read.stdout).toContain('full frame this time');
});
