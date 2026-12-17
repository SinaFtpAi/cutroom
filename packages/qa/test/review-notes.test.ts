import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  REVIEW_CORRUPT_CODE,
  REVIEW_INPUT_CODE,
  REVIEW_IO_CODE,
  ReviewNotesStore,
  createReviewFrameMap,
  denormalizeRegion,
  emptyReviewNotesDocument,
  evaluateApprovalInvalidation,
  lookupFrameBySeconds,
  normalizeRegion,
  parseTimestampToSeconds,
  readReviewNotesDocument,
  resolveLineAndShot,
} from '../src/review-notes.js';
import type {
  ReviewApproval,
  ReviewApprovalCurrentState,
  ReviewFrameMap,
  ReviewNote,
  ReviewRegion,
  ReviewSegment,
} from '../src/review-notes.js';

/**
 * Tests for review notes (task P6.08): frame-mapped notes bound to a
 * draft's frame map, approval invalidation when a note's frame changes,
 * timestamp-note import with ambiguity flags, region resize math, and
 * stored-file corruption/IO errors.
 */

/** Per-test scratch folder, removed after each test. */
let rootDirectory = '';
/** Edit folder under the scratch root that owns review_notes.json. */
let editDir = '';

beforeEach(() => {
  rootDirectory = mkdtempSync(join(tmpdir(), 'cutwright-review-notes-'));
  editDir = join(rootDirectory, 'edit');
  mkdirSync(editDir, { recursive: true });
});

afterEach(() => {
  rmSync(rootDirectory, { recursive: true, force: true });
});

/**
 * Builds a deterministic SHA-256 content hash for a synthetic frame.
 *
 * @param label - Frame label to hash.
 * @returns Lowercase hex SHA-256.
 */
function frameHash(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

/**
 * Writes one synthetic draft video file and returns its path.
 *
 * @param name - File name under the scratch root.
 * @param text - File contents.
 * @returns Absolute path of the written video.
 */
function writeVideo(name: string, text: string): string {
  const path = join(rootDirectory, name);
  writeFileSync(path, text, 'utf8');
  return path;
}

/**
 * Builds a frame-map hash list for a synthetic clip.
 *
 * @param count - Number of frames.
 * @param label - Prefix for each frame hash.
 * @returns One content hash per frame.
 */
function frameHashes(count: number, label = 'frame'): string[] {
  return Array.from({ length: count }, (_, index) => frameHash(`${label}-${String(index)}`));
}

/**
 * Registers a synthetic draft with the default 30 fps rate.
 *
 * @param store - Store to register into.
 * @param draftId - Draft id.
 * @param variantId - Variant label.
 * @param videoPath - Video file path.
 * @param hashes - Per-frame content hashes.
 * @returns The stored draft record.
 */
async function register(
  store: ReviewNotesStore,
  draftId: string,
  variantId: string,
  videoPath: string,
  hashes: readonly string[],
) {
  return store.registerDraft({
    draftId,
    variantId,
    videoPath,
    rate: { num: 30, den: 1 },
    frameHashes: hashes,
  });
}

/**
 * Runs a closure expected to throw a CutwrightError and returns it.
 *
 * @param run - Call expected to throw, or the rejected promise.
 * @returns The thrown CutwrightError.
 */
async function thrownError(run: (() => unknown) | Promise<unknown>): Promise<CutwrightError> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

describe('review notes frame map and rebuilds (P6.08)', () => {
  it('keeps a note at a frame through a rebuild and marks it stale when that frame changes', async () => {
    const videoV1 = writeVideo('draft-v1.mp4', 'draft-v1');
    const videoV2 = writeVideo('draft-v2.mp4', 'draft-v2');
    const videoV3 = writeVideo('draft-v3.mp4', 'draft-v3');
    const hashes = frameHashes(4);
    const store = new ReviewNotesStore(editDir);

    const draftV1 = await register(store, 'reel-A-v1', 'A', videoV1, hashes);
    expect(draftV1.frameMapFile).toContain('review_frame_maps');

    const note = await store.addNote({
      draftId: 'reel-A-v1',
      frameIndex: 2,
      text: 'کپشن ۳۰۷ مگ رم روی Cloudflare Pingora خوانا باشد',
      author: 'reviewer',
    });
    expect(note.id).toBe('N001');
    expect(note.frameIndex).toBe(2);
    expect(note.contentHash).toBe(hashes[2]);
    expect(note.stale).toBe(false);
    expect(note.staleReason).toBeNull();
    expect(note.seconds).toBeCloseTo(2 / 30, 6);

    // A fresh store reads the persisted note at the same frame.
    const reloaded = new ReviewNotesStore(editDir);
    const persisted = await reloaded.listNotes();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.id).toBe('N001');

    // Rebuild v2 with identical frame content: the note survives and stays fresh.
    await register(store, 'reel-A-v2', 'A', videoV2, hashes);
    const survived = await store.listNotes();
    expect(survived).toHaveLength(1);
    expect(survived[0]?.frameIndex).toBe(2);
    expect(survived[0]?.contentHash).toBe(hashes[2]);
    expect(survived[0]?.currentContentHash).toBe(hashes[2]);
    expect(survived[0]?.stale).toBe(false);
    expect(survived[0]?.staleReason).toBeNull();

    // Rebuild v3 with different content at frame 2: the note is marked stale in place.
    const changedHashes = frameHashes(4);
    changedHashes[2] = frameHash('changed-frame-2');
    await register(store, 'reel-A-v3', 'A', videoV3, changedHashes);
    const stale = await store.listNotes();
    expect(stale).toHaveLength(1);
    expect(stale[0]?.frameIndex).toBe(2);
    expect(stale[0]?.contentHash).toBe(hashes[2]);
    expect(stale[0]?.currentContentHash).toBe(changedHashes[2]);
    expect(stale[0]?.stale).toBe(true);
    expect(stale[0]?.staleReason).toBe('frame_content_changed');
  });

  it('marks a note stale as frame_missing when the rebuilt frame map is shorter', async () => {
    const videoV1 = writeVideo('short-v1.mp4', 'short-v1');
    const videoV2 = writeVideo('short-v2.mp4', 'short-v2');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'd1', 'A', videoV1, frameHashes(5));
    await store.addNote({ draftId: 'd1', frameIndex: 4, text: 'On the last frame' });

    await register(store, 'd2', 'A', videoV2, frameHashes(3));
    const notes = await store.listNotes();
    expect(notes[0]?.stale).toBe(true);
    expect(notes[0]?.staleReason).toBe('frame_missing');
    expect(notes[0]?.currentContentHash).toBeNull();
  });

  it('does not mark notes of another variant stale', async () => {
    const videoA = writeVideo('a.mp4', 'a');
    const videoB = writeVideo('b.mp4', 'b');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'draft-a', 'A', videoA, frameHashes(4, 'a'));
    await register(store, 'draft-b', 'B', videoB, frameHashes(4, 'b'));
    await store.addNote({ draftId: 'draft-a', frameIndex: 1, text: 'A note' });

    const changed = frameHashes(4, 'changed');
    await register(store, 'draft-b-2', 'B', writeVideo('b2.mp4', 'b2'), changed);
    const notes = await store.listNotes();
    expect(notes[0]?.stale).toBe(false);
  });

  it('rejects a corrupted review notes file and a missing frame map', async () => {
    const store = new ReviewNotesStore(editDir);
    writeFileSync(join(editDir, 'review_notes.json'), '{ not json', 'utf8');
    const corrupt = await thrownError(store.load());
    expect(corrupt.finding.code).toBe(REVIEW_CORRUPT_CODE);

    writeFileSync(join(editDir, 'review_notes.json'), '{"schemaVersion":1,"notes":"bad"}\n');
    const shape = await thrownError(store.load());
    expect(shape.finding.code).toBe(REVIEW_CORRUPT_CODE);

    rmSync(join(editDir, 'review_notes.json'));
    const video = writeVideo('map.mp4', 'map');
    await register(store, 'draft-map', 'A', video, frameHashes(2));
    const doc = await store.load();
    const frameMapFile = doc.drafts['draft-map']?.frameMapFile;
    expect(frameMapFile).toBeDefined();
    rmSync(join(editDir, frameMapFile ?? ''), { force: true });
    const missingMap = await thrownError(
      store.addNote({ draftId: 'draft-map', frameIndex: 0, text: 'Lost map' }),
    );
    expect(missingMap.finding.code).toBe(REVIEW_CORRUPT_CODE);
  });

  it('reads an explicit review notes file and returns an empty default document', async () => {
    expect(emptyReviewNotesDocument()).toEqual({
      schemaVersion: 1,
      drafts: {},
      notes: [],
      approvals: {},
      latestDraftByVariant: {},
      currentSharedBody: null,
    });

    const video = writeVideo('read.mp4', 'read');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'read-draft', 'A', video, frameHashes(2));
    await store.addNote({ draftId: 'read-draft', frameIndex: 1, text: 'Read me' });
    const loaded = await readReviewNotesDocument(join(editDir, 'review_notes.json'));
    expect(loaded.notes).toHaveLength(1);
    expect(loaded.notes[0]?.text).toBe('Read me');

    const missing = await thrownError(readReviewNotesDocument(join(rootDirectory, 'missing.json')));
    expect(missing.finding.code).toBe(REVIEW_CORRUPT_CODE);
  });
});

describe('review notes approvals and invalidation (P6.08)', () => {
  it('invalidates an approval when a note frame changes in the latest draft', async () => {
    const video = writeVideo('approved.mp4', 'approved');
    const hashes = frameHashes(4);
    const store = new ReviewNotesStore(editDir);
    await register(store, 'draft-approved', 'A', video, hashes);
    await store.addNote({ draftId: 'draft-approved', frameIndex: 1, text: 'Check frame 1' });
    const approval = await store.approveDraft('draft-approved', { actor: 'reviewer' });
    expect(approval.noteFrames.N001).toEqual({ frameIndex: 1, contentHash: hashes[1] });
    expect((await store.checkApprovals()).A).toEqual({ valid: true, reasons: [] });

    // Same render file, but the frame content at the note's frame changed.
    const changedHashes = [...hashes];
    changedHashes[1] = frameHash('changed-1');
    await store.registerDraft({
      draftId: 'draft-approved',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: changedHashes,
    });
    const status = await store.checkApprovals();
    expect(status.A?.valid).toBe(false);
    expect(status.A?.reasons).toContain('note_frame_changed:N001');
    // The render itself did not change; only the note frame did.
    expect(status.A?.reasons).not.toContain('render_changed');
  });

  it('invalidates an overwritten render and refuses approving it in place', async () => {
    const video = writeVideo('overwrite.mp4', 'v1');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'draft-ow', 'A', video, frameHashes(3));
    await store.approveDraft('draft-ow');
    expect((await store.checkApprovals()).A?.valid).toBe(true);

    writeFileSync(video, 'v2 overwritten', 'utf8');
    const status = await store.checkApprovals();
    expect(status.A?.valid).toBe(false);
    expect(status.A?.reasons).toContain('render_changed');
    const refused = await thrownError(store.approveDraft('draft-ow'));
    expect(refused.finding.code).toBe(REVIEW_INPUT_CODE);

    const missing = writeVideo('gone.mp4', 'gone');
    await register(store, 'draft-gone', 'B', missing, frameHashes(3));
    await store.approveDraft('draft-gone');
    rmSync(missing);
    const goneStatus = await store.checkApprovals();
    expect(goneStatus.B?.valid).toBe(false);
    expect(goneStatus.B?.reasons).toContain('render_missing');
  });

  it('invalidates by render, source, segment, shared body and crop state', () => {
    const baseApproval: ReviewApproval = {
      variantId: 'A',
      draftId: 'draft-a',
      approvedBy: 'reviewer',
      approvedAt: '2026-12-15T00:00:00.000Z',
      renderFingerprint: 'render-a-1',
      sourceFingerprints: { cut: 'cut-1' },
      segmentFingerprints: { opening: 'open-a-1', body: 'body-1' },
      crop: { x: 0, y: 0, width: 1080, height: 1920 },
      noteFrames: {
        N001: { frameIndex: 2, contentHash: 'hash-2' },
      },
    };
    const approvals: Record<string, ReviewApproval> = { A: baseApproval };
    const baseCurrent: ReviewApprovalCurrentState = {
      renderFingerprint: 'render-a-1',
      sourceFingerprints: { cut: 'cut-1' },
      segmentFingerprints: { opening: 'open-a-1', body: 'body-1' },
      crop: { x: 0, y: 0, width: 1080, height: 1920 },
      noteFrames: { N001: { frameIndex: 2, contentHash: 'hash-2' } },
    };

    expect(evaluateApprovalInvalidation(approvals, { A: baseCurrent }).A).toEqual({
      valid: true,
      reasons: [],
    });

    const renderChanged = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, renderFingerprint: 'render-a-2', renderMissing: false },
    });
    expect(renderChanged.A?.reasons).toEqual(['render_changed']);

    const renderMissing = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, renderMissing: true },
    });
    expect(renderMissing.A?.reasons).toEqual(['render_missing']);

    const sourceChanged = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, sourceFingerprints: { cut: 'cut-2', extra: 'x' } },
    });
    expect(sourceChanged.A?.reasons).toEqual(['source_changed:cut', 'source_changed:extra']);

    const segmentChanged = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, segmentFingerprints: { opening: 'open-a-2', body: 'body-1' } },
    });
    expect(segmentChanged.A?.reasons).toEqual(['segment_changed:opening']);

    const sharedBody = evaluateApprovalInvalidation(approvals, { A: baseCurrent }, 'body-2');
    expect(sharedBody.A?.reasons).toEqual(['segment_changed:body']);

    const cropChanged = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, crop: { x: 10, y: 0, width: 1070, height: 1920 } },
    });
    expect(cropChanged.A?.reasons).toEqual(['crop_changed']);

    const noteFrameChanged = evaluateApprovalInvalidation(approvals, {
      A: {
        ...baseCurrent,
        noteFrames: { N001: { frameIndex: 2, contentHash: 'hash-2-new' } },
      },
    });
    expect(noteFrameChanged.A?.reasons).toEqual(['note_frame_changed:N001']);

    const noteMoved = evaluateApprovalInvalidation(approvals, {
      A: {
        ...baseCurrent,
        noteFrames: { N001: { frameIndex: 3, contentHash: 'hash-2' } },
      },
    });
    expect(noteMoved.A?.reasons).toEqual(['note_frame_changed:N001']);

    const noteMissing = evaluateApprovalInvalidation(approvals, {
      A: { ...baseCurrent, noteFrames: {} },
    });
    expect(noteMissing.A?.reasons).toEqual(['note_missing:N001']);

    const variantMissing = evaluateApprovalInvalidation(approvals, {});
    expect(variantMissing.A).toEqual({ valid: false, reasons: ['variant_missing'] });
  });

  it('handles __proto__ and constructor ids and segment names safely', async () => {
    const video = writeVideo('prototype.mp4', 'prototype');
    const store = new ReviewNotesStore(editDir);
    const segments = Object.fromEntries([
      ['constructor', { startFrame: 0, endFrame: 2, fingerprint: 'ctor-1' }],
      ['__proto__', { startFrame: 2, endFrame: 4, fingerprint: 'proto-1' }],
    ]) as Record<string, ReviewSegment>;
    await store.registerDraft({
      draftId: '__proto__',
      variantId: '__proto__',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(4),
      segments,
    });
    const constructorNote = await store.addNote({
      draftId: '__proto__',
      frameIndex: 1,
      text: 'Constructor segment',
      segment: 'constructor',
    });
    expect(constructorNote.segmentRange).toEqual([0, 2]);
    const protoNote = await store.addNote({
      draftId: '__proto__',
      frameIndex: 3,
      text: 'Proto segment',
      segment: '__proto__',
    });
    expect(protoNote.segmentRange).toEqual([2, 4]);
    // An inherited property name that is not an own segment must yield
    // null bounds instead of undefined values in review_notes.json.
    const unknownSegment = await store.addNote({
      draftId: '__proto__',
      frameIndex: 0,
      text: 'No such own segment',
      segment: 'toString',
    });
    expect(unknownSegment.segmentRange).toBeNull();
    await store.approveDraft('__proto__');

    const reloaded = new ReviewNotesStore(editDir);
    const document = await reloaded.load();
    const ownValue = <T>(record: Record<string, T>, key: string): T | undefined =>
      Object.hasOwn(record, key) ? record[key] : undefined;
    expect(Object.hasOwn(document.drafts, '__proto__')).toBe(true);
    expect(Object.hasOwn(document.latestDraftByVariant, '__proto__')).toBe(true);
    expect(Object.hasOwn(document.approvals, '__proto__')).toBe(true);
    expect(ownValue(document.drafts, '__proto__')?.draftId).toBe('__proto__');
    expect(ownValue(document.latestDraftByVariant, '__proto__')).toBe('__proto__');
    expect(ownValue(document.approvals, '__proto__')?.draftId).toBe('__proto__');
    expect(document.notes.map((note) => note.segmentRange)).toEqual([[0, 2], [2, 4], null]);
    const statuses = await reloaded.checkApprovals();
    expect(Object.hasOwn(statuses, '__proto__')).toBe(true);
    expect(ownValue(statuses, '__proto__')).toEqual({ valid: true, reasons: [] });

    const constructorVideo = writeVideo('constructor.mp4', 'constructor');
    await reloaded.registerDraft({
      draftId: 'constructor',
      variantId: 'constructor',
      videoPath: constructorVideo,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(2),
    });
    const constructorDraftNote = await reloaded.addNote({
      draftId: 'constructor',
      frameIndex: 0,
      text: 'Constructor draft note',
      segment: 'constructor',
    });
    expect(constructorDraftNote.segmentRange).toBeNull();
    await reloaded.approveDraft('constructor');
    const afterConstructor = await new ReviewNotesStore(editDir).load();
    expect(Object.hasOwn(afterConstructor.drafts, 'constructor')).toBe(true);
    expect(Object.hasOwn(afterConstructor.latestDraftByVariant, 'constructor')).toBe(true);
    expect(ownValue(afterConstructor.approvals, 'constructor')?.draftId).toBe('constructor');
  });

  it('propagates a shared body fingerprint change to sibling variants', async () => {
    const videoA = writeVideo('shared-a.mp4', 'a');
    const videoB = writeVideo('shared-b.mp4', 'b');
    const hashes = frameHashes(4);
    const store = new ReviewNotesStore(editDir);
    await store.registerDraft({
      draftId: 'shared-a-v1',
      variantId: 'A',
      videoPath: videoA,
      rate: { num: 30, den: 1 },
      frameHashes: hashes,
      segments: {
        opening: { startFrame: 0, endFrame: 2, fingerprint: 'open-a-1' },
        body: { startFrame: 2, endFrame: 4, fingerprint: 'body-1' },
      },
    });
    await store.registerDraft({
      draftId: 'shared-b-v1',
      variantId: 'B',
      videoPath: videoB,
      rate: { num: 30, den: 1 },
      frameHashes: hashes,
      segments: {
        opening: { startFrame: 0, endFrame: 2, fingerprint: 'open-b-1' },
        body: { startFrame: 2, endFrame: 4, fingerprint: 'body-1' },
      },
    });
    await store.approveDraft('shared-a-v1');
    await store.approveDraft('shared-b-v1');
    expect((await store.checkApprovals()).A?.valid).toBe(true);
    expect((await store.checkApprovals()).B?.valid).toBe(true);

    await store.registerDraft({
      draftId: 'shared-a-v2',
      variantId: 'A',
      videoPath: writeVideo('shared-a2.mp4', 'a2'),
      rate: { num: 30, den: 1 },
      frameHashes: hashes,
      segments: {
        opening: { startFrame: 0, endFrame: 2, fingerprint: 'open-a-1' },
        body: { startFrame: 2, endFrame: 4, fingerprint: 'body-2' },
      },
    });
    const status = await store.checkApprovals();
    expect(status.A?.valid).toBe(false);
    expect(status.B?.valid).toBe(false);
    expect(status.A?.reasons).toContain('segment_changed:body');
    expect(status.B?.reasons).toContain('segment_changed:body');
  });
});

describe('review notes timestamp import (P6.08)', () => {
  it('parses seconds, frame timecodes and ambiguous mm:ss.ff timestamps', () => {
    expect(parseTimestampToSeconds('0.5', 30)).toEqual({
      seconds: 0.5,
      ambiguous: false,
      ambiguityReason: null,
    });
    expect(parseTimestampToSeconds('1.5s', 30)).toEqual({
      seconds: 1.5,
      ambiguous: false,
      ambiguityReason: null,
    });
    const colon = parseTimestampToSeconds('00:00:10', 30);
    expect(colon.seconds).toBeCloseTo(10 / 30, 6);
    expect(colon.ambiguous).toBe(false);
    const ambiguous = parseTimestampToSeconds('00:00.12', 30);
    expect(ambiguous.seconds).toBeCloseTo(12 / 30, 6);
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.ambiguityReason).toContain('centiseconds');
    const decimal = parseTimestampToSeconds('00:01.250', 30);
    expect(decimal.seconds).toBeCloseTo(1.25, 6);
    expect(decimal.ambiguous).toBe(false);
  });

  it('rejects an unsupported timestamp format with CR-E7402', () => {
    expect(() => parseTimestampToSeconds('not-a-time', 30)).toThrow(CutwrightError);
    try {
      parseTimestampToSeconds('not-a-time', 30);
    } catch (error) {
      expect(error).toBeInstanceOf(CutwrightError);
      expect((error as CutwrightError).finding.code).toBe(REVIEW_INPUT_CODE);
    }
  });

  it('looks up the nearest frame and flags boundaries and out-of-range clamps', () => {
    const map: ReviewFrameMap = createReviewFrameMap({
      draftId: 'd',
      variantId: 'A',
      videoPath: '/tmp/v.mp4',
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(30),
      fileSha256: frameHash('file'),
    });
    expect(lookupFrameBySeconds(map, 0.5)).toEqual({
      frameIndex: 15,
      ambiguous: false,
      ambiguityReason: null,
    });
    expect(lookupFrameBySeconds(map, 0)).toEqual({
      frameIndex: 0,
      ambiguous: false,
      ambiguityReason: null,
    });
    const boundary = lookupFrameBySeconds(map, 0.0166);
    expect(boundary.frameIndex).toBe(0);
    expect(boundary.ambiguous).toBe(true);
    expect(boundary.ambiguityReason).toContain('boundary');
    expect(boundary.ambiguityReason).toContain('between frame 0 and 1');

    const singleFrameMap: ReviewFrameMap = {
      ...map,
      frameCount: 1,
      frames: map.frames.slice(0, 1),
    };
    expect(lookupFrameBySeconds(singleFrameMap, 0)).toEqual({
      frameIndex: 0,
      ambiguous: false,
      ambiguityReason: null,
    });

    const before = lookupFrameBySeconds(map, -1);
    expect(before.frameIndex).toBe(0);
    expect(before.ambiguous).toBe(true);
    expect(before.ambiguityReason).toContain('outside video range');
    const after = lookupFrameBySeconds(map, 99);
    expect(after.frameIndex).toBe(29);
    expect(after.ambiguous).toBe(true);
  });

  it('imports timestamp notes into frames and flags ambiguous entries', async () => {
    const video = writeVideo('import.mp4', 'import');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'import-draft', 'A', video, frameHashes(30));
    const imported = await store.importTimestampNotes('import-draft', [
      { timestamp: '0.5', text: 'Exact half-second' },
      { timestamp: '00:00.12', text: 'Ambiguous mm:ss.ff' },
      { timestamp: '0.0166', text: 'Near frame boundary' },
    ]);
    expect(imported).toHaveLength(3);
    expect(imported[0]?.frameIndex).toBe(15);
    expect(imported[0]?.migratedFromTimestamp).toBe('0.5');
    expect(imported[0]?.ambiguous).toBe(false);
    expect(imported[0]?.ambiguityReason).toBeNull();
    expect(imported[1]?.frameIndex).toBe(12);
    expect(imported[1]?.ambiguous).toBe(true);
    expect(imported[1]?.ambiguityReason).toContain('centiseconds');
    expect(imported[2]?.ambiguous).toBe(true);
    expect(imported[2]?.ambiguityReason).toContain('boundary');
    expect((await store.listNotes()).map((note) => note.id)).toEqual(['N001', 'N002', 'N003']);
  });

  it('rejects invalid import entries with CR-E7402', async () => {
    const video = writeVideo('import-bad.mp4', 'import-bad');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'import-bad', 'A', video, frameHashes(10));
    const bad = await thrownError(
      store.importTimestampNotes('import-bad', [{ timestamp: 'bad', text: 'Bad' }]),
    );
    expect(bad.finding.code).toBe(REVIEW_INPUT_CODE);
  });
});

describe('review notes regions, CRUD and timeline resolution (P6.08)', () => {
  it('normalizes and denormalizes regions to any viewport', () => {
    const normalized = normalizeRegion(108, 384, 540, 192, 1080, 1920);
    expect(normalized).toEqual({ x: 0.1, y: 0.2, width: 0.5, height: 0.1 });
    expect(denormalizeRegion(normalized, 360, 640)).toEqual({
      x: 36,
      y: 128,
      width: 180,
      height: 64,
    });
    expect(normalizeRegion(-100, -100, 2100, 2200, 1080, 1920)).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    expect(() => normalizeRegion(0, 0, 10, 10, 0, 100)).toThrow(CutwrightError);
    expect(() => normalizeRegion(2000, 0, 10, 10, 100, 100)).toThrow(CutwrightError);
    const invalid: ReviewRegion = { x: 0.9, y: 0, width: 0.2, height: 0.1 };
    expect(() => denormalizeRegion(invalid, 100, 100)).toThrow(CutwrightError);
  });

  it('resolves line and shot ids from Studio and Cutwright timelines', () => {
    const studioTimeline = {
      fps: 30,
      segments: [
        {
          id: 'L01',
          line: 'L01',
          f0: 0,
          f1: 15,
          shots: [{ f0: 0, f1: 15, layout: 'S', zoom: 1 }],
        },
        {
          id: 'L02',
          line: 'L02',
          f0: 15,
          f1: 30,
          shots: [
            { f0: 15, f1: 22, layout: 'S', zoom: 1.08 },
            { f0: 22, f1: 30, layout: 'S', zoom: 1.16 },
          ],
        },
      ],
    };
    expect(resolveLineAndShot(studioTimeline, 10)).toEqual({
      lineId: 'L01',
      shotId: 'L01:shot_0',
    });
    expect(resolveLineAndShot(studioTimeline, 16)).toEqual({
      lineId: 'L02',
      shotId: 'L02:shot_0',
    });
    expect(resolveLineAndShot(studioTimeline, 25)).toEqual({
      lineId: 'L02',
      shotId: 'L02:shot_1',
    });
    expect(resolveLineAndShot(studioTimeline, 100)).toEqual({
      lineId: null,
      shotId: null,
    });

    const captionsList = [{ seg: 'L05', f0: 0, f1: 10, shot_id: 's1' }];
    expect(resolveLineAndShot(captionsList, 3)).toEqual({
      lineId: 'L05',
      shotId: 's1',
    });

    const cutwrightTimeline = {
      type: 'Timeline',
      name: 'cut-plan',
      rate: { num: 30, den: 1 },
      tracks: {
        type: 'Stack',
        name: 'tracks',
        enabled: true,
        children: [
          {
            type: 'Track',
            name: 'Video',
            kind: 'Video',
            enabled: true,
            children: [
              {
                type: 'Clip',
                name: 'L01',
                kind: 'media',
                enabled: true,
                sourceRange: { start: 0, end: 10 },
              },
              {
                type: 'Clip',
                name: 'L02',
                kind: 'media',
                enabled: true,
                sourceRange: { start: 0, end: 10 },
              },
            ],
          },
        ],
      },
    };
    expect(resolveLineAndShot(cutwrightTimeline, 3)).toEqual({ lineId: 'L01', shotId: null });
    expect(resolveLineAndShot(cutwrightTimeline, 12)).toEqual({ lineId: 'L02', shotId: null });
    expect(resolveLineAndShot(null, 3)).toEqual({ lineId: null, shotId: null });
  });

  it('adds, filters, resolves and reopens notes with history', async () => {
    const video = writeVideo('crud.mp4', 'crud');
    const store = new ReviewNotesStore(editDir);
    await store.registerDraft({
      draftId: 'crud-draft',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(30),
      segments: {
        opening: { startFrame: 0, endFrame: 15 },
        body: { startFrame: 15, endFrame: 30, fingerprint: 'body-1' },
      },
    });
    const timeline = {
      segments: [
        {
          id: 'L01',
          line: 'L01',
          f0: 0,
          f1: 15,
          shots: [{ f0: 0, f1: 15 }],
        },
        {
          id: 'L02',
          line: 'L02',
          f0: 15,
          f1: 30,
          shots: [{ f0: 15, f1: 30 }],
        },
      ],
    };
    const region: ReviewRegion = { x: 0.1, y: 0.2, width: 0.5, height: 0.1 };
    const first = await store.addNote({
      draftId: 'crud-draft',
      frameIndex: 16,
      text: 'Cut boundary L01 to L02',
      timeline,
      region,
      author: 'reviewer',
    });
    expect(first.segment).toBe('body');
    expect(first.segmentRange).toEqual([15, 30]);
    expect(first.lineId).toBe('L02');
    expect(first.shotId).toBe('L02:shot_0');
    expect(first.region).toEqual(region);
    expect(first.history).toHaveLength(1);

    const second = await store.addNote({
      draftId: 'crud-draft',
      frameIndex: 2,
      text: 'Opening note',
      segment: 'opening',
      lineId: 'custom-line',
      shotId: 'custom-shot',
      timeline,
    });
    expect(second.id).toBe('N002');
    expect(second.segment).toBe('opening');
    expect(second.segmentRange).toEqual([0, 15]);
    expect(second.lineId).toBe('custom-line');
    expect(second.shotId).toBe('custom-shot');

    const resolved = await store.resolveNote(first.id, { actor: 'demo', comment: 'fixed' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.history.map((entry) => entry.action)).toEqual(['created', 'resolved']);
    expect(resolved.history[1]?.comment).toBe('fixed');

    const reopened = await store.reopenNote(first.id, { actor: 'demo' });
    expect(reopened.status).toBe('reopened');
    expect(reopened.history.map((entry) => entry.action)).toEqual([
      'created',
      'resolved',
      'reopened',
    ]);
    expect(await store.listNotes({ status: 'reopened' })).toHaveLength(1);
    expect(await store.listNotes({ variantId: 'B' })).toHaveLength(0);
    expect(await store.listNotes({ draftId: 'crud-draft' })).toHaveLength(2);
  });

  it('rejects invalid note inputs with CR-E7402', async () => {
    const video = writeVideo('invalid.mp4', 'invalid');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'invalid-draft', 'A', video, frameHashes(4));

    const blank = await thrownError(
      store.addNote({ draftId: 'invalid-draft', frameIndex: 0, text: '   ' }),
    );
    expect(blank.finding.code).toBe(REVIEW_INPUT_CODE);
    const unknownDraft = await thrownError(
      store.addNote({ draftId: 'missing', frameIndex: 0, text: 'x' }),
    );
    expect(unknownDraft.finding.code).toBe(REVIEW_INPUT_CODE);
    const outOfRange = await thrownError(
      store.addNote({ draftId: 'invalid-draft', frameIndex: 9, text: 'x' }),
    );
    expect(outOfRange.finding.code).toBe(REVIEW_INPUT_CODE);
    const badRegion = await thrownError(
      store.addNote({
        draftId: 'invalid-draft',
        frameIndex: 0,
        text: 'x',
        region: { x: 0.9, y: 0, width: 0.5, height: 0.1 },
      }),
    );
    expect(badRegion.finding.code).toBe(REVIEW_INPUT_CODE);
    const noNote = await thrownError(store.resolveNote('N404'));
    expect(noNote.finding.code).toBe(REVIEW_INPUT_CODE);
    const noDraft = await thrownError(store.approveDraft('missing'));
    expect(noDraft.finding.code).toBe(REVIEW_INPUT_CODE);
  });

  it('rejects a second registration of a changed video unless overwrite is set', async () => {
    const video = writeVideo('changed.mp4', 'first');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'changed-draft', 'A', video, frameHashes(2));
    writeFileSync(video, 'second', 'utf8');
    const refused = await thrownError(register(store, 'changed-draft', 'A', video, frameHashes(2)));
    expect(refused.finding.code).toBe(REVIEW_INPUT_CODE);
    const overwritten = await store.registerDraft({
      draftId: 'changed-draft',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(2),
      overwrite: true,
    });
    expect(overwritten.draftId).toBe('changed-draft');
  });

  it('validates frame maps, hashes and stored drafts', async () => {
    expect(() =>
      createReviewFrameMap({
        draftId: 'd',
        variantId: 'A',
        videoPath: '/tmp/v.mp4',
        rate: { num: 30, den: 1 },
        frameHashes: [],
        fileSha256: frameHash('file'),
      }),
    ).toThrow(CutwrightError);
    expect(() =>
      createReviewFrameMap({
        draftId: 'd',
        variantId: 'A',
        videoPath: '/tmp/v.mp4',
        rate: { num: 30, den: 1 },
        frameHashes: ['not-a-hash'],
        fileSha256: frameHash('file'),
      }),
    ).toThrow(CutwrightError);

    const store = new ReviewNotesStore(editDir);
    const missingVideo = await thrownError(
      register(store, 'missing-video', 'A', join(rootDirectory, 'no.mp4'), frameHashes(2)),
    );
    expect(missingVideo.finding.code).toBe(REVIEW_INPUT_CODE);

    const video = writeVideo('bad-map.mp4', 'bad-map');
    const map = createReviewFrameMap({
      draftId: 'other',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(2),
      fileSha256: frameHash('wrong-file'),
    });
    const mismatched = await thrownError(
      store.registerDraft({
        draftId: 'bad-map',
        variantId: 'A',
        videoPath: video,
        frameMap: map,
      }),
    );
    expect(mismatched.finding.code).toBe(REVIEW_INPUT_CODE);
  });

  it('reports file IO failures with CR-E7404', async () => {
    const video = writeVideo('io.mp4', 'io');
    const store = new ReviewNotesStore(join(rootDirectory, 'as-file'), {
      now: () => '2026-12-15T00:00:00.000Z',
    });
    writeFileSync(join(rootDirectory, 'as-file'), 'not a directory', 'utf8');
    const failed = await thrownError(register(store, 'io-draft', 'A', video, frameHashes(2)));
    expect(failed.finding.code).toBe(REVIEW_IO_CODE);
  });

  it('serializes concurrent note adds across store instances', async () => {
    const video = writeVideo('concurrent.mp4', 'concurrent');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'concurrent-draft', 'A', video, frameHashes(4));
    const [first, second] = await Promise.all([
      new ReviewNotesStore(editDir).addNote({
        draftId: 'concurrent-draft',
        frameIndex: 0,
        text: 'First concurrent note',
      }),
      new ReviewNotesStore(editDir).addNote({
        draftId: 'concurrent-draft',
        frameIndex: 1,
        text: 'Second concurrent note',
      }),
    ]);
    expect([first.id, second.id].sort()).toEqual(['N001', 'N002']);
    expect((await store.listNotes()).map((note) => note.id).sort()).toEqual(['N001', 'N002']);
  });

  it('keeps a persisted note wholesale when the document is loaded again', async () => {
    const video = writeVideo('reload.mp4', 'reload');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'reload-draft', 'A', video, frameHashes(3));
    const added = await store.addNote({
      draftId: 'reload-draft',
      frameIndex: 1,
      text: 'Reload me',
    });
    const persisted = JSON.parse(readFileSync(join(editDir, 'review_notes.json'), 'utf8')) as {
      notes: ReviewNote[];
    };
    expect(persisted.notes[0]).toEqual(added);
  });

  it('validates every frame map input field and rate', () => {
    const valid = {
      draftId: 'd',
      variantId: 'A',
      videoPath: '/tmp/v.mp4',
      rate: { num: 30, den: 1 },
      frameHashes: [frameHash('f')],
      fileSha256: frameHash('file'),
    };
    expect(() => createReviewFrameMap({ ...valid, draftId: ' ' })).toThrow(CutwrightError);
    expect(() => createReviewFrameMap({ ...valid, variantId: '' })).toThrow(CutwrightError);
    expect(() => createReviewFrameMap({ ...valid, videoPath: ' ' })).toThrow(CutwrightError);
    expect(() => createReviewFrameMap({ ...valid, fileSha256: 'bad' })).toThrow(CutwrightError);
    expect(() => createReviewFrameMap({ ...valid, rate: { num: 0, den: 1 } })).toThrow(
      CutwrightError,
    );
  });

  it('validates region numbers and containers at the UI edge', () => {
    expect(() => normalizeRegion(Number.NaN, 0, 1, 1, 10, 10)).toThrow(CutwrightError);
    const region: ReviewRegion = { x: 0, y: 0, width: 1, height: 1 };
    expect(() => denormalizeRegion(region, 0, 10)).toThrow(CutwrightError);
    expect(() =>
      denormalizeRegion({ x: Number.POSITIVE_INFINITY, y: 0, width: 1, height: 1 }, 10, 10),
    ).toThrow(CutwrightError);
  });

  it('skips malformed timeline nodes and walks gaps and fallback tracks', () => {
    expect(resolveLineAndShot(42, 0)).toEqual({ lineId: null, shotId: null });
    expect(
      resolveLineAndShot([{ bad: true }, { f0: '0', f1: '5', seg: 'L1', shot_id: 's' }], 2),
    ).toEqual({
      lineId: 'L1',
      shotId: 's',
    });
    expect(resolveLineAndShot([1, 'text'], 0)).toEqual({ lineId: null, shotId: null });
    expect(
      resolveLineAndShot(
        {
          segments: [
            null,
            {
              id: 'L1',
              f0: 0,
              f1: 5,
              shots: [null, { id: 'shot-x', f0: 1, f1: 2 }],
            },
          ],
        },
        3,
      ),
    ).toEqual({ lineId: 'L1', shotId: null });
    expect(
      resolveLineAndShot(
        {
          segments: [
            {
              id: 'L1',
              f0: 0,
              f1: 5,
              shots: [null, { id: 'shot-x', f0: 1, f1: 2 }],
            },
          ],
        },
        1,
      ),
    ).toEqual({ lineId: 'L1', shotId: 'shot-x' });
    expect(resolveLineAndShot({ segments: [null, { id: 'x', f0: 50, f1: 60 }] }, 1)).toEqual({
      lineId: null,
      shotId: null,
    });
    expect(resolveLineAndShot({ tracks: [] }, 0)).toEqual({ lineId: null, shotId: null });
    expect(resolveLineAndShot({ tracks: { children: [] } }, 0)).toEqual({
      lineId: null,
      shotId: null,
    });
    expect(
      resolveLineAndShot({ tracks: { children: [{ kind: 'Video', children: 'bad' }] } }, 0),
    ).toEqual({ lineId: null, shotId: null });
    expect(
      resolveLineAndShot(
        {
          tracks: {
            children: [
              {
                name: 'Other',
                children: [
                  null,
                  { type: 'Gap', durationFrames: 4 },
                  {
                    type: 'Clip',
                    name: 'L2',
                    enabled: true,
                    sourceRange: { start: '0', end: '5' },
                  },
                ],
              },
            ],
          },
        },
        6,
      ),
    ).toEqual({ lineId: 'L2', shotId: null });
    expect(
      resolveLineAndShot(
        {
          tracks: {
            children: [
              {
                kind: 'Video',
                children: [
                  { type: 'Gap', durationFrames: 5 },
                  { type: 'Clip', name: 'L1', sourceRange: { start: 0, end: 2 } },
                ],
              },
            ],
          },
        },
        100,
      ),
    ).toEqual({ lineId: null, shotId: null });
  });

  it('rejects bad timestamp and lookup inputs', () => {
    expect(() => parseTimestampToSeconds('1', 0)).toThrow(CutwrightError);
    const map: ReviewFrameMap = createReviewFrameMap({
      draftId: 'd',
      variantId: 'A',
      videoPath: '/tmp/v.mp4',
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(2),
      fileSha256: frameHash('file'),
    });
    expect(() => lookupFrameBySeconds({ ...map, frames: [] }, 1)).toThrow(CutwrightError);
    expect(() => lookupFrameBySeconds(map, Number.NaN)).toThrow(CutwrightError);
    expect(() => lookupFrameBySeconds(map, 1, -1)).toThrow(CutwrightError);
  });

  it('rejects invalid segment, source and crop metadata', async () => {
    const video = writeVideo('meta.mp4', 'meta');
    const store = new ReviewNotesStore(editDir);
    const hashes = frameHashes(2);
    const badSegments = [
      { ' ': { startFrame: 0, endFrame: 1 } },
      { s: { startFrame: 2, endFrame: 1 } },
      { s: { startFrame: 0, endFrame: 1, fingerprint: ' ' } },
    ];
    for (const segments of badSegments) {
      const refused = await thrownError(
        store.registerDraft({
          draftId: 'meta-1',
          variantId: 'A',
          videoPath: video,
          rate: { num: 30, den: 1 },
          frameHashes: hashes,
          segments,
        }),
      );
      expect(refused.finding.code).toBe(REVIEW_INPUT_CODE);
    }
    const badSources = [{ ' ': 'x' }, { cut: 5 as unknown as string }];
    for (const sourceFingerprints of badSources) {
      const refused = await thrownError(
        store.registerDraft({
          draftId: 'meta-2',
          variantId: 'A',
          videoPath: video,
          rate: { num: 30, den: 1 },
          frameHashes: hashes,
          sourceFingerprints,
        }),
      );
      expect(refused.finding.code).toBe(REVIEW_INPUT_CODE);
    }
    const badCrop = await thrownError(
      store.registerDraft({
        draftId: 'meta-3',
        variantId: 'A',
        videoPath: video,
        rate: { num: 30, den: 1 },
        frameHashes: hashes,
        crop: { x: 0, y: 0, width: 0, height: 10 },
      }),
    );
    expect(badCrop.finding.code).toBe(REVIEW_INPUT_CODE);
    const badCropNumbers = await thrownError(
      store.registerDraft({
        draftId: 'meta-4',
        variantId: 'A',
        videoPath: video,
        rate: { num: 30, den: 1 },
        frameHashes: hashes,
        crop: { x: Number.NaN, y: 0, width: 10, height: 10 },
      }),
    );
    expect(badCropNumbers.finding.code).toBe(REVIEW_INPUT_CODE);
  });

  it('registers from a pre-built frame map and validates registration inputs', async () => {
    const video = writeVideo('prebuilt.mp4', 'prebuilt');
    const store = new ReviewNotesStore(editDir);
    const hashes = frameHashes(2);
    const map = createReviewFrameMap({
      draftId: 'prebuilt',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: hashes,
      fileSha256: createHash('sha256').update('prebuilt').digest('hex'),
    });
    const draft = await store.registerDraft({
      draftId: 'prebuilt',
      variantId: 'A',
      videoPath: video,
      frameMap: map,
      segments: { opening: { startFrame: 0, endFrame: 1 } },
      sourceFingerprints: { cut: 'c1' },
    });
    expect(draft.frameMapFile).toContain('prebuilt');
    const blankId = await thrownError(
      store.registerDraft({
        draftId: ' ',
        variantId: 'A',
        videoPath: video,
        rate: { num: 30, den: 1 },
        frameHashes: hashes,
      }),
    );
    expect(blankId.finding.code).toBe(REVIEW_INPUT_CODE);
    const wrongDraft = await thrownError(
      store.registerDraft({
        draftId: 'other-draft',
        variantId: 'A',
        videoPath: video,
        frameMap: map,
      }),
    );
    expect(wrongDraft.finding.code).toBe(REVIEW_INPUT_CODE);
    const wrongVariant = await thrownError(
      store.registerDraft({
        draftId: 'prebuilt',
        variantId: 'B',
        videoPath: video,
        frameMap: map,
      }),
    );
    expect(wrongVariant.finding.code).toBe(REVIEW_INPUT_CODE);
    const noMap = await thrownError(
      store.registerDraft({ draftId: 'no-map', variantId: 'A', videoPath: video }),
    );
    expect(noMap.finding.code).toBe(REVIEW_INPUT_CODE);

    // A video overwritten after registration refuses note adds bound to its old map.
    writeFileSync(video, 'overwritten', 'utf8');
    const staleVideo = await thrownError(
      store.addNote({ draftId: 'prebuilt', frameIndex: 0, text: 'Stale video' }),
    );
    expect(staleVideo.finding.code).toBe(REVIEW_INPUT_CODE);
  });

  it('rejects unknown imports, changed videos and malformed import entries', async () => {
    const video = writeVideo('imp-bad.mp4', 'imp-bad');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'imp-bad', 'A', video, frameHashes(3));
    const unknown = await thrownError(store.importTimestampNotes('missing', []));
    expect(unknown.finding.code).toBe(REVIEW_INPUT_CODE);
    const badEntry = await thrownError(
      store.importTimestampNotes('imp-bad', [{ timestamp: 5 as unknown as string, text: 'bad' }]),
    );
    expect(badEntry.finding.code).toBe(REVIEW_INPUT_CODE);
    writeFileSync(video, 'changed', 'utf8');
    const changed = await thrownError(store.importTimestampNotes('imp-bad', []));
    expect(changed.finding.code).toBe(REVIEW_INPUT_CODE);
  });

  it('handles corrupt frame maps, unreadable notes paths and stale locks', async () => {
    const video = writeVideo('corrupt-map.mp4', 'corrupt-map');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'corrupt-map', 'A', video, frameHashes(2));
    const doc = await store.load();
    const mapFile = doc.drafts['corrupt-map']?.frameMapFile ?? '';
    const mapPath = join(editDir, mapFile);
    const validMap = readFileSync(mapPath, 'utf8');
    writeFileSync(mapPath, '{', 'utf8');
    const badJson = await thrownError(
      store.addNote({ draftId: 'corrupt-map', frameIndex: 0, text: 'x' }),
    );
    expect(badJson.finding.code).toBe(REVIEW_CORRUPT_CODE);
    writeFileSync(mapPath, JSON.stringify({ ...JSON.parse(validMap), version: 2 }), 'utf8');
    const badShape = await thrownError(
      store.addNote({ draftId: 'corrupt-map', frameIndex: 0, text: 'x' }),
    );
    expect(badShape.finding.code).toBe(REVIEW_CORRUPT_CODE);
    writeFileSync(mapPath, validMap, 'utf8');

    const docPath = join(editDir, 'review_notes.json');
    const validDoc = JSON.parse(readFileSync(docPath, 'utf8')) as Record<string, unknown>;
    const drafts = validDoc.drafts as Record<string, Record<string, unknown>>;
    const draftRecord = drafts['corrupt-map'];
    if (draftRecord === undefined) {
      throw new Error('test setup lost its draft');
    }
    draftRecord.frameMapFile = '../escape.json';
    writeFileSync(docPath, JSON.stringify(validDoc), 'utf8');
    const escaped = await thrownError(
      store.addNote({ draftId: 'corrupt-map', frameIndex: 0, text: 'x' }),
    );
    expect(escaped.finding.code).toBe(REVIEW_CORRUPT_CODE);
    draftRecord.frameMapFile = mapFile;
    writeFileSync(docPath, JSON.stringify(validDoc), 'utf8');

    // A non-ENOENT read failure and explicit invalid JSON report their own codes.
    const directoryPath = join(rootDirectory, 'a-directory');
    mkdirSync(directoryPath);
    const dirRead = await thrownError(readReviewNotesDocument(directoryPath));
    expect(dirRead.finding.code).toBe(REVIEW_IO_CODE);
    const badJsonPath = join(rootDirectory, 'bad.json');
    writeFileSync(badJsonPath, '{', 'utf8');
    const badExplicit = await thrownError(readReviewNotesDocument(badJsonPath));
    expect(badExplicit.finding.code).toBe(REVIEW_CORRUPT_CODE);

    // A stale lock file left by a dead process is taken over.
    const lockPath = join(editDir, '.review_notes.lock');
    writeFileSync(lockPath, 'dead', 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const added = await store.addNote({
      draftId: 'corrupt-map',
      frameIndex: 0,
      text: 'After stale lock',
    });
    expect(added.id).toBe('N001');
  });

  it('serializes concurrent writers taking over one stale lock without lost updates', async () => {
    const video = writeVideo('stale-race.mp4', 'stale-race');
    const seed = new ReviewNotesStore(editDir);
    await register(seed, 'race-draft', 'A', video, frameHashes(4));
    const lockPath = join(editDir, '.review_notes.lock');
    const old = new Date(Date.now() - 60_000);
    for (let round = 0; round < 2; round += 1) {
      writeFileSync(
        lockPath,
        JSON.stringify({ token: `dead-${String(round)}`, pid: 2_147_483_647, acquiredAt: 0 }),
        'utf8',
      );
      utimesSync(lockPath, old, old);
      const stores = Array.from({ length: 4 }, () => new ReviewNotesStore(editDir));
      await Promise.all(
        stores.map((writer, index) =>
          writer.addNote({
            draftId: 'race-draft',
            frameIndex: index,
            text: `Race round ${String(round)} writer ${String(index)}`,
          }),
        ),
      );
    }
    const notes = await new ReviewNotesStore(editDir).listNotes();
    expect(notes).toHaveLength(8);
    expect(new Set(notes.map((note) => note.id)).size).toBe(8);
    expect(notes.map((note) => note.text)).toContain('Race round 1 writer 3');
  });

  it('rejects every malformed stored document field with CR-E7401', async () => {
    const video = writeVideo('parse.mp4', 'parse');
    const store = new ReviewNotesStore(editDir);
    const firstStore = new ReviewNotesStore(editDir, {
      now: () => '2026-12-15T00:00:00.000Z',
    });
    await firstStore.registerDraft({
      draftId: 'parse-draft',
      variantId: 'A',
      videoPath: video,
      rate: { num: 30, den: 1 },
      frameHashes: frameHashes(2),
      segments: { body: { startFrame: 0, endFrame: 2, fingerprint: 'body-1' } },
      sourceFingerprints: { cut: 'c1' },
      crop: { x: 0, y: 0, width: 10, height: 10 },
    });
    await firstStore.addNote({
      draftId: 'parse-draft',
      frameIndex: 0,
      text: 'Parse note',
      region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    });
    await firstStore.approveDraft('parse-draft');
    const notesPath = join(editDir, 'review_notes.json');
    const baseText = readFileSync(notesPath, 'utf8');
    const expectCorruptMutation = async (
      mutate: (document: Record<string, unknown>) => void,
    ): Promise<void> => {
      const copy = JSON.parse(baseText) as Record<string, unknown>;
      mutate(copy);
      writeFileSync(notesPath, JSON.stringify(copy), 'utf8');
      const error = await thrownError(store.load());
      expect(error.finding.code).toBe(REVIEW_CORRUPT_CODE);
    };
    const draftRef = (doc: Record<string, unknown>): Record<string, unknown> => {
      const drafts = doc.drafts as Record<string, Record<string, unknown>>;
      const draft = drafts['parse-draft'];
      if (draft === undefined) {
        throw new Error('test setup lost its draft');
      }
      return draft;
    };
    const noteRef = (doc: Record<string, unknown>): Record<string, unknown> => {
      const notes = doc.notes as Record<string, unknown>[];
      const note = notes[0];
      if (note === undefined) {
        throw new Error('test setup lost its note');
      }
      return note;
    };
    const approvalRef = (doc: Record<string, unknown>): Record<string, unknown> => {
      const approvals = doc.approvals as Record<string, Record<string, unknown>>;
      const approval = approvals.A;
      if (approval === undefined) {
        throw new Error('test setup lost its approval');
      }
      return approval;
    };

    writeFileSync(notesPath, JSON.stringify([]), 'utf8');
    const notObject = await thrownError(store.load());
    expect(notObject.finding.code).toBe(REVIEW_CORRUPT_CODE);

    await expectCorruptMutation((doc) => {
      doc.schemaVersion = 2;
    });
    await expectCorruptMutation((doc) => {
      doc.notes = {};
    });
    await expectCorruptMutation((doc) => {
      doc.approvals = [];
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).videoPath = 5;
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).segments = [];
    });
    await expectCorruptMutation((doc) => {
      const segments = draftRef(doc).segments as Record<string, Record<string, unknown>>;
      const segment = segments.body;
      if (segment === undefined) {
        throw new Error('test setup lost its segment');
      }
      segment.endFrame = 0;
    });
    await expectCorruptMutation((doc) => {
      const segments = draftRef(doc).segments as Record<string, Record<string, unknown>>;
      const segment = segments.body;
      if (segment === undefined) {
        throw new Error('test setup lost its segment');
      }
      segment.fingerprint = 5;
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).sourceFingerprints = { cut: 5 };
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).sourceFingerprints = [];
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).fileSha256 = 'bad';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).history = 'bad';
    });
    await expectCorruptMutation((doc) => {
      const history = noteRef(doc).history as Record<string, unknown>[];
      const entry = history[0];
      if (entry === undefined) {
        throw new Error('test setup lost note history');
      }
      entry.comment = 5;
    });
    await expectCorruptMutation((doc) => {
      const history = noteRef(doc).history as Record<string, unknown>[];
      const entry = history[0];
      if (entry === undefined) {
        throw new Error('test setup lost note history');
      }
      entry.action = 'bad';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).segmentRange = [1];
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).segmentRange = [2, 1];
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).lineId = 5;
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).frameIndex = 0.5;
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).stale = 'no';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).contentHash = 'bad';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).currentContentHash = 'bad';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).staleReason = 'bad';
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).region = { x: 0.9, y: 0, width: 0.2, height: 0.2 };
    });
    await expectCorruptMutation((doc) => {
      noteRef(doc).region = 'bad';
    });
    await expectCorruptMutation((doc) => {
      approvalRef(doc).noteFrames = [];
    });
    await expectCorruptMutation((doc) => {
      approvalRef(doc).renderFingerprint = 'bad';
    });
    await expectCorruptMutation((doc) => {
      const noteFrames = approvalRef(doc).noteFrames as Record<string, Record<string, unknown>>;
      const frame = noteFrames.N001;
      if (frame === undefined) {
        throw new Error('test setup lost its approval note frame');
      }
      frame.contentHash = 'bad';
    });
    await expectCorruptMutation((doc) => {
      const noteFrames = approvalRef(doc).noteFrames as Record<string, Record<string, unknown>>;
      const frame = noteFrames.N001;
      if (frame === undefined) {
        throw new Error('test setup lost its approval note frame');
      }
      frame.frameIndex = -1;
    });
    await expectCorruptMutation((doc) => {
      draftRef(doc).crop = 'bad';
    });

    // A null note content hash is a valid approval snapshot (frame was missing).
    const nullHashDoc = JSON.parse(baseText) as Record<string, unknown>;
    const nullHashFrames = approvalRef(nullHashDoc).noteFrames as Record<
      string,
      Record<string, unknown>
    >;
    const nullHashFrame = nullHashFrames.N001;
    if (nullHashFrame === undefined) {
      throw new Error('test setup lost its approval note frame');
    }
    nullHashFrame.contentHash = null;
    writeFileSync(notesPath, JSON.stringify(nullHashDoc), 'utf8');
    const loadedNullHash = await store.load();
    expect(loadedNullHash.approvals.A?.noteFrames.N001?.contentHash).toBeNull();
  });

  it('rejects malformed frame map fields with CR-E7401', async () => {
    const video = writeVideo('map-fields.mp4', 'map-fields');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'map-fields', 'A', video, frameHashes(2));
    const doc = await store.load();
    const mapFile = doc.drafts['map-fields']?.frameMapFile ?? '';
    const mapPath = join(editDir, mapFile);
    const baseText = readFileSync(mapPath, 'utf8');
    const expectMapCorrupt = async (
      mutate: (map: Record<string, unknown>) => void,
    ): Promise<void> => {
      const copy = JSON.parse(baseText) as Record<string, unknown>;
      mutate(copy);
      writeFileSync(mapPath, JSON.stringify(copy), 'utf8');
      const error = await thrownError(
        store.addNote({ draftId: 'map-fields', frameIndex: 0, text: 'x' }),
      );
      expect(error.finding.code).toBe(REVIEW_CORRUPT_CODE);
    };
    await expectMapCorrupt((map) => {
      map.frames = [];
    });
    await expectMapCorrupt((map) => {
      const frames = map.frames as Record<string, unknown>[];
      const frame = frames[0];
      if (frame === undefined) {
        throw new Error('test setup lost its frame');
      }
      frame.frame = 5;
    });
    await expectMapCorrupt((map) => {
      const frames = map.frames as Record<string, unknown>[];
      const frame = frames[0];
      if (frame === undefined) {
        throw new Error('test setup lost its frame');
      }
      frame.seconds = -1;
    });
    await expectMapCorrupt((map) => {
      const frames = map.frames as Record<string, unknown>[];
      const frame = frames[0];
      if (frame === undefined) {
        throw new Error('test setup lost its frame');
      }
      frame.contentHash = 'bad';
    });
    await expectMapCorrupt((map) => {
      map.fileSha256 = 'bad';
    });
    await expectMapCorrupt((map) => {
      const rate = map.rate as Record<string, unknown>;
      rate.den = 0;
    });
    await expectMapCorrupt((map) => {
      const frames = map.frames as Record<string, unknown>[];
      const frame = frames[0];
      if (frame === undefined) {
        throw new Error('test setup lost its frame');
      }
      frame.seconds = 'bad';
    });
  });

  it('covers note list status filtering and approval newest-draft handling', async () => {
    const videoA = writeVideo('list-a.mp4', 'a');
    const videoB = writeVideo('list-b.mp4', 'b');
    const store = new ReviewNotesStore(editDir);
    await register(store, 'list-a', 'A', videoA, frameHashes(2));
    await register(store, 'list-b', 'B', videoB, frameHashes(2));
    const note = await store.addNote({ draftId: 'list-a', frameIndex: 0, text: 'List note' });
    await store.resolveNote(note.id);
    expect(await store.listNotes({ status: 'open' })).toEqual([]);
    await store.approveDraft('list-a');
    await store.approveDraft('list-b');
    const otherNote = await store.addNote({ draftId: 'list-b', frameIndex: 1, text: 'B note' });
    expect(otherNote.variantId).toBe('B');
    const status = await store.checkApprovals();
    expect(status.A?.valid).toBe(true);
    expect(status.B?.valid).toBe(true);
  });
});
