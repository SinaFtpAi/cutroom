import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
  await writeFile(join(dayDir, 'rollout-2029-12-31T01-00-00-recorded.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}

describe('codex adapter (P12.02)', () => {
  let sandboxDir: string;
  let homeDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
    homeDir = await mkdtemp(join(tmpdir(), 'cutroom-codex-home-'));
  });

  afterEach(async () => {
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
    expect(joined).toContain('mcp_servers.cutroom.command=');
    expect(joined).toContain('mcp_servers.cutroom.args=');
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
    await adapter.run(
      captionJob(sandboxDir, { account: 'work' }),
      new AbortController().signal,
    );
    expect(calls[0]?.env.CODEX_HOME).toBe(join(homeDir, '.codex-work'));
  });

  it('reports a deleted sandbox file as changed', async () => {
    const { runner } = fakeRunner(async (call) => {
      const { rm } = await import('node:fs/promises');
      await rm(join(call.cwd, 'edit.yaml'));
      return { stdout: RECORDED_RUN };
    });
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(
      captionJob(sandboxDir),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['edit.yaml']);
  });

  it('fails when the recorded stream carries only an error event', async () => {
    const { runner } = fakeRunner(() => ({
      stdout: JSON.stringify({ type: 'error', message: 'usage limit reached for sk-SECRET' }),
    }));
    const adapter = createCodexAdapter({ runner, homeDir });
    const result = await adapter.run(
      captionJob(sandboxDir),
      new AbortController().signal,
    );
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
          error: { message: 'You have hit your usage limit.', codex_error_info: 'usage_limit_exceeded' },
        },
      }),
    ]);
    const adapter = createCodexAdapter({ runner: fakeRunner(() => ({})).runner, homeDir });
    const windows = await adapter.usage('main');
    const fiveHour = windows.find((window) => window.window === '5h');
    expect(fiveHour?.used).toBe(100);
    expect(fiveHour?.limit).toBe(100);
  });

  it('reports no windows when no rollout exists yet', async () => {
    const adapter = createCodexAdapter({ runner: fakeRunner(() => ({})).runner, homeDir });
    await expect(adapter.usage('main')).resolves.toEqual([]);
    // A stray sandbox edit proves the fixture home stayed untouched.
    await writeSandboxFile(sandboxDir, 'keep.txt', 'keep\n');
    await expect(readSandboxFile(sandboxDir, 'keep.txt')).resolves.toBe('keep\n');
  });
});
