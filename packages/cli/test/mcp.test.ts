import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { mcpCommand } from '../src/commands/mcp.js';
import type { McpSessionRequest } from '../src/commands/mcp.js';
import type { CommandContext } from '../src/index.js';
import { runCli } from '../src/index.js';
import { captureCli, repoRoot } from './support.js';

/**
 * Builds the run context a command handler receives, with the caller's
 * folder as both cwd and repo root so no real checkout path leaks in.
 *
 * @param cwd - Folder relative paths resolve against.
 * @returns The context.
 */
function contextFor(cwd: string): CommandContext {
  return { cwd, env: { CUTROOM_WORKSPACE: 'ws' }, repoRoot: cwd };
}

describe('cutroom mcp command', () => {
  it('starts the server entry with the edit and station flags', async () => {
    const requests: McpSessionRequest[] = [];
    const outcome = await mcpCommand(
      { edit: 'edit', scope: 'captions' },
      contextFor('/work'),
      (request) => {
        requests.push(request);
        return Promise.resolve(0);
      },
    );

    expect(outcome.findings).toEqual([]);
    expect(outcome.result).toEqual({ closed: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.entry).toBe(join('/work', 'packages', 'mcp', 'src', 'stdio.ts'));
    expect(requests[0]?.args).toEqual(['--edit', resolve('/work/edit'), '--scope', 'captions']);
    expect(requests[0]?.cwd).toBe('/work');
    expect(requests[0]?.env).toEqual({ CUTROOM_WORKSPACE: 'ws' });
  });

  it('passes no flags when no scope was given', async () => {
    const requests: McpSessionRequest[] = [];
    await mcpCommand({}, contextFor('/work'), (request) => {
      requests.push(request);
      return Promise.resolve(0);
    });

    expect(requests[0]?.args).toEqual([]);
  });

  it('points the server at the workspace folder when --workspace was given', async () => {
    const requests: McpSessionRequest[] = [];
    await mcpCommand({}, { ...contextFor('/work'), workspaceDir: 'studio' }, (request) => {
      requests.push(request);
      return Promise.resolve(0);
    });

    expect(requests[0]?.cwd).toBe('/work/studio');
  });

  it('carries the child exit code without repeating the finding it printed', async () => {
    const outcome = await mcpCommand(
      { edit: 'missing' },
      contextFor('/work'),
      (): Promise<number> => Promise.resolve(1),
    );

    expect(outcome.findings).toEqual([]);
    expect(outcome.exitCode).toBe(1);
  });

  it('registers --edit and --scope on the command line', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['mcp', '--help'], captured.io);

    expect(exitCode).toBe(0);
    expect(captured.stdoutText()).toContain('--edit <path>');
    expect(captured.stdoutText()).toContain('--scope <station>');
  });

  it('starts the real server child and exits cleanly when stdin closes', async () => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        join(repoRoot, 'packages', 'cli', 'bin', 'cutroom'),
        'mcp',
        '--edit',
        join(repoRoot, 'examples', 'story-min'),
      ],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const exitCode = await new Promise<number>((resolvePromise) => {
      child.on('close', (code: number | null) => {
        resolvePromise(code ?? -1);
      });
    });

    expect(exitCode).toBe(0);
  }, 60_000);
});
