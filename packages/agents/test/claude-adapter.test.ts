import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createClaudeAdapter } from '../src/adapters/claude.js';
import {
  captionJob,
  fakeRunner,
  fixCaptionInSandbox,
  makeCaptionSandbox,
  NEW_CAPTION_WORDING,
  readSandboxFile,
  removeDir,
} from './cli-test-helpers.js';

/**
 * Recorded `claude -p --output-format stream-json` output for one caption
 * fix: init, one assistant turn, then the terminal `result` event with
 * the final text and the usage counts.
 */
const RECORDED_RUN = [
  JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model' }),
  JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_recorded',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Working on the caption.' }],
    },
  }),
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 4200,
    result: 'Fixed the caption wording for segment L01.',
    usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0 },
    total_cost_usd: 0.0042,
  }),
].join('\n');

/**
 * Writes one kit usage-cache fixture for an account, in the shape
 * `scripts/usage.py` statusline writes (`claude-<account>.json`).
 *
 * @param stateDir - State folder holding the `agent-kit/usage` cache.
 * @param account - Account name in the cache file name.
 */
async function writeUsageCache(stateDir: string, account: string): Promise<void> {
  const usageDir = join(stateDir, 'agent-kit', 'usage');
  await mkdir(usageDir, { recursive: true });
  await writeFile(
    join(usageDir, `claude-${account}.json`),
    JSON.stringify({
      updated: 1893456000,
      windows: [
        { label: '5-hour', percent: 42, resets_at: 1894060800 },
        { label: 'weekly', percent: 17, resets_at: 1894665600 },
      ],
    }),
    'utf8',
  );
}

describe('claude adapter (P12.02)', () => {
  let sandboxDir: string;
  let homeDir: string;
  let stateDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
    homeDir = await mkdtemp(join(tmpdir(), 'cutwright-claude-home-'));
    stateDir = await mkdtemp(join(tmpdir(), 'cutwright-claude-state-'));
    // The default account forwards an inherited CLAUDE_CONFIG_DIR, so
    // the host session's own value must not leak into these cases.
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeDir(sandboxDir);
    await removeDir(homeDir);
    await removeDir(stateDir);
  });

  it('runs headless in the sandbox with the MCP config and parses the result event and tokens', async () => {
    const { runner, calls } = fakeRunner(async (call) => {
      await fixCaptionInSandbox(call.cwd);
      return { stdout: RECORDED_RUN };
    });
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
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

    expect(adapter.name).toBe('claude');
    const call = calls[0];
    if (call === undefined) {
      throw new Error('expected one recorded runner call');
    }
    expect(call.cwd).toBe(sandboxDir);
    expect(call.args).toContain('-p');
    expect(call.args).toContain('--output-format');
    expect(call.args).toContain('stream-json');
    expect(call.args).toContain('--strict-mcp-config');
    expect(call.args).toContain('--permission-mode');
    expect(call.args).toContain('dontAsk');
    expect(call.args).toContain('--model');
    expect(call.args).toContain('test-model');
    // The exact argv is pinned: `--permission-prompts` is not a flag
    // the kit dispatch passes (`dontAsk` already suppresses prompts),
    // file tools are scoped to the sandbox, Bash is limited to the
    // read-only allow-list, and the kit deny list stays (plain verbs
    // plus `git -C <sandbox>` forms).
    expect(call.args).not.toContain('--permission-prompts');
    const sandboxPattern = `/${sandboxDir}/**`;
    const denied = [
      'git commit',
      'git push',
      'git reset',
      'git checkout',
      'git switch',
      'git stash',
      'git clean',
      'git rebase',
      'git merge',
      'git branch -D',
      'git worktree',
      'git tag',
      'sudo',
      'su',
      'ssh',
      'scp',
      'rsync',
      'docker',
      'kubectl',
      'gh',
      'glab',
    ];
    const deniedGitVerbs = [
      'commit',
      'push',
      'reset',
      'checkout',
      'switch',
      'stash',
      'clean',
      'rebase',
      'merge',
      'branch -D',
      'worktree',
      'tag',
    ];
    expect(call.args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'test-model',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      [
        'Read',
        'Grep',
        'Glob',
        `Edit(${sandboxPattern})`,
        `Write(${sandboxPattern})`,
        'Bash(ls:*)',
        'Bash(cat:*)',
        'Bash(head:*)',
        'Bash(tail:*)',
        'Bash(wc:*)',
        'Bash(grep:*)',
        'Bash(pwd)',
        'Bash(git status:*)',
        'Bash(git diff:*)',
        'Bash(git log:*)',
        'mcp__cutwright__*',
      ].join(','),
      '--disallowedTools',
      [
        ...denied.map((command) => `Bash(${command}:*)`),
        ...deniedGitVerbs.map((verb) => `Bash(git -C ${sandboxDir} ${verb}:*)`),
      ].join(','),
      '--mcp-config',
      expect.any(String),
      '--strict-mcp-config',
      '--no-session-persistence',
      '--add-dir',
      sandboxDir,
    ]);
    const mcpIndex = call.args.indexOf('--mcp-config');
    const mcpJson = call.args[mcpIndex + 1] ?? '';
    const mcpConfig = JSON.parse(mcpJson) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>;
    };
    expect(mcpConfig.mcpServers?.cutwright?.command).toBe('cutwright');
    expect(mcpConfig.mcpServers?.cutwright?.args).toEqual([
      'mcp',
      '--edit',
      sandboxDir,
      '--scope',
      'captions',
    ]);
    // The prompt arrives on stdin in print mode, matching the kit dispatch.
    expect(call.input).toContain('skill.md');
    expect(call.input).toContain('Fix the wording of L01.');
    expect(call.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    // No bare `Bash` rule: shell access is only the bounded allow-list.
    const allowedTools = call.args[call.args.indexOf('--allowedTools') + 1] ?? '';
    expect(allowedTools.split(',')).not.toContain('Bash');
    expect(allowedTools.split(',').filter((rule) => rule.startsWith('Bash'))).toSatisfy(
      (rules: string[]) => rules.length > 0 && rules.every((rule) => /^Bash\(.+\)$/u.test(rule)),
    );
  });

  it('forwards an operator-set CLAUDE_CONFIG_DIR for the default account only', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(homeDir, 'operator-claude'));
    await mkdir(join(homeDir, '.claude-work'), { recursive: true });
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
    await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await adapter.run(captionJob(sandboxDir, { account: 'work' }), new AbortController().signal);
    await adapter.available();
    expect(calls.map((call) => call.env)).toEqual([
      { CLAUDE_CONFIG_DIR: join(homeDir, 'operator-claude') },
      { CLAUDE_CONFIG_DIR: join(homeDir, '.claude-work') },
      { CLAUDE_CONFIG_DIR: join(homeDir, 'operator-claude') },
    ]);
  });

  it('maps a named account to its CLAUDE_CONFIG_DIR profile folder when it exists', async () => {
    await mkdir(join(homeDir, '.claude-work'), { recursive: true });
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
    await adapter.run(captionJob(sandboxDir, { account: 'work' }), new AbortController().signal);
    expect(calls[0]?.env.CLAUDE_CONFIG_DIR).toBe(join(homeDir, '.claude-work'));
  });

  it('fails a named account with no profile folder before spawning, naming the missing profile', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
    const result = await adapter.run(
      captionJob(sandboxDir, { account: 'work' }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain("'work'");
    expect(result.summary).toContain(join(homeDir, '.claude-work'));
    expect(calls).toHaveLength(0);
    // Usage for the same misconfigured account samples nothing, and
    // never borrows the default account's cache file.
    await writeUsageCache(stateDir, 'default');
    await expect(adapter.usage('work')).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('fails when the result event reports an error, without echoing its text', async () => {
    const errorRun = [
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'failed with token sk-SECRETVALUE',
        usage: { input_tokens: 1, output_tokens: 0 },
      }),
    ].join('\n');
    const { runner } = fakeRunner(() => ({ stdout: errorRun }));
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('reported an error');
    expect(result.summary).not.toContain('SECRETVALUE');
  });

  it('is available only when auth status reports a signed-in account', async () => {
    const signedIn = fakeRunner(() => ({
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: 'oauth',
        apiProvider: 'firstParty',
        email: 'someone@example.invalid',
      }),
    }));
    const signedInAdapter = createClaudeAdapter({ runner: signedIn.runner, homeDir, stateDir });
    await expect(signedInAdapter.available()).resolves.toEqual({ ok: true });
    expect(signedIn.calls[0]?.args).toEqual(['auth', 'status', '--json']);

    const signedOut = fakeRunner(() => ({
      stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }),
    }));
    const signedOutAdapter = createClaudeAdapter({ runner: signedOut.runner, homeDir, stateDir });
    const unavailable = await signedOutAdapter.available();
    expect(unavailable.ok).toBe(false);
    expect(unavailable.reason).toContain('not signed in');
    expect(unavailable.reason).not.toContain('@');
    expect(unavailable.reason).not.toContain('example.invalid');
  });

  it('reads usage windows from the kit usage cache for the account', async () => {
    // The kit writes `claude-default.json` for the default profile, so
    // `''`, `main` and `default` all read that one file (the fixture
    // used to invent `claude-main.json`, which never exists live).
    await writeUsageCache(stateDir, 'default');
    const { runner, calls } = fakeRunner(() => ({ stdout: '' }));
    const adapter = createClaudeAdapter({ runner, homeDir, stateDir });
    const windows = await adapter.usage('main');
    expect(calls).toHaveLength(0);
    expect(windows).toEqual([
      {
        account: 'main',
        provider: 'claude',
        window: '5h',
        used: 42,
        limit: 100,
        resetsAt: new Date(1894060800 * 1000).toISOString(),
        sampledAt: new Date(1893456000 * 1000).toISOString(),
      },
      {
        account: 'main',
        provider: 'claude',
        window: 'week',
        used: 17,
        limit: 100,
        resetsAt: new Date(1894665600 * 1000).toISOString(),
        sampledAt: new Date(1893456000 * 1000).toISOString(),
      },
    ]);
    const emptyAccount = await adapter.usage('');
    expect(emptyAccount.map((window) => window.account)).toEqual(['default', 'default']);
    const defaultAccount = await adapter.usage('default');
    expect(defaultAccount.map((window) => window.account)).toEqual(['default', 'default']);
    expect(defaultAccount).toEqual(emptyAccount);
  });

  it('reports no windows when the account has no usage cache yet', async () => {
    const adapter = createClaudeAdapter({
      runner: fakeRunner(() => ({})).runner,
      homeDir,
      stateDir,
    });
    await expect(adapter.usage('never-used')).resolves.toEqual([]);
  });
});
