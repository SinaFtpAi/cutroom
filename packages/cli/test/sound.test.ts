import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Finding } from '@cutwright/core';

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
 * Tests for `cutwright sound search` and `cutwright sound fetch` (task
 * P6.10, F-59): search asks the Openverse bridge tool for openly
 * licensed sound and prints each hit with its credit; fetch lands the
 * file in the workspace `sound/sfx/` library with its credit appended
 * to the library `credits.txt`, once, and creates nothing when the
 * licence is refused or no workspace is found. The bridge runner is
 * faked, so no network is touched; the real Python tool is covered by
 * its own pytest suite.
 */

/** Bridge options type the fake sound runner receives. */
type SoundOptions = Parameters<NonNullable<CliIO['soundRunner']>>[0];
/** Bridge result type the fake sound runner returns. */
type SoundResult = Awaited<ReturnType<NonNullable<CliIO['soundRunner']>>>;

/** One search hit as the Openverse tool writes it to `hits.json`. */
const SEARCH_HIT = {
  id: 'eab8a6e2-0ac8-4615-9e0d-ebde30523783',
  title: 'Deep Whoosh #1',
  author: 'Kinoton',
  licence: 'cc0',
  licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
  credit: '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
  url: 'https://freesound.org/people/Kinoton/sounds/351256',
  fileUrl: 'https://cdn.example.org/351256.mp3',
  durationSeconds: 3.155,
  tags: ['whoosh', 'sfx'],
  filetype: 'mp3',
} as const;

/** File name the fetched recording lands under in the library. */
const FETCHED_NAME = 'eab8a6e2-deep-whoosh-1.mp3';
/** Bytes the fake fetch downloads. */
const FETCHED_BYTES = 'fake mp3 bytes for the whoosh\n';
/** Source record the Openverse tool writes next to the fetched file. */
const FETCH_RECORD = {
  id: SEARCH_HIT.id,
  title: SEARCH_HIT.title,
  path: FETCHED_NAME,
  kind: 'sfx',
  url: SEARCH_HIT.url,
  fileUrl: 'https://cdn.example.org/351256.mp3',
  author: SEARCH_HIT.author,
  licence: SEARCH_HIT.licence,
  licenceUrl: SEARCH_HIT.licenceUrl,
  credit: SEARCH_HIT.credit,
} as const;
/** Credit line the library credits file must carry for the fetch. */
const FETCH_CREDIT_LINE = `${FETCHED_NAME} | ${SEARCH_HIT.credit} | source: ${SEARCH_HIT.url}\n`;

/**
 * Builds a fake sound bridge runner that records its calls and serves
 * the canned search/fetch answers from the tool's output folders.
 *
 * @returns The runner plus the options it was called with.
 */
function fakeSoundRunner(): {
  runner: NonNullable<CliIO['soundRunner']>;
  calls: SoundOptions[];
} {
  const calls: SoundOptions[] = [];
  const runner = (options: SoundOptions): Promise<SoundResult> => {
    calls.push(options);
    mkdirSync(options.outDir, { recursive: true });
    if (options.operation === 'search') {
      const hitsPath = join(options.outDir, 'hits.json');
      writeTextFile(hitsPath, `${JSON.stringify([SEARCH_HIT])}\n`);
      return Promise.resolve({ ok: true, outputs: { hits: hitsPath }, findings: [] });
    }
    if (options.operation === 'fetch') {
      const filePath = join(options.outDir, FETCHED_NAME);
      writeTextFile(filePath, FETCHED_BYTES);
      const recordPath = join(options.outDir, 'source-record.json');
      writeTextFile(recordPath, `${JSON.stringify(FETCH_RECORD)}\n`);
      const creditsPath = join(options.outDir, 'credits.txt');
      writeTextFile(creditsPath, FETCH_CREDIT_LINE);
      return Promise.resolve({
        ok: true,
        outputs: { file: filePath, record: recordPath, credits: creditsPath },
        findings: [],
      });
    }
    return Promise.reject(new Error(`unexpected operation ${options.operation}`));
  };
  return { runner, calls };
}

/**
 * Builds a fake runner whose fetch is refused on licence grounds.
 *
 * @returns The runner plus the options it was called with.
 */
function refusingSoundRunner(): {
  runner: NonNullable<CliIO['soundRunner']>;
  calls: SoundOptions[];
} {
  const calls: SoundOptions[] = [];
  const refusal: Finding = {
    code: 'CR-E2131',
    severity: 'error',
    message: 'The licence by-nc is not allowed.',
    hint: 'Pass --licence cc0,by, or choose a cc0 or by recording.',
    docs: 'docs/findings/CR-E2131.md',
    data: { licence: 'by-nc' },
  };
  const runner = (options: SoundOptions): Promise<SoundResult> => {
    calls.push(options);
    return Promise.resolve({ ok: false, outputs: {}, findings: [refusal] });
  };
  return { runner, calls };
}

describe('cutwright sound (command table)', () => {
  it('lists sound search with --licence and sound fetch <id>', () => {
    const search = COMMANDS.find((item) => item.name === 'sound search');
    const fetch = COMMANDS.find((item) => item.name === 'sound fetch');
    expect(search?.args).toContain('<query>');
    expect(search?.flags.map((flag) => flag.name)).toContain('--licence');
    expect(fetch?.args).toContain('<id>');
  });
});

describe('cutwright sound search', () => {
  it('prints hits with their licence and credit in an envelope', async () => {
    const { runner, calls } = fakeSoundRunner();
    const captured = captureCli({ soundRunner: runner });
    const exitCode = await runCli(['sound', 'search', 'deep whoosh', '--json'], captured.io);
    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe('openverse');
    expect(calls[0]?.operation).toBe('search');
    expect(calls[0]?.params).toEqual({ query: 'deep whoosh', licences: ['cc0', 'by'], limit: 10 });
    const envelope = parseEnvelopeJson(captured.stdoutText());
    expect(envelope.command).toBe('sound search');
    expect(envelope.ok).toBe(true);
    const result = resultRecord(envelope);
    const hits = result.hits as Record<string, unknown>[];
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe(SEARCH_HIT.id);
    expect(hits[0]?.licence).toBe('cc0');
    expect(hits[0]?.author).toBe('Kinoton');
    expect(hits[0]?.credit).toContain('Kinoton');
    // The hit carries its direct file URL so a later fetch --from can
    // download it without the record endpoint (P6.10 fix round).
    expect(hits[0]?.fileUrl).toBe(SEARCH_HIT.fileUrl);
  });

  it('passes a custom --licence list through and shows hits to a human', async () => {
    const { runner, calls } = fakeSoundRunner();
    const captured = captureCli({ soundRunner: runner });
    const exitCode = await runCli(
      ['sound', 'search', 'whoosh', '--licence', 'CC0, BY'],
      captured.io,
    );
    expect(exitCode).toBe(0);
    expect(calls[0]?.params).toMatchObject({ licences: ['cc0', 'by'] });
    const human = captured.stdoutText();
    expect(human).toContain(SEARCH_HIT.id);
    expect(human).toContain('CC0');
    expect(human).toContain('Deep Whoosh #1');
    expect(human).toContain('Kinoton');
  });

  it('refuses a malformed --licence list before calling the tool', async () => {
    const { runner, calls } = fakeSoundRunner();
    const captured = captureCli({ soundRunner: runner });
    const exitCode = await runCli(
      ['sound', 'search', 'whoosh', '--licence', 'cc0,,by', '--json'],
      captured.io,
    );
    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
    const envelope = parseEnvelopeJson(captured.stdoutText());
    expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
  });

  it('refuses an empty query before calling the tool', async () => {
    const { runner, calls } = fakeSoundRunner();
    const captured = captureCli({ soundRunner: runner });
    const exitCode = await runCli(['sound', 'search', '', '--json'], captured.io);
    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
  });
});

describe('cutwright sound fetch', () => {
  it('lands the fetched file in the library with its credit in credits.txt', async () => {
    const workspaceDir = makeTempDir('cutwright-sound-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner, calls } = fakeSoundRunner();
      const captured = captureCli({ cwd: workspaceDir, soundRunner: runner });
      const exitCode = await runCli(['sound', 'fetch', SEARCH_HIT.id, '--json'], captured.io);
      expect(exitCode).toBe(0);
      expect(calls[0]?.operation).toBe('fetch');
      expect(calls[0]?.params).toMatchObject({ id: SEARCH_HIT.id, licences: ['cc0', 'by'] });
      const landed = join(workspaceDir, 'sound', 'sfx', FETCHED_NAME);
      expect(pathExists(landed)).toBe(true);
      expect(readTextFile(landed)).toBe(FETCHED_BYTES);
      expect(readTextFile(join(workspaceDir, 'sound', 'sfx', 'credits.txt'))).toBe(
        FETCH_CREDIT_LINE,
      );
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.command).toBe('sound fetch');
      const result = resultRecord(envelope);
      expect(result.file).toBe(`sound/sfx/${FETCHED_NAME}`);
      const source = result.source as Record<string, unknown>;
      expect(source.licence).toBe('cc0');
      expect(source.author).toBe('Kinoton');
      expect(source.url).toBe(SEARCH_HIT.url);
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('credits the file only once when fetched twice', async () => {
    const workspaceDir = makeTempDir('cutwright-sound-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner } = fakeSoundRunner();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const captured = captureCli({ cwd: workspaceDir, soundRunner: runner });
        const exitCode = await runCli(['sound', 'fetch', SEARCH_HIT.id, '--json'], captured.io);
        expect(exitCode).toBe(0);
      }
      expect(readTextFile(join(workspaceDir, 'sound', 'sfx', 'credits.txt'))).toBe(
        FETCH_CREDIT_LINE,
      );
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('passes a real search-output file to fetch --from (P6.10 fix round)', async () => {
    const workspaceDir = makeTempDir('cutwright-sound-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      // Exactly the document `sound search` writes/prints: a bare list
      // of Cutwright hit documents, fileUrl included.
      const savedPath = join(workspaceDir, 'saved-hits.json');
      writeTextFile(savedPath, `${JSON.stringify([SEARCH_HIT])}\n`);
      const { runner, calls } = fakeSoundRunner();
      const captured = captureCli({ cwd: workspaceDir, soundRunner: runner });
      const exitCode = await runCli(
        ['sound', 'fetch', SEARCH_HIT.id, '--from', 'saved-hits.json', '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      expect(calls[0]?.inputs).toEqual({ hits: savedPath });
      const savedHits = JSON.parse(readTextFile(savedPath)) as Record<string, unknown>[];
      expect(savedHits[0]?.fileUrl).toBe(SEARCH_HIT.fileUrl);
      expect(pathExists(join(workspaceDir, 'sound', 'sfx', FETCHED_NAME))).toBe(true);
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('writes nothing when the tool refuses the licence', async () => {
    const workspaceDir = makeTempDir('cutwright-sound-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const { runner } = refusingSoundRunner();
      const captured = captureCli({ cwd: workspaceDir, soundRunner: runner });
      const exitCode = await runCli(['sound', 'fetch', SEARCH_HIT.id, '--json'], captured.io);
      expect(exitCode).toBe(1);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E2131']);
      expect(pathExists(join(workspaceDir, 'sound', 'sfx'))).toBe(false);
    } finally {
      removeTempDir(workspaceDir);
    }
  });

  it('refuses to fetch outside a workspace and never calls the tool', async () => {
    const emptyDir = makeTempDir('cutwright-sound-empty-');
    try {
      const { runner, calls } = fakeSoundRunner();
      const captured = captureCli({ cwd: emptyDir, soundRunner: runner });
      const exitCode = await runCli(['sound', 'fetch', SEARCH_HIT.id, '--json'], captured.io);
      expect(exitCode).toBe(1);
      expect(calls).toEqual([]);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E8002');
      expect(existsSync(join(emptyDir, 'sound'))).toBe(false);
    } finally {
      removeTempDir(emptyDir);
    }
  });

  it('refuses to overwrite a library file that holds different bytes', async () => {
    const workspaceDir = makeTempDir('cutwright-sound-ws-');
    try {
      writeWorkspaceFixture(workspaceDir);
      const landed = join(workspaceDir, 'sound', 'sfx', FETCHED_NAME);
      writeTextFile(landed, 'different audio already in the library\n');
      const { runner } = fakeSoundRunner();
      const captured = captureCli({ cwd: workspaceDir, soundRunner: runner });
      const exitCode = await runCli(['sound', 'fetch', SEARCH_HIT.id, '--json'], captured.io);
      expect(exitCode).toBe(1);
      expect(readTextFile(landed)).toBe('different audio already in the library\n');
      expect(pathExists(join(workspaceDir, 'sound', 'sfx', 'credits.txt'))).toBe(false);
      expect(readFileSync(landed, 'utf8')).toContain('already in the library');
    } finally {
      removeTempDir(workspaceDir);
    }
  });
});
