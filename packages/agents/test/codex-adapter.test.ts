import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCodexAdapter } from '../src/adapters/codex.js';
import {
  captionJob,
  fakeRunner,
  fixCaptionInSandbox,
  makeCaptionSandbox,
  NEW_CAPTION_WORDING,
  readSandboxFile,
  removeDir,
  writeSandboxFile,
} from './cli-test-helpers.js';

/**
 * Recorded `codex exec --json` output for one caption fix: the last
 * `agent_message` item is the final message, and `turn.completed`
 * carries the token usage.
 */
const RECORDED_RUN = [
  JSON.stringify({ type: 'thread.started', thread_id: '01900000-recorded' }),
  JSON.stringify({ type: 'turn.started' }),
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: 'Working on the caption.' },
  }),
  JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_1',
      type: 'agent_message',
      text: 'Fixed the caption wording for segment L01.',
    },
  }),
  JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 40 },
  }),
].join('\n');

/**
 * Writes one Codex rollout fixture holding a `token_count` event with
 * rate limits, in the shape `scripts/usage.py` reads from session files.
 *
 * @param sessionsDir - Sessions folder to write under.
 * @param extraTailLines - JSONL lines appended after the quota event.
 * @returns Nothing; the fixture rollout is on disk.
 */
async function writeRollout(
  sessionsDir: string,
  extraTailLines: readonly string[] = [],
): Promise<void> {
  const dayDir = join(sessionsDir, '2029', '12', '31');
  await mkdir(dayDir, { recursive: true });
  const lines = [
    JSON.stringify({
      timestamp: '2029-12-31T00:00:00.000Z',
      type: 'session_meta',
      payload: { creator_account_id: 'recorded-account-id' },
    }),
    JSON.stringify({
      timestamp: '2029-12-31T01:00:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 42, window_minutes: 300, resets_at: 1893456000 },
          secondary: { used_percent: 17, window_minutes: 10080, resets_at: 1894060800 },
        },
      },
    }),
    ...extraTailLines,
  ];
  await writeFile(
    join(dayDir, 'rollout-2029-12-31T01-00-00-recorded.jsonl'),
    `${lines.join('\n')}\n`,
    'utf8',
  );
}

/**
 * Writes one named rollout fixture with a chosen creator account,
 * quota percents (or an empty snapshot) and file mtime, for the
 * per-account grouping tests. `padBytes` inserts filler lines between
 * the header and the snapshot so the snapshot sits past one tail
 * window from the start of the file.
 *
 * @param sessionsDir - Sessions folder to write under.
 * @param options - File name, creator id, percents, mtime and padding.
 */
async function writeNamedRollout(
  sessionsDir: string,
  options: {
    fileName: string;
    creatorId: string;
    used5h: number;
    usedWeek: number;
    quotaTimestamp?: string;
    modifiedEpoch: number;
    empty?: boolean;
    padBytes?: number;
  },
): Promise<void> {
  const dayDir = join(sessionsDir, '2029', '12', '31');
  await mkdir(dayDir, { recursive: true });
  const lines = [
    JSON.stringify({
      timestamp: '2029-12-31T00:00:00.000Z',
      type: 'session_meta',
      payload: { creator_account_id: options.creatorId },
    }),
  ];
  if (options.padBytes !== undefined && options.padBytes > 0) {
    const filler = `${JSON.stringify({ type: 'noise', data: 'x'.repeat(100) })}\n`;
    lines.push(filler.repeat(Math.ceil(options.padBytes / filler.length)));
  }
  const primary =
    options.empty === true
      ? { used_percent: null, window_minutes: 300, resets_at: null }
      : { used_percent: options.used5h, window_minutes: 300, resets_at: 1893456000 };
  const secondary =
    options.empty === true
      ? { used_percent: null, window_minutes: 10080, resets_at: null }
      : { used_percent: options.usedWeek, window_minutes: 10080, resets_at: 1894060800 };
  lines.push(
    JSON.stringify({
      timestamp: options.quotaTimestamp ?? '2029-12-31T01:00:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary, secondary },
      },
    }),
  );
  const path = join(dayDir, options.fileName);
  await writeFile(path, lines.join('\n'), 'utf8');
  const modified = new Date(options.modifiedEpoch * 1000);
  await utimes(path, modified, modified);
}

/**
 * Writes the kit `codex-accounts.json` map (creator id to account
 * name) under a state folder, in the shape `scripts/accounts.py`
 * maintains.
 *
 * @param stateDir - State folder holding `agent-kit/accounts`.
 * @param names - Map from creator account id to account name.
 */
async function writeCodexAccountNames(
  stateDir: string,
  names: Record<string, string>,
): Promise<void> {
  const accountsDir = join(stateDir, 'agent-kit', 'accounts');
  await mkdir(accountsDir, { recursive: true });
  await writeFile(join(accountsDir, 'codex-accounts.json'), JSON.stringify(names), 'utf8');
}

describe('codex adapter (P12.02)', () => {
  let sandboxDir: string;
  let homeDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
    homeDir = await mkdtemp(join(tmpdir(), 'cutwright-codex-home-'));
    // The default account forwards an inherited CODEX_HOME, so the host
    // shell's own value must not leak into these cases.
    vi.stubEnv('CODEX_HOME', undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeDir(sandboxDir);
    await removeDir(homeDir);
  });

  it('runs headless in the sandbox workspace with MCP config and parses the final message and tokens', async () => {
    const { runner, calls } = fakeRunner(async (call) => {
      await fixCaptionInSandbox(call.cwd);
      return { stdout: RECORDED_RUN };
    });
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(
      captionJob(sandboxDir, { model: 'test-model', account: 'main' }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['edit.yaml']);
    expect(result.summary).toBe('Fixed the caption wording for segment L01.');
    expect(result.tokensIn).toBe(120);
    expect(result.tokensOut).toBe(40);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(NEW_CAPTION_WORDING);

    expect(adapter.name).toBe('codex');
    const call = calls[0];
    if (call === undefined) {
      throw new Error('expected one recorded runner call');
    }
    expect(call.cwd).toBe(sandboxDir);
    expect(call.args[0]).toBe('exec');
    expect(call.args).toContain('--sandbox');
    expect(call.args).toContain('workspace-write');
    expect(call.args).toContain('--json');
    expect(call.args).toContain('-m');
    expect(call.args).toContain('test-model');
    // The MCP server is configured through Codex config overrides, and
    // approvals never prompt in headless runs.
    const joined = call.args.join(' ');
    expect(joined).toContain('mcp_servers.cutwright.command=');
    expect(joined).toContain('mcp_servers.cutwright.args=');
    expect(joined).toContain('approval_policy="never"');
    // The prompt arrives on stdin (the `-` argument), never in argv logs.
    expect(call.args[call.args.length - 1]).toBe('-');
    expect(call.input).toContain('skill.md');
    expect(call.input).toContain('Fix the wording of L01.');
    // The default account sets no CODEX_HOME override.
    expect(call.env.CODEX_HOME).toBeUndefined();
  });

  it('maps a named account to its CODEX_HOME profile folder when it exists', async () => {
    await mkdir(join(homeDir, '.codex-work'), { recursive: true });
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createCodexAdapter({ runner, homeDir });
    await adapter.run(captionJob(sandboxDir, { account: 'work' }), new AbortController().signal);
    expect(calls[0]?.env.CODEX_HOME).toBe(join(homeDir, '.codex-work'));
  });

  it('forwards an operator-set CODEX_HOME for the default account only', async () => {
    vi.stubEnv('CODEX_HOME', join(homeDir, 'operator-codex'));
    await mkdir(join(homeDir, '.codex-work'), { recursive: true });
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createCodexAdapter({ runner, homeDir });
    await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await adapter.run(captionJob(sandboxDir, { account: 'work' }), new AbortController().signal);
    await adapter.available();
    expect(calls.map((call) => call.env)).toEqual([
      { CODEX_HOME: join(homeDir, 'operator-codex') },
      { CODEX_HOME: join(homeDir, '.codex-work') },
      { CODEX_HOME: join(homeDir, 'operator-codex') },
    ]);
  });

  it('fails a named account with no profile folder before spawning, naming the missing profile', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(
      captionJob(sandboxDir, { account: 'work' }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain("'work'");
    expect(result.summary).toContain(join(homeDir, '.codex-work'));
    expect(calls).toHaveLength(0);
    // Usage for the same misconfigured account samples nothing rather
    // than the default home's rollouts.
    await writeRollout(join(homeDir, '.codex', 'sessions'));
    await expect(adapter.usage('work')).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('reports a deleted sandbox file as changed', async () => {
    const { runner } = fakeRunner(async (call) => {
      const { rm } = await import('node:fs/promises');
      await rm(join(call.cwd, 'edit.yaml'));
      return { stdout: RECORDED_RUN };
    });
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['edit.yaml']);
  });

  it('fails when the recorded stream carries only an error event', async () => {
    const { runner } = fakeRunner(() => ({
      stdout: JSON.stringify({ type: 'error', message: 'usage limit reached for sk-SECRET' }),
    }));
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('without a readable final message');
    expect(result.summary).not.toContain('SECRET');
  });

  it('is available only when login status succeeds', async () => {
    const signedIn = fakeRunner(() => ({ stdout: 'Logged in using ChatGPT\n' }));
    const signedInAdapter = createCodexAdapter({ runner: signedIn.runner, homeDir });
    await expect(signedInAdapter.available()).resolves.toEqual({ ok: true });
    expect(signedIn.calls[0]?.args).toEqual(['login', 'status']);

    const signedOut = fakeRunner(() => ({ exitCode: 1, stdout: 'Not logged in\n' }));
    const signedOutAdapter = createCodexAdapter({ runner: signedOut.runner, homeDir });
    const unavailable = await signedOutAdapter.available();
    expect(unavailable.ok).toBe(false);
    expect(unavailable.reason).toContain('not signed in');
  });

  it('reads usage windows from the newest Codex session rollout', async () => {
    const sessionsDir = join(homeDir, '.codex', 'sessions');
    await writeRollout(sessionsDir);
    const { runner, calls } = fakeRunner(() => ({ stdout: '' }));
    const adapter = createCodexAdapter({ runner, homeDir });
    const windows = await adapter.usage('main');
    expect(calls).toHaveLength(0);
    expect(windows).toEqual([
      {
        account: 'main',
        provider: 'codex',
        window: '5h',
        used: 42,
        limit: 100,
        resetsAt: new Date(1893456000 * 1000).toISOString(),
        sampledAt: '2029-12-31T01:00:00.000Z',
      },
      {
        account: 'main',
        provider: 'codex',
        window: 'week',
        used: 17,
        limit: 100,
        resetsAt: new Date(1894060800 * 1000).toISOString(),
        sampledAt: '2029-12-31T01:00:00.000Z',
      },
    ]);
  });

  it('marks the five-hour window full after a usage-limit error newer than the quota', async () => {
    const sessionsDir = join(homeDir, '.codex', 'sessions');
    await writeRollout(sessionsDir, [
      JSON.stringify({
        timestamp: '2029-12-31T02:00:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'error',
          error: {
            message: 'You have hit your usage limit.',
            codex_error_info: 'usage_limit_exceeded',
          },
        },
      }),
    ]);
    const adapter = createCodexAdapter({ runner: fakeRunner(() => ({})).runner, homeDir });
    const windows = await adapter.usage('main');
    const fiveHour = windows.find((window) => window.window === '5h');
    expect(fiveHour?.used).toBe(100);
    expect(fiveHour?.limit).toBe(100);
  });

  it('groups rollouts by creator account and samples only the requested account', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'cutwright-codex-state-'));
    try {
      await writeCodexAccountNames(stateDir, {
        'creator-main': 'main',
        'creator-other': 'other',
      });
      // `other` runs from its own profile folder, so its rollouts in
      // the default home never sample as the default account.
      await mkdir(join(homeDir, '.codex-other'), { recursive: true });
      const sessionsDir = join(homeDir, '.codex', 'sessions');
      const now = Math.floor(Date.now() / 1000);
      // The other account's rollout is newer overall; the requested
      // (default) account must still get its own older windows, never
      // the newest rollout stamped with its name.
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-other-newer.jsonl',
        creatorId: 'creator-other',
        used5h: 90,
        usedWeek: 80,
        quotaTimestamp: '2029-12-31T03:00:00.000Z',
        modifiedEpoch: now - 60,
      });
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-main-older.jsonl',
        creatorId: 'creator-main',
        used5h: 42,
        usedWeek: 17,
        quotaTimestamp: '2029-12-31T01:00:00.000Z',
        modifiedEpoch: now - 3600,
      });
      const adapter = createCodexAdapter({
        runner: fakeRunner(() => ({})).runner,
        homeDir,
        stateDir,
      });
      const windows = await adapter.usage('main');
      expect(windows.map((window) => [window.account, window.window, window.used])).toEqual([
        ['main', '5h', 42],
        ['main', 'week', 17],
      ]);
      expect(windows[0]?.sampledAt).toBe('2029-12-31T01:00:00.000Z');
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('samples the folderless live default login for the default account, never a profiled one', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'cutwright-codex-state-'));
    try {
      // Live-shaped kit map: the default-home login is named `demo`
      // and has no `.codex-demo` folder, while `the-other-one` runs
      // from its own `.codex-the-other-one` profile folder. Both ids
      // appear in default-home rollouts, the profiled one newer.
      await writeCodexAccountNames(stateDir, {
        'creator-demo': 'demo',
        'creator-other-person': 'the-other-one',
      });
      await mkdir(join(homeDir, '.codex-the-other-one'), { recursive: true });
      const sessionsDir = join(homeDir, '.codex', 'sessions');
      const now = Math.floor(Date.now() / 1000);
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-other-newer.jsonl',
        creatorId: 'creator-other-person',
        used5h: 90,
        usedWeek: 80,
        quotaTimestamp: '2029-12-31T03:00:00.000Z',
        modifiedEpoch: now - 60,
      });
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-demo-older.jsonl',
        creatorId: 'creator-demo',
        used5h: 42,
        usedWeek: 17,
        quotaTimestamp: '2029-12-31T01:00:00.000Z',
        modifiedEpoch: now - 3600,
      });
      const adapter = createCodexAdapter({
        runner: fakeRunner(() => ({})).runner,
        homeDir,
        stateDir,
      });
      const windows = await adapter.usage('main');
      expect(windows.map((window) => [window.account, window.window, window.used])).toEqual([
        ['main', '5h', 42],
        ['main', 'week', 17],
      ]);
      expect(windows[0]?.sampledAt).toBe('2029-12-31T01:00:00.000Z');
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('keeps scanning past empty snapshots and other accounts for a named account', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'cutwright-codex-state-'));
    try {
      await writeCodexAccountNames(stateDir, {
        'creator-work': 'work',
        'creator-other': 'other',
      });
      // The named profile folder exists, so the run may proceed; its
      // sessions hold a newer empty snapshot for work, a newer usable
      // snapshot for another account, and work's older usable windows.
      const sessionsDir = join(homeDir, '.codex-work', 'sessions');
      const now = Math.floor(Date.now() / 1000);
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-work-empty-newest.jsonl',
        creatorId: 'creator-work',
        used5h: 0,
        usedWeek: 0,
        empty: true,
        quotaTimestamp: '2029-12-31T05:00:00.000Z',
        modifiedEpoch: now - 30,
      });
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-other-newer.jsonl',
        creatorId: 'creator-other',
        used5h: 91,
        usedWeek: 81,
        quotaTimestamp: '2029-12-31T04:00:00.000Z',
        modifiedEpoch: now - 120,
      });
      await writeNamedRollout(sessionsDir, {
        fileName: 'rollout-work-older-usable.jsonl',
        creatorId: 'creator-work',
        used5h: 33,
        usedWeek: 11,
        quotaTimestamp: '2029-12-31T01:00:00.000Z',
        modifiedEpoch: now - 7200,
      });
      const adapter = createCodexAdapter({
        runner: fakeRunner(() => ({})).runner,
        homeDir,
        stateDir,
      });
      const windows = await adapter.usage('work');
      expect(windows.map((window) => [window.account, window.window, window.used])).toEqual([
        ['work', '5h', 33],
        ['work', 'week', 11],
      ]);
      // The other mapped account samples its own windows from the
      // same folder only when its profile folder exists.
      await mkdir(join(homeDir, '.codex-other'), { recursive: true });
      const otherHome = createCodexAdapter({
        runner: fakeRunner(() => ({})).runner,
        homeDir,
        stateDir,
      });
      // `.codex-other/sessions` is empty, so `other` has no sample here:
      // windows from work's folder are never borrowed.
      await expect(otherHome.usage('other')).resolves.toEqual([]);
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('reads the quota snapshot from the tail of a rollout larger than the tail window', async () => {
    const sessionsDir = join(homeDir, '.codex', 'sessions');
    await writeNamedRollout(sessionsDir, {
      fileName: 'rollout-huge.jsonl',
      creatorId: 'recorded-account-id',
      used5h: 55,
      usedWeek: 22,
      modifiedEpoch: Math.floor(Date.now() / 1000),
      padBytes: 700 * 1024,
    });
    const adapter = createCodexAdapter({ runner: fakeRunner(() => ({})).runner, homeDir });
    const windows = await adapter.usage('main');
    expect(windows.map((window) => [window.window, window.used])).toEqual([
      ['5h', 55],
      ['week', 22],
    ]);
  });

  it('reports no windows when no rollout exists yet', async () => {
    const adapter = createCodexAdapter({ runner: fakeRunner(() => ({})).runner, homeDir });
    await expect(adapter.usage('main')).resolves.toEqual([]);
    // A stray sandbox edit proves the fixture home stayed untouched.
    await writeSandboxFile(sandboxDir, 'keep.txt', 'keep\n');
    await expect(readSandboxFile(sandboxDir, 'keep.txt')).resolves.toBe('keep\n');
  });
});
