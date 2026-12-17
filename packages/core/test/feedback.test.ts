import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FeedbackEventSchema } from '@cutwright/schema';
import type { FeedbackEvent } from '@cutwright/schema';

import type { FeedbackEventInput } from '../src/index.js';
import {
  CutwrightError,
  FEEDBACK_ARGUMENT_CODE,
  FEEDBACK_CORRUPT_CODE,
  FeedbackStore,
  makeFeedbackEvent,
} from '../src/index.js';

/** Repository root, resolved from this test file (`packages/core/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** `@cutwright/core` package root, the working directory for append children. */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Vitest CLI of the root workspace, used to spawn the append children. */
const vitestCliPath = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

/** Fixed instant the event factory stamps by default in these tests. */
const FIXED_AT = '2026-12-14T10:00:00.000Z';

/** Temp workspace roots created by the store tests, removed afterwards. */
const tempRoots: string[] = [];

/**
 * Creates one temp workspace root and registers it for cleanup.
 *
 * @returns The absolute temp root path.
 */
async function makeTempWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cutwright-feedback-'));
  tempRoots.push(root);
  return root;
}

beforeEach(() => {
  tempRoots.length = 0;
});

afterEach(async () => {
  for (const root of tempRoots) {
    await rm(root, { recursive: true, force: true });
  }
  tempRoots.length = 0;
});

/**
 * Builds one valid feedback event for store tests.
 *
 * @param overrides - Input fields to replace on the valid default.
 * @returns The built event, typed through the schema package.
 */
function sampleEvent(overrides: Partial<FeedbackEventInput> = {}): FeedbackEvent {
  return makeFeedbackEvent(
    {
      kind: 'note',
      edit: 'reels/demo',
      formatId: 'demo/reel',
      station: 'takes',
      authorId: 'demo',
      range: { startFrame: 90, endFrame: 150 },
      topic: 'opening line',
      text: 'The first take reads clearer.',
      responseDiff: { lineId: 'L01', takeId: 'take-2' },
      ...overrides,
    },
    { at: FIXED_AT },
  );
}

/**
 * Reads the non-empty lines of one workspace feedback file.
 *
 * @param workspaceRoot - Workspace root owning `.cutwright/feedback.jsonl`.
 * @returns The file lines, without trailing empty entries.
 */
function readFeedbackLines(workspaceRoot: string): string[] {
  const filePath = join(workspaceRoot, '.cutwright', 'feedback.jsonl');
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

describe('makeFeedbackEvent (P7.10)', () => {
  it('mints an id and timestamp and keeps every supplied field', () => {
    const event = sampleEvent();
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.at).toBe(FIXED_AT);
    expect(event.kind).toBe('note');
    expect(event.edit).toBe('reels/demo');
    expect(event.formatId).toBe('demo/reel');
    expect(event.station).toBe('takes');
    expect(event.authorId).toBe('demo');
    expect(event.range).toEqual({ startFrame: 90, endFrame: 150 });
    expect(event.topic).toBe('opening line');
    expect(event.text).toBe('The first take reads clearer.');
    expect(event.responseDiff).toEqual({ lineId: 'L01', takeId: 'take-2' });
    expect(FeedbackEventSchema.safeParse(event).success).toBe(true);
  });

  it('carries only the fields that were set, with no undefined keys', () => {
    const event = makeFeedbackEvent({ kind: 'direct-change' }, { at: FIXED_AT });
    expect(Object.keys(event).sort()).toEqual(['at', 'id', 'kind']);
  });

  it('rejects a note without text and a note with blank text', () => {
    expect.assertions(6);
    const noteInputs: FeedbackEventInput[] = [{ kind: 'note' }, { kind: 'note', text: '   ' }];
    for (const input of noteInputs) {
      try {
        makeFeedbackEvent(input, { at: FIXED_AT });
      } catch (error) {
        expect(error).toBeInstanceOf(CutwrightError);
        expect((error as CutwrightError).finding.code).toBe(FEEDBACK_ARGUMENT_CODE);
        expect((error as CutwrightError).finding.code).toBe('CR-E4706');
      }
    }
  });

  it('rejects a range whose end is before its start and negative frames', () => {
    expect(() => sampleEvent({ range: { startFrame: 200, endFrame: 100 } })).toThrow(
      CutwrightError,
    );
    expect(() => sampleEvent({ range: { startFrame: -1 } })).toThrow(CutwrightError);
  });

  it('rejects an unknown kind through the schema', () => {
    const badInput = { kind: 'shrug' } as unknown as FeedbackEventInput;
    expect(() => makeFeedbackEvent(badInput, { at: FIXED_AT })).toThrow(CutwrightError);
    try {
      makeFeedbackEvent(badInput, { at: FIXED_AT });
    } catch (error) {
      expect((error as CutwrightError).finding.code).toBe('CR-E4706');
    }
  });

  it('accepts an approve event with no text', () => {
    const event = makeFeedbackEvent(
      { kind: 'approve', edit: 'reels/demo', outcome: 'approved-next' },
      { at: FIXED_AT },
    );
    expect(event.kind).toBe('approve');
    expect(event.outcome).toBe('approved-next');
    expect(event.text).toBeUndefined();
  });
});

describe('FeedbackStore (P7.10)', () => {
  it('appends one schema-valid line and reads it back', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const store = new FeedbackStore(workspaceRoot);
    const event = sampleEvent();
    await store.append(event);
    const lines = readFeedbackLines(workspaceRoot);
    expect(lines).toHaveLength(1);
    expect(FeedbackEventSchema.safeParse(JSON.parse(lines[0] ?? '')).success).toBe(true);
    expect(await store.readAll()).toEqual([event]);
  });

  it('appends a batch as consecutive lines in order', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const store = new FeedbackStore(workspaceRoot);
    const first = sampleEvent({ text: 'First note.' });
    const second = sampleEvent({ kind: 'direct-change', text: 'Picked take take-2 for line L01.' });
    await store.appendAll([first, second]);
    expect(readFeedbackLines(workspaceRoot)).toHaveLength(2);
    expect(await store.readAll()).toEqual([first, second]);
  });

  it('refuses to append a schema-invalid event with CR-E4706', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const store = new FeedbackStore(workspaceRoot);
    const invalid = { ...sampleEvent(), outcome: 'oops' } as unknown as FeedbackEvent;
    await expect(store.append(invalid)).rejects.toMatchObject({
      finding: { code: FEEDBACK_ARGUMENT_CODE },
    });
    await expect(store.append(invalid)).rejects.toMatchObject({
      finding: { code: 'CR-E4706' },
    });
    expect(await store.readAll()).toEqual([]);
    expect(existsSync(join(workspaceRoot, '.cutwright', 'feedback.jsonl'))).toBe(false);
  });

  it('refuses to append a note without text, blank text, or an empty range', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const store = new FeedbackStore(workspaceRoot);
    const noteWithoutText: FeedbackEvent = { ...sampleEvent() };
    delete noteWithoutText.text;
    const blankText: FeedbackEvent = { ...sampleEvent({ kind: 'approve' }), text: '   ' };
    const emptyRange: FeedbackEvent = { ...sampleEvent(), range: {} };
    for (const invalid of [noteWithoutText, blankText, emptyRange]) {
      await expect(store.append(invalid)).rejects.toMatchObject({
        finding: { code: FEEDBACK_ARGUMENT_CODE },
      });
    }
    expect(await store.readAll()).toEqual([]);
    expect(existsSync(join(workspaceRoot, '.cutwright', 'feedback.jsonl'))).toBe(false);
  });

  it('reads a missing file as an empty store', async () => {
    const workspaceRoot = await makeTempWorkspace();
    expect(await new FeedbackStore(workspaceRoot).readAll()).toEqual([]);
    expect(existsSync(join(workspaceRoot, '.cutwright', 'feedback.jsonl'))).toBe(false);
  });

  it('reports a corrupt JSON line by number', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const store = new FeedbackStore(workspaceRoot);
    await store.append(sampleEvent());
    const filePath = join(workspaceRoot, '.cutwright', 'feedback.jsonl');
    writeFileSync(filePath, `${readFileSync(filePath, 'utf8')}not json at all\n`, 'utf8');
    await expect(store.readAll()).rejects.toMatchObject({
      finding: { code: FEEDBACK_CORRUPT_CODE },
    });
    await expect(store.readAll()).rejects.toThrow('Line 2');
  });

  it('reports a schema-invalid line as corruption', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const directory = join(workspaceRoot, '.cutwright');
    await mkdir(directory, { recursive: true });
    writeFileSync(
      join(directory, 'feedback.jsonl'),
      `${JSON.stringify({ id: 'x', kind: 'shrug', at: FIXED_AT })}\n`,
      'utf8',
    );
    await expect(new FeedbackStore(workspaceRoot).readAll()).rejects.toMatchObject({
      finding: { code: 'CR-E4704' },
    });
  });

  it('reports a note line without text as corruption', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const directory = join(workspaceRoot, '.cutwright');
    await mkdir(directory, { recursive: true });
    const noteWithoutText: Record<string, unknown> = { ...sampleEvent() };
    delete noteWithoutText.text;
    writeFileSync(
      join(directory, 'feedback.jsonl'),
      `${JSON.stringify(noteWithoutText)}\n`,
      'utf8',
    );
    await expect(new FeedbackStore(workspaceRoot).readAll()).rejects.toMatchObject({
      finding: { code: 'CR-E4704' },
    });
    await expect(new FeedbackStore(workspaceRoot).readAll()).rejects.toThrow('Line 1');
  });

  it('loses no line when four processes append at once', async () => {
    const workspaceRoot = await makeTempWorkspace();
    interface ChildOutcome {
      code: number | null;
      stdout: string;
      stderr: string;
    }
    const spawnChild = (childTag: string): Promise<ChildOutcome> =>
      new Promise<ChildOutcome>((resolvePromise, rejectPromise) => {
        const childProcess = spawn(
          process.execPath,
          [vitestCliPath, 'run', 'test/feedback-child.test.ts'],
          {
            cwd: packageRoot,
            env: {
              ...process.env,
              CUTWRIGHT_FEEDBACK_CHILD_ROOT: workspaceRoot,
              CUTWRIGHT_FEEDBACK_CHILD_TAG: childTag,
              COVERAGE_ENFORCE: '0',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120_000,
            killSignal: 'SIGKILL',
          },
        );
        let stdout = '';
        let stderr = '';
        childProcess.stdout.setEncoding('utf8');
        childProcess.stderr.setEncoding('utf8');
        childProcess.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        childProcess.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        childProcess.on('error', rejectPromise);
        childProcess.on('close', (code) => {
          resolvePromise({ code, stdout, stderr });
        });
      });
    const outcomes = await Promise.all([
      spawnChild('a'),
      spawnChild('b'),
      spawnChild('c'),
      spawnChild('d'),
    ]);
    for (const outcome of outcomes) {
      expect(outcome.code, outcome.stderr).toBe(0);
    }
    const events = await new FeedbackStore(workspaceRoot).readAll();
    // 4 children x 12 appends each (see feedback-child.test.ts).
    expect(events).toHaveLength(48);
    for (const line of readFeedbackLines(workspaceRoot)) {
      expect(FeedbackEventSchema.safeParse(JSON.parse(line)).success).toBe(true);
    }
    // Four child vitest processes cannot finish inside the default 5s.
  }, 180_000);
});
