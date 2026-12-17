import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { PicksCommandDeps } from '../src/commands/picks.js';
import {
  PICKS_SERVER_STATE_FILE,
  hashTakesDocumentText,
  picksCommand,
  readPicksServerState,
  servePicksCommand,
  waitForManagedPicksServer,
  writePicksServerState,
} from '../src/commands/picks.js';
import {
  acquirePicksServerLock,
  probePicksServerHealth,
  removePicksServerState,
  spawnManagedPicksServer,
} from '../src/commands/picks-server.js';
import { runCli } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  removeTempDir,
  writeTextFile,
} from './support.js';

/**
 * Tests for `cutwright picks` (task P4.02): `--read` validating the saved
 * choices against `takes.yaml`, `--status` reporting the managed server,
 * and `--open` starting it. The proxy duration probe and the managed
 * server spawn are injected fakes here; the real detached spawn through
 * the binary is proven by the Playwright picks test in `@cutwright/takes`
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
  const dir = makeTempDir('cutwright-picks-cli-');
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
    // The fake servers in these tests always serve the fixture document.
    probeServerHealth: () => Promise.resolve(hashTakesDocumentText(TAKES_YAML)),
    startManagedServer: (request) => {
      spawned.push('spawned');
      return Promise.resolve({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768/',
        takesPath: request.takesPath,
        choicesPath: join(request.reelDir, 'edit', 'choices.json'),
      });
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

/**
 * Replaces the fixture proxy stand-in with a real tiny video (testsrc
 * plus a sine tone), so the real ffprobe probe and clip rendering run.
 *
 * @param reelDir - Fixture reel root.
 */
function writeRealProxy(reelDir: string): void {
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
      'testsrc=size=320x568:rate=10:duration=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=30',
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
      join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'),
    ],
    { stdio: 'pipe' },
  );
}

/**
 * Polls until a file exists or the deadline passes.
 *
 * @param path - File to wait for.
 */
async function waitForFile(path: string): Promise<void> {
  const deadlineMs = Date.now() + 20_000;
  while (Date.now() < deadlineMs) {
    if (existsSync(path)) {
      return;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 50);
    });
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe('cutwright picks --read (P4.02)', () => {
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
    expect(outcome.findings[0]?.message).toContain('lines.1');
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

  it('rejects saved choices that are not valid JSON', async () => {
    const { reelDir, editDir } = writeReel();
    writeFileSync(join(editDir, 'choices.json'), 'not json');
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E3701');
    expect(outcome.findings[0]?.message).toContain('not valid JSON');
  });

  it('validates choices even when the transcript file is gone', async () => {
    const { reelDir } = writeReel(validChoices());
    rmSync(join(reelDir, 'transcripts', 'TEST.json'));
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, read: true }, contextFor(reelDir), deps);
    expect(outcome.findings).toEqual([]);
  });

  it('fails the serve path with a finding when the transcript is gone', async () => {
    const { reelDir } = writeReel(validChoices());
    rmSync(join(reelDir, 'transcripts', 'TEST.json'));
    const { deps } = fakeDeps();
    const caught = await servePicksCommand({ path: reelDir }, contextFor(reelDir), deps).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E3701');
      expect(caught.finding.message).toContain('transcript');
      expect(caught.finding.hint).toContain('Regenerate the transcript');
    }
  });

  it('reports a missing takes.yaml with the path finding', async () => {
    const dir = tempDir();
    const { deps } = fakeDeps();
    const outcome = await picksCommand({ path: dir, read: true }, contextFor(dir), deps);
    expect(outcome.findings[0]?.code).toBe('CR-E8002');
    expect(outcome.findings[0]?.message).toContain('takes.yaml');
  });
});

describe('cutwright picks --status and --open (P4.02)', () => {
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
    const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
    writeTextFile(
      statePath,
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
      }),
    );
    const { deps, spawned } = fakeDeps();
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    expect(spawned).toEqual([]);
    expect(outcome.humanLines?.join('\n')).toContain('already running');
    const status = await picksCommand({ path: reelDir, status: true }, contextFor(reelDir), deps);
    expect(status.result).toMatchObject({ running: true, url: 'http://127.0.0.1:18768' });
  });

  it('restarts a stale server that serves a different takes document', async () => {
    const { reelDir } = writeReel(validChoices());
    const staleHash = 'b'.repeat(64);
    writeTextFile(
      join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE),
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: staleHash,
      }),
    );
    const stopped: number[] = [];
    let alive = true;
    const { deps, spawned } = fakeDeps({
      probeServerHealth: () => Promise.resolve(staleHash),
      isProcessAlive: () => alive,
      stopProcess: (pid) => {
        stopped.push(pid);
        alive = false;
      },
    });
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    expect(stopped).toEqual([process.pid]);
    expect(spawned).toEqual(['spawned']);
    expect(outcome.humanLines?.join('\n')).toContain('http://127.0.0.1:18768/');
  });

  it('does not reuse or stop a recorded pid whose server does not answer', async () => {
    const { reelDir } = writeReel(validChoices());
    writeTextFile(
      join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE),
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
      }),
    );
    const stopped: number[] = [];
    const { deps, spawned } = fakeDeps({
      probeServerHealth: () => Promise.resolve(undefined),
      isProcessAlive: () => true,
      stopProcess: (pid) => {
        stopped.push(pid);
      },
    });
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    // A recycled pid must never be killed: only a server that answered
    // as ours is stopped, so this one is simply not reused.
    expect(stopped).toEqual([]);
    expect(spawned).toEqual(['spawned']);
    expect(outcome.findings).toEqual([]);
  });

  it('waits on a still-starting server instead of spawning a duplicate', async () => {
    const { reelDir } = writeReel(validChoices());
    const readyState = {
      pid: process.pid,
      port: 18768,
      url: 'http://127.0.0.1:18768',
      takesPath: join(reelDir, 'edit', 'takes.yaml'),
      choicesPath: join(reelDir, 'edit', 'choices.json'),
      takesHash: hashTakesDocumentText(TAKES_YAML),
    };
    writeTextFile(
      join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE),
      JSON.stringify({ ...readyState, starting: true }),
    );
    // The child finishes rendering shortly after the second --open
    // arrives and records its ready state; it is not listening yet,
    // so its health probe would fail if it were asked.
    void (async () => {
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 150);
      });
      await writePicksServerState(reelDir, readyState);
    })();
    const { deps, spawned } = fakeDeps({
      isProcessAlive: () => true,
      probeServerHealth: () =>
        Promise.resolve(
          readPicksServerState(reelDir)?.starting === true
            ? undefined
            : hashTakesDocumentText(TAKES_YAML),
        ),
    });
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps);
    expect(spawned).toEqual([]);
    expect(outcome.findings).toEqual([]);
    expect(outcome.result).toMatchObject({ reused: true, url: 'http://127.0.0.1:18768' });
    expect(outcome.humanLines?.join('\n')).toContain('already running');
  });

  it('reports a still-starting server as starting, not as not running', async () => {
    const { reelDir } = writeReel();
    writeTextFile(
      join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE),
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
        starting: true,
      }),
    );
    const { deps } = fakeDeps({
      isProcessAlive: () => true,
      probeServerHealth: () => Promise.resolve(undefined),
    });
    const outcome = await picksCommand({ path: reelDir, status: true }, contextFor(reelDir), deps);
    expect(outcome.result).toMatchObject({
      running: false,
      starting: true,
      pid: process.pid,
      url: 'http://127.0.0.1:18768',
    });
    expect(outcome.humanLines?.join('\n')).toContain('starting');
  });

  it('two concurrent --open calls spawn exactly one server', async () => {
    const { reelDir } = writeReel(validChoices());
    let spawnCount = 0;
    const { deps } = fakeDeps({
      isProcessAlive: () => true,
      startManagedServer: async (request) => {
        spawnCount += 1;
        // Simulate a slow first startup: without the ownership lock
        // the second --open would also pass the absent check here
        // and spawn a duplicate rendering the same clips.
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, 200);
        });
        const state = {
          pid: process.pid,
          port: 18768,
          url: 'http://127.0.0.1:18768',
          takesPath: request.takesPath,
          choicesPath: join(request.reelDir, 'edit', 'choices.json'),
          takesHash: hashTakesDocumentText(TAKES_YAML),
          ...(request.instanceId === undefined ? {} : { instanceId: request.instanceId }),
        };
        await writePicksServerState(reelDir, state);
        return state;
      },
    });
    const [first, second] = await Promise.all([
      picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps),
      picksCommand({ path: reelDir, open: true }, contextFor(reelDir), deps),
    ]);
    expect(spawnCount).toBe(1);
    expect(first.findings).toEqual([]);
    expect(second.findings).toEqual([]);
    const reusedFlags = [first.result, second.result]
      .map((result) => (result as { reused?: boolean }).reused)
      .sort();
    expect(reusedFlags).toEqual([false, true]);
  });

  it('keeps server state another instance owns during cleanup', async () => {
    const { reelDir } = writeReel();
    await writePicksServerState(reelDir, {
      pid: process.pid,
      port: 18768,
      url: 'http://127.0.0.1:18768',
      takesPath: join(reelDir, 'edit', 'takes.yaml'),
      choicesPath: join(reelDir, 'edit', 'choices.json'),
      instanceId: 'owner-instance',
    });
    const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
    // A cleanup naming a different instance (recycled pid) must not
    // delete the current owner's record; only its own instance may.
    await removePicksServerState(reelDir, process.pid, 'other-instance');
    expect(existsSync(statePath)).toBe(true);
    await removePicksServerState(reelDir, process.pid, 'owner-instance');
    expect(existsSync(statePath)).toBe(false);
  });

  it('health answers prove the recorded instance before reuse', async () => {
    const { reelDir } = writeReel();
    let payload: Record<string, unknown> = {};
    const fakeServer = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(`${JSON.stringify(payload)}\n`);
    });
    await new Promise<void>((resolvePromise) => {
      fakeServer.listen(0, '127.0.0.1', resolvePromise);
    });
    try {
      const address = fakeServer.address();
      if (address === null || typeof address === 'string') {
        throw new Error('fake health server has no port');
      }
      const state = {
        pid: process.pid,
        port: address.port,
        url: `http://127.0.0.1:${String(address.port)}`,
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
        instanceId: 'owner-instance',
      };
      // Wrong instance on the port: never the recorded server.
      payload = {
        ok: true,
        port: address.port,
        pid: process.pid,
        instanceId: 'someone-else',
        takesHash: state.takesHash,
      };
      expect(await probePicksServerHealth(state)).toBeUndefined();
      // Right instance but a recycled pid: still not proven.
      payload = {
        ok: true,
        port: address.port,
        pid: process.pid + 4242,
        instanceId: 'owner-instance',
        takesHash: state.takesHash,
      };
      expect(await probePicksServerHealth(state)).toBeUndefined();
      // The recorded instance itself answers with its hash.
      payload = {
        ok: true,
        port: address.port,
        pid: process.pid,
        instanceId: 'owner-instance',
        takesHash: state.takesHash,
      };
      expect(await probePicksServerHealth(state)).toBe(state.takesHash);
    } finally {
      await new Promise<void>((resolvePromise) => {
        fakeServer.close(() => {
          resolvePromise();
        });
      });
    }
  });

  it('the reel ownership lock admits one startup at a time', async () => {
    const { reelDir } = writeReel();
    const first = await acquirePicksServerLock(reelDir);
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 80);
    const blocked = await acquirePicksServerLock(reelDir, {
      signal: controller.signal,
      isProcessAlive: () => true,
    }).catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(CutwrightError);
    if (blocked instanceof CutwrightError) {
      expect(blocked.finding.code).toBe('CR-E8004');
    }
    await first.release();
    const second = await acquirePicksServerLock(reelDir);
    await second.release();
    // Releasing twice never deletes a later holder's lock file.
    await first.release();
  });

  it('surfaces a probe failure as its finding', async () => {
    const { reelDir } = writeReel(validChoices());
    const { deps } = fakeDeps({
      probeDurationSeconds: () =>
        Promise.reject(
          new CutwrightError(finding('CR-E3002', { message: 'Could not probe the proxy.' })),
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

describe('cutwright picks managed server, real spawn (P4.02)', () => {
  it('reports a stale state file as not running', async () => {
    const { reelDir } = writeReel();
    writeTextFile(
      join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE),
      JSON.stringify({
        pid: 999_999,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
      }),
    );
    const { deps } = fakeDeps({ isProcessAlive: () => false });
    const outcome = await picksCommand({ path: reelDir, status: true }, contextFor(reelDir), deps);
    expect(outcome.result).toMatchObject({ running: false });
    expect(outcome.humanLines?.join('\n')).toContain('not running');
    // The gate state is always reported, even with no server running.
    expect(outcome.humanLines?.join('\n')).toContain('No choices saved yet');
  });

  it('waits while a slow-starting child renders, and fails with the log hint when it dies', async () => {
    const { reelDir } = writeReel();
    const logPath = join(reelDir, '.cutwright', 'picks-server.log');
    const baseState = {
      pid: 424242,
      port: 18768,
      url: 'http://127.0.0.1:18768',
      takesPath: join(reelDir, 'edit', 'takes.yaml'),
      choicesPath: join(reelDir, 'edit', 'choices.json'),
      takesHash: hashTakesDocumentText(TAKES_YAML),
    };
    // The child records a starting state, renders far longer than any
    // old fixed startup timeout, then records its ready state.
    void (async () => {
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 120);
      });
      await writePicksServerState(reelDir, { ...baseState, starting: true });
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 250);
      });
      await writePicksServerState(reelDir, baseState);
    })();
    const state = await waitForManagedPicksServer({
      reelDir,
      childPid: 424242,
      logPath,
      isChildAlive: () => true,
      pollIntervalMs: 10,
    });
    expect(state.starting).toBeUndefined();
    expect(state.pid).toBe(424242);

    let alive = true;
    setTimeout(() => {
      alive = false;
    }, 60);
    const failure = await waitForManagedPicksServer({
      reelDir,
      childPid: 777777,
      logPath,
      isChildAlive: () => alive,
      pollIntervalMs: 10,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    if (failure instanceof CutwrightError) {
      expect(failure.finding.code).toBe('CR-E2001');
      expect(failure.finding.hint).toContain(logPath);
    }
  });

  it('the serve entry builds the page and clips, then stops on abort', async () => {
    const { reelDir, editDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    const controller = new AbortController();
    const { deps } = fakeDeps({
      acquireHeavyLock: () => Promise.resolve({ release: () => Promise.resolve() }),
    });
    const serving = servePicksCommand(
      { path: reelDir },
      { ...contextFor(reelDir), signal: controller.signal },
      deps,
    );
    const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
    await waitForFile(statePath);
    // The starting state lands before rendering; wait for the ready one.
    while (readPicksServerState(reelDir)?.starting === true) {
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 50);
      });
    }
    const state = readPicksServerState(reelDir);
    expect(state?.url).toBe('http://127.0.0.1:18768');
    expect(state?.takesHash).toBe(hashTakesDocumentText(TAKES_YAML));
    expect(existsSync(join(reelDir, 'tmp', 'take-choice', 'manifest.json'))).toBe(true);
    expect(existsSync(join(editDir, 'picks.html'))).toBe(true);
    expect(existsSync(join(reelDir, 'tmp', 'take-choice', 'clips'))).toBe(true);
    controller.abort();
    const outcome = await serving;
    expect(outcome.findings).toEqual([]);
    // The state file is removed when the server stops.
    expect(existsSync(statePath)).toBe(false);
  }, 20_000);

  it('closes the listening server and removes state when the ready write fails', async () => {
    const { reelDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    let writes = 0;
    const { deps } = fakeDeps({
      acquireHeavyLock: () => Promise.resolve({ release: () => Promise.resolve() }),
      writeServerState: async (stateReelDir, state) => {
        writes += 1;
        if (writes > 1) {
          throw new Error('disk full');
        }
        await writePicksServerState(stateReelDir, state);
      },
    });
    const caught = await servePicksCommand({ path: reelDir }, contextFor(reelDir), deps).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toContain('disk full');
    }
    // No starting state survives, and nothing keeps listening on the
    // port (the process must be able to exit).
    expect(readPicksServerState(reelDir)).toBeUndefined();
    await expect(
      fetch('http://127.0.0.1:18768/health', { signal: AbortSignal.timeout(1_000) }),
    ).rejects.toThrow();
  }, 20_000);

  it('wraps an artifact write failure in a finding and removes the starting state', async () => {
    const { reelDir } = writeReel(validChoices());
    // The manifest path is a directory, so the atomic rename fails.
    mkdirSync(join(reelDir, 'tmp', 'take-choice', 'manifest.json'), { recursive: true });
    const { deps } = fakeDeps();
    const caught = await servePicksCommand({ path: reelDir }, contextFor(reelDir), deps).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E8004');
      expect(caught.finding.message).toContain('manifest.json');
    }
    expect(readPicksServerState(reelDir)).toBeUndefined();
  });

  it('records the starting state before the probe, so a concurrent --open waits', async () => {
    const { reelDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    let releaseProbe = (): void => undefined;
    const probeGate = new Promise<void>((resolvePromise) => {
      releaseProbe = resolvePromise;
    });
    const controller = new AbortController();
    const { deps } = fakeDeps({
      acquireHeavyLock: () => Promise.resolve({ release: () => Promise.resolve() }),
      probeDurationSeconds: async () => {
        await probeGate;
        return 391.29;
      },
    });
    const serving = servePicksCommand(
      { path: reelDir },
      { ...contextFor(reelDir), signal: controller.signal },
      deps,
    );
    let secondOutcome: Promise<Awaited<ReturnType<typeof picksCommand>>> | undefined;
    try {
      const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
      // The probe is still blocked: the starting state must already be
      // on disk, or a second --open would read "absent" and spawn a
      // duplicate rendering the same clips on the same port.
      await waitForFile(statePath);
      expect(readPicksServerState(reelDir)).toMatchObject({
        starting: true,
        pid: process.pid,
      });
      const second = fakeDeps({ isProcessAlive: () => true });
      let secondSettled = false;
      secondOutcome = picksCommand(
        { path: reelDir, open: true },
        contextFor(reelDir),
        second.deps,
      ).then((outcome) => {
        secondSettled = true;
        return outcome;
      });
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 300);
      });
      expect(secondSettled).toBe(false);
      expect(second.spawned).toEqual([]);
      releaseProbe();
      const outcome = await secondOutcome;
      expect(outcome.findings).toEqual([]);
      expect(outcome.result).toMatchObject({ reused: true });
      expect(second.spawned).toEqual([]);
    } finally {
      releaseProbe();
      controller.abort();
      await serving.catch(() => undefined);
    }
  }, 30_000);

  it('wraps a picks server log setup failure in CR-E8004', async () => {
    const { reelDir } = writeReel();
    writeFileSync(join(reelDir, '.cutwright'), 'a file, not a folder');
    const caught = await spawnManagedPicksServer({
      takesPath: join(reelDir, 'edit', 'takes.yaml'),
      reelDir,
    }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E8004');
      expect(caught.finding.message).toContain('picks-server.log');
    }
  });

  it('wraps a state-file removal failure in CR-E8004', async () => {
    const { reelDir } = writeReel();
    await writePicksServerState(reelDir, {
      pid: process.pid,
      port: 18768,
      url: 'http://127.0.0.1:18768',
      takesPath: join(reelDir, 'edit', 'takes.yaml'),
      choicesPath: join(reelDir, 'edit', 'choices.json'),
    });
    const stateDir = join(reelDir, '.cutwright');
    chmodSync(stateDir, 0o500);
    try {
      const caught = await removePicksServerState(reelDir, process.pid).catch(
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(CutwrightError);
      if (caught instanceof CutwrightError) {
        expect(caught.finding.code).toBe('CR-E8004');
        expect(caught.finding.message).toContain(PICKS_SERVER_STATE_FILE);
      }
    } finally {
      chmodSync(stateDir, 0o700);
    }
  });

  it('fails with the log hint when the serve bin cannot be spawned', async () => {
    const { reelDir } = writeReel();
    const caught = await spawnManagedPicksServer(
      { takesPath: join(reelDir, 'edit', 'takes.yaml'), reelDir },
      { binPath: join(reelDir, 'no-such-bin') },
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E2001');
      expect(caught.finding.hint).toContain('picks-server.log');
    }
    const logPath = join(reelDir, '.cutwright', 'picks-server.log');
    expect(readFileSync(logPath, 'utf8')).toContain('could not spawn');
  });

  it('refuses to render clips from a 4K proxy', async () => {
    const { reelDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    let heavyAcquired = false;
    const { deps } = fakeDeps({
      probeProxyDimensions: () => Promise.resolve({ width: 3840, height: 2160 }),
      acquireHeavyLock: () => {
        heavyAcquired = true;
        return Promise.resolve({ release: () => Promise.resolve() });
      },
    });
    const caught = await servePicksCommand({ path: reelDir }, contextFor(reelDir), deps).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E3701');
      expect(caught.finding.message).toContain('4K');
    }
    // Refused before any render (and before taking the heavy lock).
    expect(heavyAcquired).toBe(false);
    expect(existsSync(join(reelDir, 'tmp', 'take-choice', 'clips', '1-01-001190-001620.mp4'))).toBe(
      false,
    );
    expect(readPicksServerState(reelDir)).toBeUndefined();
  });

  it('holds the heavy lock across the clip render', async () => {
    const { reelDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    const events: string[] = [];
    let clipsExistedAtRelease = false;
    const firstClipPath = join(reelDir, 'tmp', 'take-choice', 'clips', '1-01-001190-001620.mp4');
    const { deps } = fakeDeps({
      probeProxyDimensions: () => Promise.resolve({ width: 320, height: 568 }),
      acquireHeavyLock: () => {
        events.push('acquired');
        return Promise.resolve({
          release: () => {
            events.push('released');
            clipsExistedAtRelease = existsSync(firstClipPath);
            return Promise.resolve();
          },
        });
      },
    });
    const controller = new AbortController();
    const serving = servePicksCommand(
      { path: reelDir },
      { ...contextFor(reelDir), signal: controller.signal },
      deps,
    );
    try {
      const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
      await waitForFile(statePath);
      while (readPicksServerState(reelDir)?.starting === true) {
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, 50);
        });
      }
      expect(readPicksServerState(reelDir)?.starting).toBeUndefined();
      expect(events).toEqual(['acquired', 'released']);
      // The lock was still held when the rendered clip landed.
      expect(clipsExistedAtRelease).toBe(true);
    } finally {
      controller.abort();
      await serving.catch(() => undefined);
    }
  });

  it('--open spawns the real managed server through the bin', async () => {
    const { reelDir } = writeReel(validChoices());
    writeRealProxy(reelDir);
    const outcome = await picksCommand({ path: reelDir, open: true }, contextFor(reelDir));
    expect(outcome.findings).toEqual([]);
    expect(outcome.humanLines?.join('\n')).toContain('http://127.0.0.1:18768');
    const state = readPicksServerState(reelDir);
    expect(state).toBeDefined();
    try {
      const pageResponse = await fetch(state?.url ?? '');
      expect(pageResponse.status).toBe(200);
      expect(await pageResponse.text()).toContain('Choose the takes');
    } finally {
      if (state !== undefined) {
        process.kill(state.pid, 'SIGTERM');
      }
    }
    await waitForFile(join(reelDir, '.cutwright', 'picks-server.log')).catch(() => undefined);
    const deadlineMs = Date.now() + 10_000;
    while (
      Date.now() < deadlineMs &&
      existsSync(join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE))
    ) {
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 50);
      });
    }
    expect(existsSync(join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE))).toBe(false);
    // The real spawn renders under the shared heavy lock, which a
    // parallel real-world test may legitimately hold for a while.
  }, 60_000);
});

describe('cutwright picks through runCli (P4.02)', () => {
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

  it('writes and reads back the server state file', () => {
    const { reelDir } = writeReel();
    const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
    expect(readPicksServerState(reelDir)).toBeUndefined();
    writeTextFile(
      statePath,
      JSON.stringify({
        pid: process.pid,
        port: 18768,
        url: 'http://127.0.0.1:18768',
        takesPath: join(reelDir, 'edit', 'takes.yaml'),
        choicesPath: join(reelDir, 'edit', 'choices.json'),
        takesHash: hashTakesDocumentText(TAKES_YAML),
      }),
    );
    expect(readPicksServerState(reelDir)?.port).toBe(18768);
    // Out-of-range ports and non-loopback URLs are not a server state.
    for (const invalid of [
      { ...(JSON.parse(readFileSync(statePath, 'utf8')) as object), port: 70000 },
      {
        ...(JSON.parse(readFileSync(statePath, 'utf8')) as object),
        url: 'https://127.0.0.1:18768',
      },
      {
        // A URL with no explicit port cannot prove it names this state.
        ...(JSON.parse(readFileSync(statePath, 'utf8')) as object),
        url: 'http://127.0.0.1',
      },
      { ...(JSON.parse(readFileSync(statePath, 'utf8')) as object), pid: -3 },
    ]) {
      writeTextFile(statePath, JSON.stringify(invalid));
      expect(readPicksServerState(reelDir)).toBeUndefined();
    }
    expect(pathExists(join(reelDir, '.cutwright', 'picks-server.json'))).toBe(true);
    expect(existsSync(join(reelDir, 'edit', 'choices.json'))).toBe(false);
    expect(readFileSync(statePath, 'utf8')).toContain('18768');
  });

  it('verifies the health payload ok flag and port before trusting it', async () => {
    let payload: Record<string, unknown> = { ok: true, port: 1, takesHash: 'a'.repeat(64) };
    const fake = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolvePromise) => {
      fake.listen(0, '127.0.0.1', resolvePromise);
    });
    try {
      const address = fake.address();
      if (address === null || typeof address === 'string') {
        throw new Error('fake health server has no port');
      }
      const state = {
        pid: 1,
        port: address.port,
        url: `http://127.0.0.1:${String(address.port)}`,
        takesPath: '/reel/edit/takes.yaml',
        choicesPath: '/reel/edit/choices.json',
      };
      // Wrong port in the payload: not the server this state names.
      expect(await probePicksServerHealth(state)).toBeUndefined();
      payload = { ok: false, port: address.port, takesHash: 'a'.repeat(64) };
      expect(await probePicksServerHealth(state)).toBeUndefined();
      payload = { ok: true, port: address.port, takesHash: 'a'.repeat(64) };
      expect(await probePicksServerHealth(state)).toBe('a'.repeat(64));
    } finally {
      await new Promise<void>((resolvePromise) => {
        fake.close(() => {
          resolvePromise();
        });
      });
    }
  });
});
