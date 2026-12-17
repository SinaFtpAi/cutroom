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
  return { cwd, env: { CUTWRIGHT_WORKSPACE: 'ws' }, repoRoot: cwd };
}

describe('cutwright mcp command', () => {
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
    // The session owns stdout as a protocol pipe: the parent render
    // must stay off it (stderr only) after the child exits.
    expect(outcome.suppressStdout).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.entry).toBe(join('/work', 'packages', 'mcp', 'src', 'stdio.ts'));
    expect(requests[0]?.args).toEqual(['--edit', resolve('/work/edit'), '--scope', 'captions']);
    expect(requests[0]?.cwd).toBe('/work');
    expect(requests[0]?.env).toEqual({ CUTWRIGHT_WORKSPACE: 'ws' });
  });

  it('passes no flags when no scope was given', async () => {
    const requests: McpSessionRequest[] = [];
    await mcpCommand({}, contextFor('/work'), (request) => {
      requests.push(request);
      return Promise.resolve(0);
    });

    expect(requests[0]?.args).toEqual([]);
  });

  it('starts the server-mode entry with --server when a server URL was given', async () => {
    const requests: McpSessionRequest[] = [];
    const outcome = await mcpCommand(
      { server: 'http://127.0.0.1:4310' },
      contextFor('/work'),
      (request) => {
        requests.push(request);
        return Promise.resolve(0);
      },
    );

    expect(outcome.findings).toEqual([]);
    expect(outcome.suppressStdout).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.entry).toBe(
      join('/work', 'packages', 'mcp', 'src', 'server-mode', 'stdio.ts'),
    );
    expect(requests[0]?.args).toEqual(['--server', 'http://127.0.0.1:4310']);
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
    expect(outcome.suppressStdout).toBe(true);
  });

  it('registers --edit and --scope on the command line', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['mcp', '--help'], captured.io);

    expect(exitCode).toBe(0);
    expect(captured.stdoutText()).toContain('--edit <path>');
    expect(captured.stdoutText()).toContain('--scope <station>');
    expect(captured.stdoutText()).toContain('--server <url>');
  });

  it('starts the real server child and exits cleanly when stdin closes', async () => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        join(repoRoot, 'packages', 'cli', 'bin', 'cutwright'),
        'mcp',
        '--edit',
        join(repoRoot, 'examples', 'story-min'),
      ],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdoutText = '';
    let stderrText = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutText += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });
    const exitCode = await new Promise<number>((resolvePromise) => {
      child.on('close', (code: number | null) => {
        resolvePromise(code ?? -1);
      });
    });

    expect(exitCode).toBe(0);
    // Stdout is the MCP client's protocol pipe: the parent CLI must
    // render its session outcome to stderr only, never to stdout.
    expect(stdoutText).toBe('');
    expect(stderrText).toContain('mcp: ok');
  }, 60_000);

  it('starts the real server-mode child and exits cleanly when stdin closes', async () => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        join(repoRoot, 'packages', 'cli', 'bin', 'cutwright'),
        'mcp',
        '--server',
        'http://127.0.0.1:4310',
      ],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdoutText = '';
    let stderrText = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutText += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });
    const exitCode = await new Promise<number>((resolvePromise) => {
      child.on('close', (code: number | null) => {
        resolvePromise(code ?? -1);
      });
    });

    expect(exitCode).toBe(0);
    expect(stdoutText).toBe('');
    expect(stderrText).toContain('mcp: ok');
  }, 60_000);
});
