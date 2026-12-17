import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOpencodeAdapter } from '../src/adapters/opencode.js';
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
 * Recorded `opencode run --format json` output for one caption fix: a
 * text part carrying the final message and a step-finish part carrying
 * the token counts (120 in, 40 out). Shapes follow `opencode run --help`
 * (`--format json` emits one JSON event per line).
 */
const RECORDED_RUN = [
  JSON.stringify({
    type: 'step_start',
    timestamp: 1799999900000,
    sessionID: 'ses_recorded',
    part: { id: 'prt_1', sessionID: 'ses_recorded', messageID: 'msg_1', type: 'step-start' },
  }),
  JSON.stringify({
    type: 'text',
    timestamp: 1799999950000,
    sessionID: 'ses_recorded',
    part: {
      id: 'prt_2',
      sessionID: 'ses_recorded',
      messageID: 'msg_1',
      type: 'text',
      text: 'Fixed the caption wording for segment L01.',
    },
  }),
  JSON.stringify({
    type: 'step_finish',
    timestamp: 1799999960000,
    sessionID: 'ses_recorded',
    part: {
      id: 'prt_3',
      sessionID: 'ses_recorded',
      messageID: 'msg_1',
      type: 'step-finish',
      reason: 'stop',
      cost: 0.0012,
      tokens: { total: 160, input: 120, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  }),
].join('\n');

/** Recorded signed-in `opencode auth list` output (provider names only). */
const RECORDED_SIGNED_IN = [
  'OpenCode Go  OpenCode Go                 stored',
  'DeepSeek     DeepSeek                    stored',
].join('\n');

describe('opencode adapter (P12.02)', () => {
  let sandboxDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
  });

  afterEach(async () => {
    await removeDir(sandboxDir);
  });

  it('runs headless in the sandbox with the MCP config and parses the final message and tokens', async () => {
    let mcpConfigDuringRun: string | undefined;
    const { runner, calls } = fakeRunner(async (call) => {
      // Read the project config the adapter wrote into the sandbox before
      // it runs; the file must be gone again afterwards. Then edit the
      // caption like a real agent would before printing its final message.
      mcpConfigDuringRun = await readFile(join(call.cwd, 'opencode.json'), 'utf8');
      await fixCaptionInSandbox(call.cwd);
      return { stdout: RECORDED_RUN };
    });
    const adapter = createOpencodeAdapter({ runner });
    const result = await adapter.run(
      captionJob(sandboxDir, { model: 'opencode/test-model' }),
      new AbortController().signal,
    );
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['edit.yaml']);
    expect(result.summary).toBe('Fixed the caption wording for segment L01.');
    expect(result.tokensIn).toBe(120);
    expect(result.tokensOut).toBe(40);
    expect(result.reportEvents).toEqual([]);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(NEW_CAPTION_WORDING);

    expect(adapter.name).toBe('opencode');
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) {
      throw new Error('expected one recorded runner call');
    }
    expect(call.cwd).toBe(sandboxDir);
    expect(call.args[0]).toBe('run');
    expect(call.args).toContain('--format');
    expect(call.args).toContain('json');
    expect(call.args).toContain('-m');
    expect(call.args).toContain('opencode/test-model');
    expect(call.args).toContain('--standalone');
    expect(call.args).toContain('--agent');
    expect(call.args).toContain('build');
    // `--auto` is the kit's full-access mode; the staged permission
    // rules below bound the build agent to the sandbox instead.
    expect(call.args).not.toContain('--auto');
    // The prompt is the message argument and names the bundle, the notes
    // and the sandbox write limit.
    const prompt = call.args[call.args.length - 1] ?? '';
    expect(prompt).toContain('skill.md');
    expect(prompt).toContain('Fix the wording of L01.');
    expect(prompt).toContain(sandboxDir);
    expect(mcpConfigDuringRun).toBeDefined();
    // OpenCode puts servers directly under `mcp` (`mcp.cutwright`); a
    // nested `mcp.servers.cutwright` key is ignored and never loads.
    const config = JSON.parse(mcpConfigDuringRun ?? '{}') as {
      mcp?: Record<string, { type?: string; command?: string[]; enabled?: boolean } | undefined>;
      permission?: Record<string, Record<string, string>>;
    };
    expect(config.mcp?.cutwright?.type).toBe('local');
    expect(config.mcp?.cutwright?.enabled).toBe(true);
    expect(config.mcp?.cutwright?.command).toEqual([
      'cutwright',
      'mcp',
      '--edit',
      sandboxDir,
      '--scope',
      'captions',
    ]);
    // Edit and bash are allowed only inside the sandbox.
    expect(config.permission?.edit?.['*']).toBe('deny');
    expect(config.permission?.edit?.[sandboxDir]).toBe('allow');
    expect(config.permission?.edit?.[`${sandboxDir}/*`]).toBe('allow');
    expect(config.permission?.bash?.['*']).toBe('deny');
    expect(config.permission?.bash?.[`${sandboxDir}/*`]).toBe('allow');
    expect(config.permission?.external_directory?.['*']).toBe('deny');
    expect(config.permission?.external_directory?.[`${sandboxDir}/*`]).toBe('allow');
    // The adapter removes its MCP config file after the run.
    await expect(readFile(join(sandboxDir, 'opencode.json'), 'utf8')).rejects.toThrow();
  });

  it('reports no-change when the recorded run edits nothing', async () => {
    const { runner } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createOpencodeAdapter({ runner });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('no-change');
    expect(result.changedFiles).toEqual([]);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('fails without echoing stderr when the CLI exits nonzero, even if files changed', async () => {
    const { runner } = fakeRunner(async (call) => {
      await fixCaptionInSandbox(call.cwd);
      return { exitCode: 2, stdout: '', stderr: 'boom with key sk-SECRETVALUE123' };
    });
    const adapter = createOpencodeAdapter({ runner });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain('exited with code 2');
    expect(result.summary).not.toContain('SECRETVALUE');
  });

  it('fails when the CLI output has no readable final message', async () => {
    const { runner } = fakeRunner(() => ({ stdout: 'plain text, not events\n' }));
    const adapter = createOpencodeAdapter({ runner });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('without a readable final message');
  });

  it('fails when the executable cannot start, without printing a credential', async () => {
    const { runner } = fakeRunner(() => ({
      exitCode: null,
      stdout: '',
      stderr: '',
      spawnError: 'ENOENT',
    }));
    const adapter = createOpencodeAdapter({ runner });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('could not start');
    expect(result.summary).toContain('ENOENT');
  });

  it('does not spawn when the signal is already aborted', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_RUN }));
    const adapter = createOpencodeAdapter({ runner });
    const controller = new AbortController();
    controller.abort();
    const result = await adapter.run(captionJob(sandboxDir), controller.signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('Aborted');
    expect(calls).toHaveLength(0);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('is available only when auth list shows a stored credential', async () => {
    const signedIn = fakeRunner(() => ({ stdout: RECORDED_SIGNED_IN }));
    const signedInAdapter = createOpencodeAdapter({ runner: signedIn.runner });
    await expect(signedInAdapter.available()).resolves.toEqual({ ok: true });
    expect(signedIn.calls[0]?.args).toEqual(['auth', 'list']);

    const signedOut = fakeRunner(() => ({ stdout: 'No credentials stored\n' }));
    const signedOutAdapter = createOpencodeAdapter({ runner: signedOut.runner });
    const unavailable = await signedOutAdapter.available();
    expect(unavailable.ok).toBe(false);
    expect(unavailable.reason).toContain('not signed in');

    const missing = fakeRunner(() => ({ exitCode: null, spawnError: 'ENOENT' }));
    const missingAdapter = createOpencodeAdapter({ runner: missing.runner });
    const missingResult = await missingAdapter.available();
    expect(missingResult.ok).toBe(false);
    expect(missingResult.reason).toContain('could not start');
  });

  it('reports no usage windows because OpenCode exposes no account quota window', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: RECORDED_SIGNED_IN }));
    const adapter = createOpencodeAdapter({ runner });
    await expect(adapter.usage('main')).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
