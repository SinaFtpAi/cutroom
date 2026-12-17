import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { describe, expect, it, vi } from 'vitest';

import { parseMcpArgs, runMcpServer, scopeFromArgs } from '../src/entry.js';

describe('@cutwright/mcp entry', () => {
  it('parses --edit and --scope in either order', () => {
    expect(parseMcpArgs([])).toEqual({});
    expect(parseMcpArgs(['--scope', 'captions', '--edit', './edit'])).toEqual({
      scope: 'captions',
      edit: './edit',
    });
  });

  it('refuses an unknown flag and a missing value with CR-E8001', () => {
    expect(() => parseMcpArgs(['--workspace', 'x'])).toThrowError(/Unknown mcp server argument/);
    expect(() => parseMcpArgs(['--edit'])).toThrowError(/--edit needs a value/);
  });

  it('refuses --scope without --edit at entry with CR-E8001', async () => {
    const writeErr = vi.fn();
    const startServer = vi.fn(() => Promise.resolve());
    expect(() => scopeFromArgs({ scope: 'captions' }, '/work')).toThrowError(
      /--scope flag needs --edit/,
    );
    expect(
      await runMcpServer(['--scope', 'captions'], {
        cwd: '/work',
        repoRoot: '/repo',
        startServer,
        writeErr,
      }),
    ).toBe(2);
    expect(startServer).not.toHaveBeenCalled();
    expect(writeErr).toHaveBeenCalledTimes(1);
    expect(writeErr.mock.calls[0]?.[0]).toContain('CR-E8001');
  });

  it('resolves the edit folder and refuses one without edit.yaml with CR-E8002', () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-entry-'));
    try {
      const editDir = join(scratchDir, 'edit');
      mkdirSync(editDir);
      expect(() => scopeFromArgs({ edit: 'edit' }, scratchDir)).toThrowError(/No edit.yaml/);
      writeFileSync(join(editDir, 'edit.yaml'), 'version: 1\n');
      expect(scopeFromArgs({ edit: 'edit' }, scratchDir)).toEqual({ editDir });
      expect(scopeFromArgs({ edit: 'edit', scope: 'captions' }, scratchDir)).toEqual({
        editDir,
        station: 'captions',
      });
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('returns a usage code for a bad flag and a finding code for a bad edit', async () => {
    const writeErr = vi.fn();
    const startServer = vi.fn(() => Promise.resolve());
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-entry-'));
    try {
      expect(
        await runMcpServer(['--scope', 'editor'], {
          cwd: scratchDir,
          repoRoot: scratchDir,
          startServer,
          writeErr,
        }),
      ).toBe(2);
      expect(
        await runMcpServer(['--edit', 'missing'], {
          cwd: scratchDir,
          repoRoot: scratchDir,
          startServer,
          writeErr,
        }),
      ).toBe(1);
      expect(startServer).not.toHaveBeenCalled();
      expect(writeErr).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('reports a server refusal and lets an unexpected failure propagate', async () => {
    const writeErr = vi.fn();
    const refusal = new CutwrightError(
      finding('CR-E8002', { message: 'No edit here.', hint: 'Pass a real edit folder.' }),
    );
    expect(
      await runMcpServer([], {
        cwd: '/work',
        repoRoot: '/repo',
        writeErr,
        startServer: () => Promise.reject(refusal),
      }),
    ).toBe(1);
    expect(writeErr.mock.calls[0]?.[0]).toContain('CR-E8002');
    await expect(
      runMcpServer([], {
        cwd: '/work',
        repoRoot: '/repo',
        writeErr,
        startServer: () => Promise.reject(new Error('boom')),
      }),
    ).rejects.toThrow('boom');
  });

  it('writes refusals to the real stderr when no writer was injected', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await runMcpServer(['--bogus'], { cwd: '/work', repoRoot: '/repo' })).toBe(2);
      expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('CR-E8001'));
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('starts an unscoped server in the current folder', async () => {
    const startServer = vi.fn(() => Promise.resolve());
    expect(await runMcpServer([], { cwd: '/work', repoRoot: '/repo', startServer })).toBe(0);
    expect(startServer).toHaveBeenCalledTimes(1);
  });
});
