import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgyAdapter } from '../src/adapters/agy.js';
import {
  captionJob,
  fakeRunner,
  fixCaptionInSandbox,
  makeCaptionSandbox,
  NEW_CAPTION_WORDING,
  OLD_CAPTION_WORDING,
  readSandboxFile,
  removeDir,
} from './cli-test-helpers.js';

/**
 * Recorded `agy -p --output-format json` envelope for one caption fix.
 * The same envelope `agy usage` prints, read live on this machine; this
 * recording keeps only the fields the adapter parses.
 */
const RECORDED_RUN = JSON.stringify({
  conversation_id: 'recorded-conversation',
  status: 'SUCCESS',
  response: 'Fixed the caption wording for segment L01.',
  duration_seconds: 9,
  num_turns: 3,
  usage: { input_tokens: 120, output_tokens: 40, thinking_tokens: 0, total_tokens: 160 },
});

/**
 * Recorded `agy usage --output-format json` envelope: two groups, the
 * second without reset times (skipped, as a window needs a reset).
 */
const RECORDED_USAGE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  usage: { input_tokens: 0, output_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.55,
              reset_time: '2030-01-07T01:00:00Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.97,
              reset_time: '2030-01-01T05:00:00Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
            },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

describe('agy adapter (P12.02)', () => {
  let sandboxDir: string;
  let homeDir: string;
  let stateDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
    homeDir = await mkdtemp(join(tmpdir(), 'cutwright-agy-home-'));
    stateDir = await mkdtemp(join(tmpdir(), 'cutwright-agy-state-'));
  });

  afterEach(async () => {
    await removeDir(sandboxDir);
    await removeDir(homeDir);
    await removeDir(stateDir);
  });

  it('runs headless in the sandbox with a workspace MCP config and parses the envelope and tokens', async () => {
    let mcpConfigDuringRun: string | undefined;
    const { runner, calls } = fakeRunner(async (call) => {
      // The workspace MCP config the adapter wrote into the sandbox; it
      // must be gone again after the run.
      mcpConfigDuringRun = await readFile(join(call.cwd, '.agents', 'mcp_config.json'), 'utf8');
      await fixCaptionInSandbox(call.cwd);
      return { stdout: RECORDED_RUN };
    });
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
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

    expect(adapter.name).toBe('agy');
    const call = calls[0];
    if (call === undefined) {
      throw new Error('expected one recorded runner call');
    }
    expect(call.cwd).toBe(sandboxDir);
    expect(call.args).toEqual([
      '-p',
      expect.stringContaining('skill.md'),
      '--output-format',
      'json',
      '--mode',
      'accept-edits',
      '--model',
      'test-model',
      '--print-timeout',
      '60s',
      '--settings',
      expect.any(String),
    ]);
    const settingsIndex = call.args.indexOf('--settings');
    const settings = JSON.parse(call.args[settingsIndex + 1] ?? '{}') as {
      permissions?: { allow?: string[]; deny?: string[] };
      trustedWorkspaces?: string[];
    };
    expect(settings.permissions?.allow).toContain(`write_file(${sandboxDir})`);
    expect(settings.permissions?.allow).toContain(`read_file(${sandboxDir})`);
    // Bounded read-only commands only: `command(*)` would let shell
    // commands write anywhere on the server.
    expect(settings.permissions?.allow).not.toContain('command(*)');
    expect(settings.permissions?.allow).toContain('command(git status*)');
    expect(settings.permissions?.allow).toContain('command(cat *)');
    // The kit deny list, plain and `git -C <sandbox>` forms.
    expect(settings.permissions?.deny).toContain('command(git commit)');
    expect(settings.permissions?.deny).toContain('command(git push)');
    expect(settings.permissions?.deny).toContain('command(sudo)');
    expect(settings.permissions?.deny).toContain('command(ssh)');
    expect(settings.permissions?.deny).toContain(`command(git -C ${sandboxDir} push)`);
    expect(settings.trustedWorkspaces).toEqual([sandboxDir]);
    const prompt = call.args[1] ?? '';
    expect(prompt).toContain('Fix the wording of L01.');
    expect(prompt).toContain(sandboxDir);
    const mcpConfig = JSON.parse(mcpConfigDuringRun ?? '{}') as {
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
    await expect(
      readFile(join(sandboxDir, '.agents', 'mcp_config.json'), 'utf8'),
    ).rejects.toThrow();
    // The main account keeps the real home: no HOME override is set.
    expect(call.env.HOME).toBeUndefined();
  });

  it('maps a named account to its own home folder when it exists', async () => {
    await mkdir(join(homeDir, '.agy-work'), { recursive: true });
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    await adapter.run(captionJob(sandboxDir, { account: 'work' }), new AbortController().signal);
    expect(calls[0]?.env.HOME).toBe(join(homeDir, '.agy-work'));
  });

  it('fails a named account with no profile folder before spawning, naming the missing profile', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    const result = await adapter.run(
      captionJob(sandboxDir, { account: 'work' }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain("'work'");
    expect(result.summary).toContain(join(homeDir, '.agy-work'));
    expect(calls).toHaveLength(0);
    // Usage for the same misconfigured account never invokes the CLI
    // under the default home.
    await expect(adapter.usage('work')).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('fails without spawning when the workspace MCP config cannot be written', async () => {
    // A regular file named `.agents` blocks creating the config folder.
    await writeFile(join(sandboxDir, '.agents'), 'not a folder\n', 'utf8');
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('could not be prepared');
    expect(calls).toHaveLength(0);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('fails when the recorded envelope status is not SUCCESS', async () => {
    const { runner } = fakeRunner(() => ({
      stdout: JSON.stringify({ status: 'FAILURE', response: 'nope sk-SECRETVALUE' }),
    }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('reported an error');
    expect(result.summary).not.toContain('SECRETVALUE');
  });

  it('is available only when the usage command succeeds', async () => {
    const signedIn = fakeRunner(() => ({ stdout: RECORDED_USAGE }));
    const signedInAdapter = createAgyAdapter({ runner: signedIn.runner, homeDir, stateDir });
    await expect(signedInAdapter.available()).resolves.toEqual({ ok: true });
    expect(signedIn.calls[0]?.args).toEqual(['usage', '--output-format', 'json']);

    const signedOut = fakeRunner(() => ({ stdout: '{"status":"FAILURE"}' }));
    const signedOutAdapter = createAgyAdapter({ runner: signedOut.runner, homeDir, stateDir });
    const unavailable = await signedOutAdapter.available();
    expect(unavailable.ok).toBe(false);
    expect(unavailable.reason).toContain('not signed in');
  });

  it('reads usage windows from the live usage command, skipping buckets without a reset', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_USAGE }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    const windows = await adapter.usage('main');
    expect(calls[0]?.args).toEqual(['usage', '--output-format', 'json']);
    // Sampled-at is the live sample time; every other field is exact.
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      account: 'main',
      provider: 'agy',
      window: 'week',
      used: 45,
      limit: 100,
      resetsAt: '2030-01-07T01:00:00.000Z',
    });
    expect(windows[1]).toMatchObject({
      account: 'main',
      provider: 'agy',
      window: '5h',
      used: 3,
      limit: 100,
      resetsAt: '2030-01-01T05:00:00.000Z',
    });
    expect(windows[0]?.sampledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('falls back to the kit usage cache when the live usage command fails', async () => {
    const usageDir = join(stateDir, 'agent-kit', 'usage');
    await mkdir(usageDir, { recursive: true });
    await writeFile(
      join(usageDir, 'agy-main.json'),
      JSON.stringify({
        updated: 1893456000,
        windows: [{ label: '5-hour', percent: 30, resets_at: 1893463200 }],
      }),
      'utf8',
    );
    const { runner } = fakeRunner(() => ({ exitCode: 1, stdout: '', stderr: 'down' }));
    const adapter = createAgyAdapter({ runner, homeDir, stateDir });
    const windows = await adapter.usage('main');
    expect(windows).toEqual([
      {
        account: 'main',
        provider: 'agy',
        window: '5h',
        used: 30,
        limit: 100,
        resetsAt: new Date(1893463200 * 1000).toISOString(),
        sampledAt: new Date(1893456000 * 1000).toISOString(),
      },
    ]);
  });
});
