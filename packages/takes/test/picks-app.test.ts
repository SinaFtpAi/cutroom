import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { PicksManifest, TakesDocument, TimedWord } from '../src/index.js';
import {
  PICKS_CLIP_MEMORY_MB,
  assertSub4kProxy,
  buildPicksManifest,
  createPicksCommandRunner,
  execPicksCommand,
  manifestClipFiles,
  probeProxyDurationSeconds,
  probeProxyMedia,
  prunePicksClips,
  readChoicesText,
  renderChoicesTable,
  renderPicksClips,
  renderPicksPage,
  startPicksServer,
  validateChoices,
  writeChoices,
} from '../src/index.js';

/**
 * Tests for the picks app (task P4.02), ported behaviour for behaviour
 * from the Studio takepick test suite: manifest excerpts and clip
 * names, the choices validator, the atomic store, clip rendering
 * against a fake ffmpeg runner, and the loopback server routes.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-picks-app-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Proxy duration the fake ffprobe answers with, as in the Studio suite. */
const PROXY_DURATION_SECONDS = 391.29;

/** The document the Studio test reel carries, as a parsed takes document. */
function testDocument(): TakesDocument {
  return {
    title: 'Test reel, the even alleys',
    key: 'test-reel',
    port: 8768,
    source: 'footage/TEST.MOV',
    proxy: 'tmp/take-choice/proxy.mp4',
    transcript: 'transcripts/TEST.json',
    handles: 0.4,
    region_pad: 2,
    intro: 'Pick one take per line.',
    questions: [
      {
        id: 'layout',
        text: 'Which layout for the graphics?',
        options: [
          { id: 'split', label: 'Graphic on top, face below', pick: true },
          { id: 'full', label: 'Full frame', note: 'no graphic' },
        ],
      },
    ],
    lines: [
      {
        id: '1',
        script: 'سلام SQLite',
        takes: [
          { start: 12.3, end: 15.8 },
          { start: 20.1, end: 24, pick: true, note: 'short fact' },
        ],
      },
      { id: '2', script: 'خط دوم', optional: true, takes: [] },
    ],
  };
}

/** Transcript words of the Studio test reel. */
function testWords(): TimedWord[] {
  return [
    { text: 'سلام', start: 12.5, end: 13 },
    { text: 'SQLite', start: 13.1, end: 14 },
    { text: 'late', start: 15.9, end: 16.2 },
  ];
}

/**
 * Builds the manifest of {@link testDocument}.
 *
 * @param durationSeconds - Proxy duration in seconds.
 * @returns The manifest.
 */
function testManifest(durationSeconds = PROXY_DURATION_SECONDS): PicksManifest {
  return buildPicksManifest(testDocument(), testWords(), durationSeconds);
}

/**
 * The choices object the page posts for the test reel, valid by construction.
 *
 * @returns A fresh valid choices object.
 */
function validChoices(): Record<string, unknown> {
  return {
    lines: {
      '1': { choice: 'take', take: 2, start: 20.1, end: 24, note: '' },
      '2': { choice: 'skip', note: '' },
    },
    answers: { layout: { options: ['split'], note: '' } },
  };
}

/**
 * Runs a closure expected to throw a CutwrightError and returns its finding,
 * so message assertions stay typed.
 *
 * @param run - The throwing closure.
 * @returns The thrown finding.
 */
function thrownFinding(run: () => unknown): { code: string; message: string; hint: string } {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CutwrightError);
    if (error instanceof CutwrightError) {
      return error.finding;
    }
    throw error;
  }
  throw new Error('expected the closure to throw');
}

/**
 * A fake external-program runner: records commands, answers ffprobe with
 * the test duration, and writes the output file ffmpeg would write.
 */
class FakeRunner {
  /** Every command line seen, in order. */
  readonly commands: string[][] = [];

  /**
   * Records one command and simulates its output.
   *
   * @param command - Program and arguments.
   * @returns The fake standard output.
   */
  run = (command: readonly string[]): Promise<string> => {
    this.commands.push([...command]);
    if (command[0] === 'ffprobe') {
      return Promise.resolve(`${String(PROXY_DURATION_SECONDS)}\n`);
    }
    const targetPath = command[command.length - 1];
    if (targetPath !== undefined) {
      writeFileSync(targetPath, 'fake');
    }
    return Promise.resolve('');
  };

  /** Commands that encode a video clip (they carry the codec flag). */
  clipCommands(): string[][] {
    return this.commands.filter((command) => command.includes('libx264'));
  }

  /** Commands that write a poster still (they take a single frame). */
  posterCommands(): string[][] {
    return this.commands.filter((command) => command.includes('-frames:v'));
  }
}

describe('buildPicksManifest (P4.02)', () => {
  it('picks transcript words by midpoint for the take excerpt', () => {
    const manifest = testManifest();
    // The word at 15.9 starts inside take 1 but its midpoint is outside.
    expect(manifest.lines[0]?.takes[0]?.text).toBe('سلام SQLite');
    expect(manifest.lines[0]?.takes[1]?.text).toBe('');
  });

  it('uses the midpoint of a straddling word', () => {
    const manifest = buildPicksManifest(
      testDocument(),
      [{ text: 'straddle', start: 15.7, end: 15.9 }],
      PROXY_DURATION_SECONDS,
    );
    expect(manifest.lines[0]?.takes[0]?.text).toBe('straddle');
  });

  it('names clips and regions from the rounded clip times', () => {
    const manifest = testManifest();
    const firstTake = manifest.lines[0]?.takes[0];
    const secondTake = manifest.lines[0]?.takes[1];
    const region = manifest.lines[0]?.region;
    expect(firstTake?.clip_name).toBe('1-01-001190-001620.mp4');
    expect(firstTake?.src).toBe('/clips/1-01-001190-001620.mp4');
    expect(secondTake?.clip_name).toBe('1-02-001970-002440.mp4');
    expect(region?.clip_name).toBe('1-whole-001030-002600.mp4');
    expect(manifestClipFiles(manifest)).toContain('1-whole-001030-002600.jpg');
  });

  it('clamps clip times at zero and at the duration', () => {
    const document = testDocument();
    document.lines[0] = {
      id: '1',
      script: 'سلام SQLite',
      takes: [{ start: 390, end: 391.29 }],
    };
    const manifest = buildPicksManifest(document, [], PROXY_DURATION_SECONDS);
    expect(manifest.lines[0]?.takes[0]?.clip_start).toBe(389.6);
    expect(manifest.lines[0]?.takes[0]?.clip_end).toBe(391.29);
  });

  it('leaves the region null when a line has no takes', () => {
    expect(testManifest().lines[1]?.region).toBeNull();
  });

  it('rejects a take that ends past the proxy duration', () => {
    const document = testDocument();
    document.lines[0] = {
      id: '1',
      script: 'سلام SQLite',
      takes: [{ start: 12.3, end: 400 }],
    };
    const finding = thrownFinding(() => buildPicksManifest(document, [], PROXY_DURATION_SECONDS));
    expect(finding.code).toBe('CR-E3701');
    expect(finding.message).toContain('past the proxy duration');
  });
});

describe('validateChoices (P4.02)', () => {
  it('accepts the object the page posts, unchanged', () => {
    expect(validateChoices(validChoices(), testManifest())).toEqual(validChoices());
  });

  const invalidCases: [string, (body: ReturnType<typeof validChoices>) => void][] = [
    [
      'take number out of range',
      (body) => {
        (body.lines as Record<string, Record<string, unknown>>)['1'] = {
          choice: 'take',
          take: 5,
          start: 20.1,
          end: 24,
          note: '',
        };
      },
    ],
    [
      'take start does not match the take',
      (body) => {
        const line = (body.lines as Record<string, Record<string, unknown>>)['1'];
        if (line !== undefined) {
          line.start = 20.5;
        }
      },
    ],
    [
      'other range past the duration',
      (body) => {
        (body.lines as Record<string, Record<string, unknown>>)['1'] = {
          choice: 'other',
          start: 1,
          end: 400,
          note: '',
        };
      },
    ],
    [
      'skip with extra keys',
      (body) => {
        const line = (body.lines as Record<string, Record<string, unknown>>)['2'];
        if (line !== undefined) {
          line.start = 1;
        }
      },
    ],
    [
      'missing line id',
      (body) => {
        delete (body.lines as Record<string, unknown>)['2'];
      },
    ],
    [
      'radio question with two options',
      (body) => {
        const answer = (body.answers as Record<string, Record<string, unknown>>).layout;
        if (answer !== undefined) {
          answer.options = ['split', 'full'];
        }
      },
    ],
    [
      'unknown option id',
      (body) => {
        const answer = (body.answers as Record<string, Record<string, unknown>>).layout;
        if (answer !== undefined) {
          answer.options = ['nope'];
        }
      },
    ],
    [
      'note is not a string',
      (body) => {
        const line = (body.lines as Record<string, Record<string, unknown>>)['1'];
        if (line !== undefined) {
          line.note = 3;
        }
      },
    ],
    [
      'missing answers entry',
      (body) => {
        body.answers = {};
      },
    ],
  ];

  for (const [name, mutate] of invalidCases) {
    it(`rejects ${name} with CR-E3701`, () => {
      const body = validChoices();
      mutate(body);
      const finding = thrownFinding(() => validateChoices(body, testManifest()));
      expect(finding.code).toBe('CR-E3701');
      expect(finding.message.length).toBeGreaterThan(0);
    });
  }

  it('overrides the registry hint with the choices fix', () => {
    const body = validChoices();
    body.answers = {};
    const found = thrownFinding(() => validateChoices(body, testManifest()));
    expect(found.hint).toContain('picks --open');
    expect(found.hint).toContain('choices.json');
    expect(found.hint).not.toContain('burst input');
  });

  it('rejects a non-object body and extra top-level keys', () => {
    expect(thrownFinding(() => validateChoices('nope', testManifest())).code).toBe('CR-E3701');
    const body = validChoices();
    body.extra = true;
    expect(thrownFinding(() => validateChoices(body, testManifest())).message).toContain(
      'exactly the keys',
    );
  });
});

describe('choices store (P4.02)', () => {
  it('reads an empty object when nothing is saved', async () => {
    const path = join(scratchDir(), 'edit', 'choices.json');
    expect(await readChoicesText(path)).toBe('{}\n');
    expect(existsSync(path)).toBe(false);
  });

  it('writes atomically and reads the saved choices back', async () => {
    const dir = scratchDir();
    const path = join(dir, 'choices.json');
    const choices = validateChoices(validChoices(), testManifest());
    await writeChoices(path, choices);
    expect(JSON.parse(await readChoicesText(path)) as unknown).toEqual(validChoices());
    // No temp file survives the rename.
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true);
  });

  it('wraps a write filesystem failure as CR-E4303 instead of a bare Error', async () => {
    const dir = scratchDir();
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'a file, not a folder');
    const caught = await writeChoices(
      join(blocker, 'choices.json'),
      validateChoices(validChoices(), testManifest()),
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E4303');
      expect(caught.finding.message).toContain('could not be saved');
    }
  });

  it('wraps a read filesystem failure as CR-E4303 instead of a bare Error', async () => {
    const dir = scratchDir();
    const caught = await readChoicesText(dir).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E4303');
    }
  });
});

describe('renderChoicesTable (P4.02)', () => {
  it('prints one row per line and question with times and length', () => {
    const table = renderChoicesTable(testManifest(), validChoices());
    const header = (table.split('\n')[0] ?? '').split('|').map((cell) => cell.trim());
    expect(header).toEqual(['id', 'choice', 'take', 'start', 'end', 'length', 'note']);
    expect(table).toContain('take');
    expect(table).toContain('20.10');
    expect(table).toContain('24.00');
    expect(table).toContain('3.90');
    expect(table).toContain('layout');
    expect(table).toContain('split');
  });

  it('shows dashes for missing parts', () => {
    const table = renderChoicesTable(testManifest(), {});
    expect(table).toContain('-');
  });
});

describe('clips (P4.02)', () => {
  it('probes the proxy duration through the shared media probe', async () => {
    const dir = scratchDir();
    const proxyPath = join(dir, 'proxy.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x568:rate=10:duration=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        proxyPath,
      ],
      { stdio: 'pipe' },
    );
    const duration = await probeProxyDurationSeconds(proxyPath);
    expect(duration).toBeGreaterThan(0.5);
    expect(duration).toBeLessThan(2);
  });

  it('reports a missing proxy as CR-E3001 and a corrupt one as CR-E3002', async () => {
    const dir = scratchDir();
    const missing = thrownAsyncCode(
      await probeProxyDurationSeconds(join(dir, 'missing.mp4')).catch((error: unknown) => error),
    );
    // The media package's missing-file code, shared by every probe site.
    expect(missing).toBe('CR-E3001');
    const proxyPath = join(dir, 'proxy.mp4');
    writeFileSync(proxyPath, 'not a video');
    const corrupt = thrownAsyncCode(
      await probeProxyDurationSeconds(proxyPath).catch((error: unknown) => error),
    );
    expect(corrupt).toBe('CR-E3002');
  });

  it('maps an aborted program run to CR-E4306, not a crash', async () => {
    const controller = new AbortController();
    const caught = execPicksCommand(['sleep', '10'], controller.signal).catch(
      (error: unknown) => error,
    );
    controller.abort();
    const thrown = await caught;
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E4306');
    }
  });

  it('maps a program run past its timeout to CR-E2002, distinct from an abort', async () => {
    const runner = createPicksCommandRunner(100);
    const caught = await runner(['sleep', '10']).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E2002');
      expect(caught.finding.message).toContain('timed out');
    }
  });

  it('wraps a part-file rename failure as CR-E4303 and removes the part', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const proxyPath = join(dir, 'proxy.mp4');
    writeFileSync(proxyPath, 'proxy');
    const manifest = testManifest();
    const firstClip = manifest.lines[0]?.takes[0]?.clip_name ?? '';
    // An empty target makes the clip "not ready" while still blocking
    // the rename of a directory part file over it.
    writeFileSync(join(clipsDir, firstClip), '');
    const dirRunner = (command: readonly string[]): Promise<string> => {
      const targetPath = command[command.length - 1] ?? '';
      mkdirSync(targetPath, { recursive: true });
      return Promise.resolve('');
    };
    const caught = await renderPicksClips(manifest, proxyPath, clipsDir, dirRunner).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E4303');
    }
    const partPath = join(clipsDir, firstClip.replace(/\.mp4$/, '.part.mp4'));
    expect(existsSync(partPath)).toBe(false);
  });

  it('wraps a missing real program as CR-E2001 instead of a plain Error', async () => {
    const caught = await execPicksCommand(['cutwright-no-such-program-p4-02']).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E2001');
      expect(caught.finding.hint).toContain('sudo apt install ffmpeg');
    }
  });

  it('refuses a 4K proxy before rendering clips from it', async () => {
    // The picker declares no 4K decoder, so a 4K proxy must be
    // refused (CR-E3701) instead of decoding 4K streams uncapped;
    // either dimension reaching 4K qualifies.
    const refused = thrownFinding(() => {
      assertSub4kProxy({ width: 3840, height: 2160 }, '/reel/proxy.mp4');
    });
    expect(refused.code).toBe('CR-E3701');
    expect(refused.message).toContain('4K');
    const tallRefused = thrownFinding(() => {
      assertSub4kProxy({ width: 720, height: 2160 }, '/reel/proxy.mp4');
    });
    expect(tallRefused.code).toBe('CR-E3701');
    // A sub-4K proxy (the proxy node's output) passes untouched.
    expect(() => {
      assertSub4kProxy({ width: 720, height: 1280 }, '/reel/proxy.mp4');
    }).not.toThrow();
    // The shared probe reports real dimensions for the guard.
    const dir = scratchDir();
    const proxyPath = join(dir, 'proxy.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x568:rate=10:duration=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        proxyPath,
      ],
      { stdio: 'pipe' },
    );
    const info = await probeProxyMedia(proxyPath);
    expect(info.width).toBe(320);
    expect(info.height).toBe(568);
    expect(info.durationSeconds).toBeGreaterThan(0.5);
  });

  it('runs real picker commands through the capped media runner', async () => {
    // execPicksCommand is the capped @cutwright/media runner at
    // PICKS_CLIP_MEMORY_MB: a real ffmpeg answers, and a missing
    // program still maps to CR-E2001 (never a bare execFile spawn).
    expect(PICKS_CLIP_MEMORY_MB).toBeGreaterThan(0);
    const version = await execPicksCommand(['ffmpeg', '-version']);
    expect(version).toContain('ffmpeg version');
  });

  it('retries a poster after an interrupted render instead of skipping a corrupt one', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const proxyPath = join(dir, 'proxy.mp4');
    writeFileSync(proxyPath, 'proxy');
    const manifest = testManifest();
    let posterAttempts = 0;
    const flakyRunner = (command: readonly string[]): Promise<string> => {
      const targetPath = command[command.length - 1] ?? '';
      if (command.includes('-frames:v')) {
        posterAttempts += 1;
        if (posterAttempts === 1) {
          // The interrupted render leaves only its part file behind.
          writeFileSync(targetPath, 'partial');
          return Promise.reject(new Error('killed mid poster'));
        }
      }
      writeFileSync(targetPath, 'fake');
      return Promise.resolve('');
    };
    await expect(renderPicksClips(manifest, proxyPath, clipsDir, flakyRunner)).rejects.toThrow(
      CutwrightError,
    );
    const firstClip = manifest.lines[0]?.takes[0]?.clip_name ?? '';
    const posterPath = join(clipsDir, firstClip.replace(/\.mp4$/, '.jpg'));
    expect(existsSync(posterPath)).toBe(false);
    await renderPicksClips(manifest, proxyPath, clipsDir, flakyRunner);
    expect(existsSync(posterPath)).toBe(true);
    expect(posterAttempts).toBeGreaterThan(1);
  });

  it('renders clips and posters once and skips existing files', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const proxyPath = join(dir, 'proxy.mp4');
    writeFileSync(proxyPath, 'proxy');
    const runner = new FakeRunner();
    const manifest = testManifest();

    await renderPicksClips(manifest, proxyPath, clipsDir, runner.run);
    expect(runner.clipCommands()).toHaveLength(3);
    expect(runner.posterCommands()).toHaveLength(3);

    await renderPicksClips(manifest, proxyPath, clipsDir, runner.run);
    expect(runner.clipCommands()).toHaveLength(3);

    rmSync(join(clipsDir, '1-01-001190-001620.mp4'));
    await renderPicksClips(manifest, proxyPath, clipsDir, runner.run);
    expect(runner.clipCommands()).toHaveLength(4);
  });

  it('prunes only unreferenced clip names', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const manifest = testManifest();
    for (const name of [
      '1-01-001190-001620.mp4',
      '1-09-000100-000200.mp4',
      '1-09-000100-000200.jpg',
      'notes.txt',
      '1-09-000100-000200.part.mp4',
    ]) {
      writeFileSync(join(clipsDir, name), 'x');
    }
    const deleted = await prunePicksClips(clipsDir, manifest);
    expect(deleted).toEqual(['1-09-000100-000200.jpg', '1-09-000100-000200.mp4']);
    expect(existsSync(join(clipsDir, 'notes.txt'))).toBe(true);
    expect(existsSync(join(clipsDir, '1-09-000100-000200.part.mp4'))).toBe(true);
    expect(existsSync(join(clipsDir, '1-01-001190-001620.mp4'))).toBe(true);
  });

  it('wraps an unlistable clips folder as CR-E4303 instead of reading as empty', async () => {
    const dir = scratchDir();
    const caught = await prunePicksClips(join(dir, 'missing-clips'), testManifest()).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E4303');
      expect(caught.finding.message).toContain('missing-clips');
    }
  });
});

/**
 * Reads the finding code of a caught value, for async rejection assertions.
 *
 * @param error - The caught value.
 * @returns Its finding code, or a marker when it carries none.
 */
function thrownAsyncCode(error: unknown): string {
  return error instanceof CutwrightError ? error.finding.code : 'not-a-cutwright-error';
}

describe('page script copies (P4.02)', () => {
  it('keeps the TS and Python picks.js byte-identical', () => {
    // The Python takepick page is the original this page was ported
    // from; the two copies must not drift apart by hand edits.
    const tsCopy = readFileSync(new URL('../src/app/page/picks.js', import.meta.url));
    const pyCopy = readFileSync(
      new URL('../../../py/tools/takepick/src/takepick/page/picks.js', import.meta.url),
    );
    expect(tsCopy.equals(pyCopy)).toBe(true);
  });
});

describe('renderPicksPage (P4.02)', () => {
  it('escapes reel text and keeps script breakouts out of the data', () => {
    const document = testDocument();
    document.title = 'Reel </script><script>alert(1)</script>';
    document.intro = '<b>intro</b>';
    const page = renderPicksPage(buildPicksManifest(document, [], PROXY_DURATION_SECONDS));
    expect(page).toContain('Choose the takes');
    expect(page).not.toContain('<script>alert(1)</script>');
    expect(page).toContain('\\u003c/script>');
    expect(page).toContain('/picks.js');
    expect(page).toContain('/picks.css');
  });
});

describe('picks server (P4.02)', () => {
  it('serves the page, choices, clips with ranges, and saves valid posts', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const manifest = testManifest();
    const clipName = manifest.lines[0]?.takes[0]?.clip_name ?? '';
    writeFileSync(join(clipsDir, clipName), Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
    const choicesPath = join(dir, 'edit', 'choices.json');
    mkdirSync(join(dir, 'edit'), { recursive: true });

    const server = await startPicksServer({
      manifest,
      clipsDir,
      choicesPath,
      port: 0,
      takesHash: 'a'.repeat(64),
    });
    try {
      const pageResponse = await fetch(`${server.url}/`);
      expect(pageResponse.status).toBe(200);
      expect(await pageResponse.text()).toContain('Choose the takes');

      const emptyChoices = await fetch(`${server.url}/choices.json`);
      expect(emptyChoices.status).toBe(200);
      expect(emptyChoices.headers.get('cache-control')).toBe('no-store');
      expect(await emptyChoices.json()).toEqual({});

      const health = await fetch(`${server.url}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        ok: true,
        port: server.port,
        takesHash: 'a'.repeat(64),
      });

      const saved = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: JSON.stringify(validChoices()),
      });
      expect(saved.status).toBe(204);
      expect(JSON.parse(readFileSync(choicesPath, 'utf8')) as unknown).toEqual(validChoices());

      const broken = validChoices();
      (broken.lines as Record<string, Record<string, unknown>>)['1'] = {
        choice: 'take',
        take: 9,
        note: '',
      };
      const refused = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: JSON.stringify(broken),
      });
      expect(refused.status).toBe(400);
      expect(JSON.parse(readFileSync(choicesPath, 'utf8')) as unknown).toEqual(validChoices());

      const ranged = await fetch(`${server.url}/clips/${clipName}`, {
        headers: { Range: 'bytes=2-5' },
      });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-range')).toBe('bytes 2-5/256');
      expect(ranged.headers.get('accept-ranges')).toBe('bytes');
      expect([...new Uint8Array(await ranged.arrayBuffer())]).toEqual([2, 3, 4, 5]);

      const traversal = await fetch(`${server.url}/clips/../../x`);
      expect(traversal.status).toBe(404);

      const unknown = await fetch(`${server.url}/nope`);
      expect(unknown.status).toBe(404);

      const wrongOrigin = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
        body: JSON.stringify(validChoices()),
      });
      expect(wrongOrigin.status).toBe(400);

      const notJson = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: 'not json',
      });
      expect(notJson.status).toBe(400);

      const unsat = await fetch(`${server.url}/clips/${clipName}`, {
        headers: { Range: 'bytes=999-1000' },
      });
      expect(unsat.status).toBe(416);
      expect(unsat.headers.get('content-range')).toBe('bytes */256');

      const openEnded = await fetch(`${server.url}/clips/${clipName}`, {
        headers: { Range: 'bytes=250-' },
      });
      expect(openEnded.status).toBe(206);
      expect(openEnded.headers.get('content-range')).toBe('bytes 250-255/256');
      expect([...new Uint8Array(await openEnded.arrayBuffer())]).toEqual([
        250, 251, 252, 253, 254, 255,
      ]);

      // Raw requests: fetch would supply its own Origin, so missing and
      // rebinding headers are set (or omitted) by hand here.
      const postRaw = (headers: Record<string, string>, body: string): Promise<number> =>
        new Promise((resolvePromise, rejectPromise) => {
          const request = httpRequest(
            { host: '127.0.0.1', port: server.port, path: '/choices', method: 'POST', headers },
            (response) => {
              response.resume();
              response.on('end', () => {
                resolvePromise(response.statusCode ?? 0);
              });
            },
          );
          request.on('error', rejectPromise);
          request.end(body);
        });
      const validBody = JSON.stringify(validChoices());
      const missingOrigin = await postRaw(
        {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(validBody)),
        },
        validBody,
      );
      expect(missingOrigin).toBe(400);
      const rebinding = await postRaw(
        {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(validBody)),
          Host: 'evil.example',
          Origin: 'http://evil.example',
        },
        validBody,
      );
      expect(rebinding).toBe(400);
      const wrongType = await postRaw(
        {
          'Content-Type': 'text/plain',
          'Content-Length': String(Buffer.byteLength(validBody)),
          Origin: server.url,
        },
        validBody,
      );
      expect(wrongType).toBe(400);

      const secondBind = await startPicksServer({
        manifest,
        clipsDir,
        choicesPath,
        port: server.port,
      }).catch((error: unknown) => error);
      expect(secondBind).toBeInstanceOf(CutwrightError);
      if (secondBind instanceof CutwrightError) {
        // The dedicated picks-port code, never the edit-run code CR-E4301:
        // one code, one meaning (quality section 3.5).
        expect(secondBind.finding.code).toBe('CR-E4308');
        expect(secondBind.finding.hint).toContain('--status');
      }
    } finally {
      await server.close();
    }
  });

  it('refuses non-loopback Host on every GET and serves only manifest clips', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const manifest = testManifest();
    const clipName = manifest.lines[0]?.takes[0]?.clip_name ?? '';
    writeFileSync(join(clipsDir, clipName), 'clip-bytes');
    // Pattern-shaped but never listed by this manifest: must stay private.
    const unlistedName = '1-09-000100-000200.mp4';
    writeFileSync(join(clipsDir, unlistedName), 'planted-bytes');
    const server = await startPicksServer({
      manifest,
      clipsDir,
      choicesPath: join(dir, 'choices.json'),
      port: 0,
      takesHash: 'a'.repeat(64),
      instanceId: 'test-instance-id',
    });
    try {
      const rawGet = (path: string, host: string): Promise<number> =>
        new Promise((resolvePromise, rejectPromise) => {
          const request = httpRequest(
            { host: '127.0.0.1', port: server.port, path, method: 'GET', headers: { Host: host } },
            (response) => {
              response.resume();
              response.on('end', () => {
                resolvePromise(response.statusCode ?? 0);
              });
            },
          );
          request.on('error', rejectPromise);
          request.end();
        });
      // DNS rebinding reaches the server under the attacker's host:
      // every read route refuses it before routing, not just POSTs.
      for (const path of ['/', '/health', '/choices.json', `/clips/${clipName}`]) {
        expect(await rawGet(path, 'evil.example'), path).toBe(400);
      }
      // Loopback reads still work, and /health proves this instance.
      const health = await fetch(`${server.url}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        ok: true,
        port: server.port,
        pid: process.pid,
        instanceId: 'test-instance-id',
        takesHash: 'a'.repeat(64),
      });
      const listed = await fetch(`${server.url}/clips/${clipName}`);
      expect(listed.status).toBe(200);
      expect(await listed.text()).toBe('clip-bytes');
      // A pattern-matching but unlisted clip file is never served.
      const unlisted = await fetch(`${server.url}/clips/${unlistedName}`);
      expect(unlisted.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('records one picks feedback line per changed line on each choices save', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const workspaceDir = join(dir, 'workspace');
    const feedbackErrors: unknown[] = [];
    const server = await startPicksServer({
      manifest: testManifest(),
      clipsDir,
      choicesPath: join(dir, 'choices.json'),
      port: 0,
      feedback: {
        workspaceDir,
        edit: 'reels/demo/edit',
        onError: (error) => feedbackErrors.push(error),
      },
    });
    const post = (body: Record<string, unknown>): Promise<Response> =>
      fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: JSON.stringify(body),
      });
    const feedbackLines = (): Record<string, unknown>[] => {
      const path = join(workspaceDir, '.cutwright', 'feedback.jsonl');
      return existsSync(path)
        ? readFileSync(path, 'utf8')
            .split('\n')
            .filter((line) => line.trim() !== '')
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];
    };
    try {
      // First save: nothing saved before, so both lines are new.
      expect((await post(validChoices())).status).toBe(204);
      const first = feedbackLines();
      expect(first.map((event) => event.topic)).toEqual(['1', '2']);
      expect(first[0]).toMatchObject({
        kind: 'direct-change',
        station: 'takes',
        edit: 'reels/demo/edit',
        text: 'Picked take take-2 for line 1.',
        responseDiff: { lineId: '1', takeId: 'take-2' },
      });
      expect(first[1]).toMatchObject({ text: 'Skipped line 2.' });

      // Second save changes only line 2's note: exactly one more line.
      const edited = validChoices();
      const editedLines = edited.lines as Record<string, Record<string, unknown>>;
      editedLines['2'] = { choice: 'skip', note: 'retake later' };
      expect((await post(edited)).status).toBe(204);
      const second = feedbackLines();
      expect(second).toHaveLength(3);
      expect(second[2]).toMatchObject({ topic: '2', responseDiff: { lineId: '2' } });

      // Saving the same choices again records nothing.
      expect((await post(edited)).status).toBe(204);
      expect(feedbackLines()).toHaveLength(3);
      expect(feedbackErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('still saves choices when the feedback append fails', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    // A file where the workspace folder should be: every append fails.
    const blockedWorkspace = join(dir, 'not-a-folder');
    writeFileSync(blockedWorkspace, 'a file, not a folder');
    const feedbackErrors: unknown[] = [];
    const server = await startPicksServer({
      manifest: testManifest(),
      clipsDir,
      choicesPath: join(dir, 'choices.json'),
      port: 0,
      feedback: {
        workspaceDir: blockedWorkspace,
        onError: (error) => feedbackErrors.push(error),
      },
    });
    try {
      const saved = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: JSON.stringify(validChoices()),
      });
      expect(saved.status).toBe(204);
      expect(JSON.parse(readFileSync(join(dir, 'choices.json'), 'utf8'))).toEqual(validChoices());
      expect(feedbackErrors).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('answers a choices write failure with 500 and the finding reason', async () => {
    const dir = scratchDir();
    const clipsDir = join(dir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'a file, not a folder');
    const server = await startPicksServer({
      manifest: testManifest(),
      clipsDir,
      choicesPath: join(blocker, 'choices.json'),
      port: 0,
    });
    try {
      const refused = await fetch(`${server.url}/choices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: server.url },
        body: JSON.stringify(validChoices()),
      });
      expect(refused.status).toBe(500);
      expect(await refused.text()).toContain('could not be saved');
    } finally {
      await server.close();
    }
  });
});
