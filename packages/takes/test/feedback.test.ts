import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FeedbackEventSchema } from '@cutwright/schema';

import { recordPicksChange, recordPicksNote } from '../src/index.js';

/** Temp workspace roots created by these tests, removed afterwards. */
const tempRoots: string[] = [];

/**
 * Creates one temp workspace root and registers it for cleanup.
 *
 * @returns The absolute temp root path.
 */
async function makeTempWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cutwright-takes-feedback-'));
  tempRoots.push(root);
  return root;
}

/**
 * Reads the non-empty lines of one workspace feedback file.
 *
 * @param workspaceRoot - Workspace root owning `.cutwright/feedback.jsonl`.
 * @returns The file lines, without trailing empty entries.
 */
function readFeedbackLines(workspaceRoot: string): string[] {
  return readFileSync(join(workspaceRoot, '.cutwright', 'feedback.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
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

describe('picks feedback writers (P7.10)', () => {
  it('a picks change writes one schema-valid line', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const event = await recordPicksChange(workspaceRoot, {
      edit: 'reels/demo',
      formatId: 'demo/reel',
      authorId: 'demo',
      lineId: 'L01',
      takeId: 'take-2',
    });
    const lines = readFeedbackLines(workspaceRoot);
    expect(lines).toHaveLength(1);
    const parsed = FeedbackEventSchema.safeParse(JSON.parse(lines[0] ?? ''));
    expect(parsed.success).toBe(true);
    expect(event.kind).toBe('direct-change');
    expect(event.station).toBe('takes');
    expect(event.edit).toBe('reels/demo');
    expect(event.formatId).toBe('demo/reel');
    expect(event.authorId).toBe('demo');
    expect(event.topic).toBe('L01');
    expect(event.text).toBe('Picked take take-2 for line L01.');
    expect(event.responseDiff).toEqual({ lineId: 'L01', takeId: 'take-2' });
  });

  it('keeps an explicit change text, previous take and range', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const event = await recordPicksChange(workspaceRoot, {
      lineId: 'L04',
      takeId: 'take-1',
      previousTakeId: 'take-3',
      text: 'Re-picked after hearing the breath.',
      range: { startFrame: 300, endFrame: 390 },
    });
    expect(event.text).toBe('Re-picked after hearing the breath.');
    expect(event.responseDiff).toEqual({
      lineId: 'L04',
      takeId: 'take-1',
      previousTakeId: 'take-3',
    });
    expect(event.range).toEqual({ startFrame: 300, endFrame: 390 });
    expect(readFeedbackLines(workspaceRoot)).toHaveLength(1);
  });

  it('synthesises a change text when no take is named', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const event = await recordPicksChange(workspaceRoot, { lineId: 'L07' });
    expect(event.text).toBe('Changed the pick for line L07.');
    expect(event.responseDiff).toEqual({ lineId: 'L07' });
  });

  it('appends a second picks change as a second line', async () => {
    const workspaceRoot = await makeTempWorkspace();
    await recordPicksChange(workspaceRoot, { lineId: 'L01', takeId: 'take-1' });
    await recordPicksChange(workspaceRoot, { lineId: 'L02', takeId: 'take-4' });
    const lines = readFeedbackLines(workspaceRoot);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(FeedbackEventSchema.safeParse(JSON.parse(line)).success).toBe(true);
    }
  });

  it('a picks note writes one note line with its topic', async () => {
    const workspaceRoot = await makeTempWorkspace();
    const event = await recordPicksNote(workspaceRoot, {
      edit: 'reels/demo',
      authorId: 'demo3',
      lineId: 'L09',
      text: 'Check the mouth shape on this take.',
    });
    expect(event.kind).toBe('note');
    expect(event.station).toBe('takes');
    expect(event.topic).toBe('L09');
    expect(event.text).toBe('Check the mouth shape on this take.');
    const lines = readFeedbackLines(workspaceRoot);
    expect(lines).toHaveLength(1);
    expect(FeedbackEventSchema.safeParse(JSON.parse(lines[0] ?? '')).success).toBe(true);
  });

  it('rejects a picks note with blank text and writes nothing', async () => {
    const workspaceRoot = await makeTempWorkspace();
    await expect(
      recordPicksNote(workspaceRoot, { lineId: 'L01', text: '   ' }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E4706' } });
    expect(() => readFeedbackLines(workspaceRoot)).toThrow();
  });
});
