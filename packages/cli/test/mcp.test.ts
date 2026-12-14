import { join, resolve } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { McpServerOptions } from '@cutroom/mcp';
import { describe, expect, it } from 'vitest';

import { mcpCommand } from '../src/commands/mcp.js';
import type { CommandContext } from '../src/index.js';
import { runCli } from '../src/index.js';
import { captureCli, makeTempDir, removeTempDir, writeTextFile } from './support.js';

/**
 * Builds the run context a command handler receives, with the caller's
 * folder as both cwd and repo root so no real checkout path leaks in.
 *
 * @param cwd - Folder relative paths resolve against.
 * @returns The context.
 */
function contextFor(cwd: string): CommandContext {
  return { cwd, env: {}, repoRoot: cwd };
}

describe('cutroom mcp command', () => {
  it('starts the stdio server scoped to the edit and station', async () => {
    const scratchDir = makeTempDir('cutroom-mcp-cli-');
    try {
      const editDir = join(scratchDir, 'edit');
      writeTextFile(join(editDir, 'edit.yaml'), 'version: 1\n');
      const started: McpServerOptions[] = [];
      const outcome = await mcpCommand(
        { edit: 'edit', scope: 'captions' },
        contextFor(scratchDir),
        {
          startServer: (options): Promise<void> => {
            started.push(options);
            return Promise.resolve();
          },
        },
      );

      expect(outcome.findings).toEqual([]);
      expect(outcome.result).toEqual({ closed: true });
      expect(started).toHaveLength(1);
      expect(started[0]?.scope).toEqual({ editDir: resolve(editDir), station: 'captions' });
      expect(started[0]?.cwd).toBe(scratchDir);
    } finally {
      removeTempDir(scratchDir);
    }
  });

  it('refuses an edit folder without edit.yaml with CR-E8002 before starting', async () => {
    const scratchDir = makeTempDir('cutroom-mcp-cli-');
    try {
      let started = false;
      const outcome = await mcpCommand({ edit: scratchDir }, contextFor(scratchDir), {
        startServer: (): Promise<void> => {
          started = true;
          return Promise.resolve();
        },
      });

      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E8002']);
      expect(started).toBe(false);
    } finally {
      removeTempDir(scratchDir);
    }
  });

  it('refuses an unknown station with CR-E8001 before starting', async () => {
    const scratchDir = makeTempDir('cutroom-mcp-cli-');
    try {
      let started = false;
      const outcome = await mcpCommand({ scope: 'editor' }, contextFor(scratchDir), {
        startServer: (): Promise<void> => {
          started = true;
          return Promise.resolve();
        },
      });

      expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E8001']);
      expect(started).toBe(false);
    } finally {
      removeTempDir(scratchDir);
    }
  });

  it('reports a server start failure as the finding it carries', async () => {
    const outcome = await mcpCommand({}, contextFor('/tmp'), {
      startServer: (): Promise<void> =>
        Promise.reject(
          new CutroomError(finding('CR-E8104', { message: 'stdio closed early.' })),
        ),
    });

    expect(outcome.findings.map((item) => item.code)).toEqual(['CR-E8104']);
  });

  it('accepts no flags and starts an unscoped server in the current folder', async () => {
    const started: McpServerOptions[] = [];
    const outcome = await mcpCommand({}, contextFor('/work'), {
      startServer: (options): Promise<void> => {
        started.push(options);
        return Promise.resolve();
      },
    });

    expect(outcome.findings).toEqual([]);
    expect(started[0]?.scope).toEqual({});
    expect(started[0]?.cwd).toBe('/work');
  });

  it('registers --edit and --scope on the command line', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['mcp', '--help'], captured.io);

    expect(exitCode).toBe(0);
    expect(captured.stdoutText()).toContain('--edit <path>');
    expect(captured.stdoutText()).toContain('--scope <station>');
  });
});
