import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMMANDS } from '../src/commands.js';
import type { CliIO } from '../src/index.js';
import { runCli } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Tests for `cutwright broll index` and `cutwright broll search` (task
 * P7.12, F-69): index writes the rights-cleared library to the
 * workspace `.cutwright/broll-index.json`; search is read-only, returns
 * only rights-cleared candidates, and lists media excluded for
 * missing rights. The bridge runner is faked, so no filesystem scan
 * runs here; the real Python tool is covered by its pytest suite.
 */

/** Bridge options type the fake tool runner receives. */
type ToolOptions = Parameters<NonNullable<CliIO['toolRunner']>>[0];
/** Bridge result type the fake tool runner returns. */
type ToolResult = Awaited<ReturnType<NonNullable<CliIO['toolRunner']>>>;

/** One rights-cleared asset as the broll tool indexes it. */
const INDEXED_ASSET = {
  path: '/library/keyboard_typing_night.mp4',
  root: '/library',
  license: 'owned',
  source: 'Demo archive',
  tags: ['keyboard', 'typing', 'night'],
  description: 'Hands typing code at night',
  duration: 6.5,
} as const;
/** One media file excluded for its missing rights record. */
const EXCLUDED_ITEM = {
  path: '/library/unknown_source.mp4',
  reason: 'missing rights record',
} as const;
/** One search candidate as the broll tool writes it. */
const SEARCH_CANDIDATE = {
  path: INDEXED_ASSET.path,
  score: 1.5,
  matchedTerms: ['keyboard', 'night', 'typing'],
  trimStart: 0,
  trimEnd: 3,
  license: 'owned',
  source: 'Demo archive',
  tags: ['keyboard', 'typing', 'night'],
  description: 'Hands typing code at night',
  duration: 6.5,
} as const;

/**
 * Builds a fake broll bridge runner that records its calls and serves
 * the canned index/search answers from the tool's output folders.
 *
 * @returns The runner plus the options it was called with.
 */
function fakeBrollRunner(): {
  runner: NonNullable<CliIO['toolRunner']>;
  calls: ToolOptions[];
} {
  const calls: ToolOptions[] = [];
  const runner = (options: ToolOptions): Promise<ToolResult> => {
    calls.push(options);
    mkdirSync(options.outDir, { recursive: true });
    if (options.operation === 'index') {
      const indexPath = join(options.outDir, 'index.json');
      writeTextFile(
        indexPath,
        `${JSON.stringify({
          tool: 'broll',
          toolVersion: '0.1.0',
          roots: options.params.roots,
          indexedCount: 1,
          excluded: [EXCLUDED_ITEM],
          assets: [INDEXED_ASSET],
        })}\n`,
      );
      return Promise.resolve({ ok: true, outputs: { index: indexPath }, findings: [] });
    }
    if (options.operation === 'search') {
      const resultsPath = join(options.outDir, 'search.json');
      writeTextFile(
        resultsPath,
        `${JSON.stringify({
          query: options.params.query,
          indexedCount: 1,
          excluded: [EXCLUDED_ITEM],
          candidates: [SEARCH_CANDIDATE],
        })}\n`,
      );
      return Promise.resolve({ ok: true, outputs: { results: resultsPath }, findings: [] });
    }
    return Promise.reject(new Error(`unexpected operation ${options.operation}`));
  };
  return { runner, calls };
}

describe('cutwright broll (command table)', () => {
  it('lists broll index <folders> and broll search "<query>"', () => {
    const index = COMMANDS.find((item) => item.name === 'broll index');
    const search = COMMANDS.find((item) => item.name === 'broll search');
    expect(index?.args).toContain('<folders>');
    expect(search?.args).toContain('<query>');
  });
});

describe('cutwright broll index', () => {
  it('writes the index into the workspace .cutwright folder', async () => {
    const workspaceDir = makeTempDir('cutwright-broll-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const libraryDir = join(workspaceDir, 'library');
      mkdirSync(libraryDir, { recursive: true });
      const { runner, calls } = fakeBrollRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(['broll', 'index', 'library', '--json'], captured.io);
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tool).toBe('broll');
      expect(calls[0]?.operation).toBe('index');
      expect(calls[0]?.params).toEqual({ roots: [libraryDir] });
      const indexPath = join(workspaceDir, '.cutwright', 'broll-index.json');
      expect(pathExists(indexPath)).toBe(true);
      const document = JSON.parse(readTextFile(indexPath)) as Record<string, unknown>;
      expect(document.indexedCount).toBe(1);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('broll index');
      const result = resultRecord(envelope);
      expect(result.indexedCount).toBe(1);
      expect(result.indexFile).toBe('.cutwright/broll-index.json');
    } finally {
      removeTempDir(workspaceDir);
    }
  });
});

describe('cutwright broll search', () => {
  it('searches folders given on the command line and prints licence per hit', async () => {
    const dir = makeTempDir('cutwright-broll-search-');
    try {
      const libraryDir = join(dir, 'library');
      mkdirSync(libraryDir, { recursive: true });
      const { runner, calls } = fakeBrollRunner();
      const captured = captureCli({ cwd: dir, toolRunner: runner });
      const exitCode = await runCli(
        ['broll', 'search', 'typing keyboard at night', '--folder', 'library'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.operation).toBe('search');
      expect(calls[0]?.params).toMatchObject({
        query: 'typing keyboard at night',
        roots: [libraryDir],
      });
      const human = captured.stdoutText();
      expect(human).toContain('keyboard_typing_night.mp4');
      expect(human).toContain('owned');
    } finally {
      removeTempDir(dir);
    }
  });

  it('searches the saved workspace index when no folders are given', async () => {
    const workspaceDir = makeTempDir('cutwright-broll-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const indexPath = join(workspaceDir, '.cutwright', 'broll-index.json');
      writeTextFile(indexPath, '{"indexedCount": 1}\n');
      const { runner, calls } = fakeBrollRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(['broll', 'search', 'typing keyboard', '--json'], captured.io);
      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.inputs).toEqual({ index: indexPath });
      expect(calls[0]?.params).toMatchObject({ roots: [] });
      const envelope = parseEnvelopeJson(captured.stdoutText());
      const result = resultRecord(envelope);
      const candidates = result.candidates as Record<string, unknown>[];
      expect(candidates).toHaveLength(1);
      expect(candidates[0]?.license).toBe('owned');
      const excluded = result.excluded as Record<string, unknown>[];
      expect(excluded[0]?.reason).toBe('missing rights record');
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses to search with no index and no folders, without calling the tool', async () => {
    const workspaceDir = makeTempDir('cutwright-broll-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner, calls } = fakeBrollRunner();
      const captured = captureCli({ cwd: workspaceDir, toolRunner: runner });
      const exitCode = await runCli(['broll', 'search', 'typing', '--json'], captured.io);
      expect(exitCode).toBe(1);
      expect(calls).toEqual([]);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E8002');
    } finally {
      removeTempDir(workspaceDir);
    }
  });
});
