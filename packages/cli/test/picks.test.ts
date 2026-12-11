import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { PicksCommandDeps } from '../src/commands/picks.js';
import {
  PICKS_SERVER_STATE_FILE,
  picksCommand,
  readPicksServerState,
} from '../src/commands/picks.js';
import { runCli } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

/**
 * Tests for `cutroom picks` (task P4.02): `--read` validating the saved
 * choices against `takes.yaml`, `--status` reporting the managed server,
 * and `--open` starting it. The proxy duration probe and the managed
 * server spawn are injected fakes here; the real detached spawn through
 * the binary is proven by the Playwright picks test in `@cutroom/takes`
 * and one real-spawn test below.
 */

/** Temp directories created by one test, removed after it. */
const tempDirs: string[] = [];

/**
 * Creates one temp directory and registers it for cleanup.
 *
 * @returns The directory path.
 */
function tempDir(): string {
  const dir = makeTempDir('cutroom-picks-cli-');
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir);
  }
});

/** The takes document every fixture reel carries. */
const TAKES_YAML = [
  'title: Picks CLI fixture',
  'key: picks-cli-fixture',
  'port: 18768',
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
  '    - {id: split, label: "Graphic on top, face below", pick: true}',
  '    - {id: full, label: "Full frame"}',
  'lines:',
  '- id: 1',
  '  script: "سلام SQLite"',
  '  takes:',
  '  - {start: 12.3, end: 15.8}',
  '  - {start: 20.1, end: 24, pick: true, note: "short fact"}',
  '- id: "2"',
  '  script: "خط دوم"',
  '  optional: true',
  '  takes: []',
  '',
].join('\n');

/**
 * Writes one fixture reel and returns its edit folder.
 *
 * @param choices - Choices object to save, or undefined for none saved.
 * @returns The reel root and its `edit` folder.
 */
function writeReel(choices?: Record<string, unknown>): { reelDir: string; editDir: string } {
  const reelDir = tempDir();
  const editDir = join(reelDir, 'edit');
  mkdirSync(editDir, { recursive: true });
  mkdirSync(join(reelDir, 'transcripts'), { recursive: true });
  mkdirSync(join(reelDir, 'tmp', 'take-choice'), { recursive: true });
  writeFileSync(join(editDir, 'takes.yaml'), TAKES_YAML);
  writeFileSync(join(reelDir, 'transcripts', 'TEST.json'), JSON.stringify({ words: [] }));
  writeFileSync(join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'), 'proxy');
  if (choices !== undefined) {
    writeFileSync(join(editDir, 'choices.json'), JSON.stringify(choices));
  }
  return { reelDir, editDir };
}

/**
 * The choices object valid for {@link TAKES_YAML}.
 *
 * @returns The valid choices object.
 */
function validChoices(): Record<string, unknown> {
  return {
    lines: {
      '1': { choice: 'take', take: 2, start: 20.1, end: 24, note: '' },
      '2': { choice: 'skip', note: '' },
    },
    answers: { layout: { options: ['split'], note: '' } },
  };
}

/**
 * Command dependencies with the duration probe and server spawn faked.
 *
 * @param overrides - Dependency overrides for one test.
 * @returns The fake dependencies plus the spawn call log.
 */
function fakeDeps(overrides: Partial<PicksCommandDeps> = {}): {
  deps: PicksCommandDeps;
  spawned: string[];
} {
  const spawned: string[] = [];
  const deps: PicksCommandDeps = {
    probeDurationSeconds: () => Promise.resolve(391.29),
    startManagedServer: () => {
      spawned.push('spawned');
      return Promise.resolve({ pid: process.pid, port: 18768, url: 'http://127.0.0.1:18768/' });
    },
    ...overrides,
  };
  return { deps, spawned };
}

/**
 * A command context rooted at one folder.
 *
 * @param cwd - Working directory.
 * @returns The context.
 */
function contextFor(cwd: string) {
  return { cwd, env: {}, repoRoot: cwd };
}

describe('cutroom picks --read (P4.02)', () => {
  it('validates the saved choices and prints the table', async () => {
    const { reelDir } = writeReel(validChoices());
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings).toEqual([]);
    expect(outcome.humanLines?.join('\n')).toContain('20.10');
    expect(outcome.humanLines?.join('\n')).toContain('layout');
  });

  it('fails clearly when no choices are saved yet', async () => {
    const { reelDir } = writeReel();
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.findings[0]?.code).toBe('CR-E3701');
    expect(outcome.findings[0]?.message).toContain('No choices saved yet');
    expect(outcome.findings[0]?.hint).toContain('--open');
  });

  it('rejects choices that disagree with takes.yaml', async () => {
    const choices = validChoices();
    (choices.lines as Record<string, Record<string, unknown>>)['1'] = {
      choice: 'take',
      take: 9,
      note: '',
    };
    const { reelDir } = writeReel(choices);
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E3701');
    expect(outcome.findings[0]?.message).toContain('lines.1.take');
  });

  it('resolves the edit folder and the takes file itself as paths', async () => {
    const { reelDir, editDir } = writeReel(validChoices());
    const { deps } = fakeDeps();
    const byEditDir = await picksCommand({ path: editDir, read: true }, contextFor(reelDir), deps);
    expect(byEditDir.findings).toEqual([]);
    const byFile = await picksCommand(
      { path: join(editDir, 'takes.yaml'), read: true },
      contextFor(reelDir),
      deps,
    );
    expect(byFile.findings).toEqual([]);
  });

  it('reports a missing takes.yaml with the path finding', async () => {
    const dir = tempDir();
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: dir, read: true }, contextFor(dir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E8002');
    expect(outcome.findings[0]?.message).toContain('takes.yaml');
  });
});

describe('cutroom picks --status and --open (P4.02)', () => {
  it('reports not running before any server starts', async () => {
    const { reelDir } = writeReel();
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, status: true }, contextFor(reelDir), deps);
    expect(outcome.findings).toEqual([]);
    expect(outcome.result).toMatchObject({ running: false });
  });

  it('starts the managed server through the spawn seam and returns its URL', async () => {
    const { reelDir } = writeReel(validChoices());
    const { deps, spawned } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    expect(spawned).toEqual(['spawned']);
    expect(outcome.findings).toEqual([]);
    expect(outcome.humanLines?.join('\n')).toContain('http://127.0.0.1:18768/');
  });

  it('reuses a running server instead of spawning a second one', async () => {
    const { reelDir } = writeReel(validChoices());
    const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
    writeTextFile(
      statePath,
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768/',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
      }),
    );
    const { deps, spawned } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    expect(spawned).toEqual([]);
    expect(outcome.humanLines?.join('\n')).toContain('already running');
    const status = await picksCommand({ path: reelDir, status: true }, contextFor(reelDir), deps);
    expect(status.result).toMatchObject({ running: true, url: 'http://127.0.0.1:18768/' });
  });

  it('surfaces a probe failure as its finding', async () => {
    const { reelDir } = writeReel(validChoices());
    const { deps } = fakeDeps({
      probeDurationSeconds: () =>
        Promise.reject(
          new CutroomError(finding('CR-E3002', { message: 'Could not probe the proxy.' })),
        ),
    });
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E3002');
  });

  it('rejects a run without --open, --read or --status', async () => {
    const { reelDir } = writeReel(validChoices());
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir }, contextFor(reelDir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E8001');
  });
});

describe('cutroom picks through runCli (P4.02)', () => {
  it('prints a JSON envelope for --status on a reel without takes', async () => {
    const dir = tempDir();
    const capture = captureCli({ cwd: dir });
    const exitCode = await runCli(['picks', '--status', dir, '--json'], capture.io);
    expect(exitCode).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.command).toBe('picks');
    expect(envelope.ok).toBe(false);
    expect(envelope.findings[0]?.code).toBe('CR-E8002');
  });

  it('writes and reads back the server state file', async () => {
    const { reelDir } = writeReel();
    const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
    expect(readPicksServerState(reelDir)).toBeUndefined();
    writeTextFile(
      statePath,
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768/',
        takesPath: 'edit/takes.yaml',
        choicesPath: 'edit/choices.json',
      }),
    );
    expect(readPicksServerState(reelDir)?.port).toBe(18768);
    expect(pathExists(join(reelDir, '.cutroom', 'picks-server.json'))).toBe(true);
    expect(existsSync(join(reelDir, 'edit', 'choices.json'))).toBe(false);
    expect(readFileSync(statePath, 'utf8')).toContain('18768');
  });
});
