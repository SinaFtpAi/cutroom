import { appendFile, mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  SYNC_BATCH_SIZE,
  SYNC_FILE_CORRUPT_CODE,
  SYNC_SERVER_REJECTED_CODE,
  CutwrightError,
  FeedbackStore,
  IssueStore,
  makeFeedbackEvent,
  makeIssueEvent,
  pullSyncFormats,
  pushSyncEvents,
} from '../src/index.js';
import type { FeedbackSyncEvent, IssueSyncEvent, SyncTransport } from '../src/index.js';

/** Temp workspaces created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp workspace directory and tracks it for cleanup. */
async function tempWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'cutwright-sync-core-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Fixed clock stamp every pushedAt mark in these tests must carry. */
const NOW_ISO = '2026-12-15T08:30:00.000Z';

/**
 * Builds one valid issue-sync line (architecture section 16 shape).
 *
 * @param index - Replica number, folded into the event id.
 * @param extra - Field overrides for the case under test.
 * @returns The event object.
 */
function issueEvent(index: number, extra: Partial<IssueSyncEvent> = {}): IssueSyncEvent {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    fingerprint: 'a'.repeat(64),
    source: 'run',
    kind: 'crash',
    code: 'CR-E0003',
    text: `Issue ${String(index)} happened.`,
    data: { replica: index },
    at: '2026-12-14T00:00:00.000Z',
    ...extra,
  };
}

/**
 * Builds one valid feedback-sync line (section 11 shape).
 *
 * @param index - Replica number, folded into the event id.
 * @param extra - Field overrides for the case under test.
 * @returns The event object.
 */
function feedbackEvent(index: number, extra: Partial<FeedbackSyncEvent> = {}): FeedbackSyncEvent {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    kind: 'note',
    text: `Feedback ${String(index)}.`,
    createdAt: '2026-12-14T00:00:00.000Z',
    ...extra,
  };
}

/** Writes JSONL lines into the workspace `.cutwright` folder. */
async function writeJsonl(
  workspaceDir: string,
  fileName: string,
  events: unknown[],
): Promise<string> {
  const cutwrightDir = join(workspaceDir, '.cutwright');
  await mkdir(cutwrightDir, { recursive: true });
  const filePath = join(cutwrightDir, fileName);
  const text = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(filePath, text, 'utf8');
  return filePath;
}

/** Reads one JSONL file back as parsed records, in file order. */
async function readJsonl(filePath: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * A recording transport: captures every posted event and can be told to
 * fail on the Nth post (1-based across both kinds) so an interrupted
 * batch is deterministic.
 */
class RecordingTransport implements SyncTransport {
  /** Issue events accepted so far, in post order. */
  readonly issues: IssueSyncEvent[] = [];

  /** Feedback events accepted so far, in post order. */
  readonly feedback: FeedbackSyncEvent[] = [];

  /** 1-based post number to fail on; zero never fails. */
  failOnPost = 0;

  /** Total posts attempted across both kinds. */
  postsAttempted = 0;

  /**
   * Fails the configured post, otherwise records the issue event.
   *
   * @param event - The issue event being posted.
   * @returns A resolved promise once the post is recorded.
   */
  postIssueEvent(event: IssueSyncEvent): Promise<void> {
    this.postsAttempted += 1;
    if (this.postsAttempted === this.failOnPost) {
      return Promise.reject(new Error('server exploded'));
    }
    this.issues.push(event);
    return Promise.resolve();
  }

  /**
   * Fails the configured post, otherwise records the feedback event.
   *
   * @param event - The feedback event being posted.
   * @returns A resolved promise once the post is recorded.
   */
  postFeedbackEvent(event: FeedbackSyncEvent): Promise<void> {
    this.postsAttempted += 1;
    if (this.postsAttempted === this.failOnPost) {
      return Promise.reject(new Error('server exploded'));
    }
    this.feedback.push(event);
    return Promise.resolve();
  }

  /** Formats the fake server lists on pull. */
  formats: unknown = [
    {
      id: '20000000-0000-4000-8000-000000000001',
      workspaceId: '20000000-0000-4000-8000-000000000002',
      creatorId: '20000000-0000-4000-8000-000000000003',
      kind: 'reel',
      currentVersionId: null,
    },
  ];

  /**
   * Returns the configured formats payload.
   *
   * @returns The payload the fake server lists.
   */
  listFormats(): Promise<unknown> {
    return Promise.resolve(this.formats);
  }
}

describe('sync push (P9.12)', () => {
  it('pins the batch size at 200 (task P9.12)', () => {
    expect(SYNC_BATCH_SIZE).toBe(200);
  });

  it('marks pushedAt only after a 2xx, and a second push sends nothing', async () => {
    const workspaceDir = await tempWorkspace();
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', [
      issueEvent(1),
      issueEvent(2, { pushedAt: '2026-12-14T01:00:00.000Z' }),
    ]);
    const feedbackPath = await writeJsonl(workspaceDir, 'feedback.jsonl', [feedbackEvent(1)]);
    const transport = new RecordingTransport();

    const report = await pushSyncEvents({
      workspaceDir,
      transport,
      now: () => new Date(NOW_ISO),
    });

    // Only the unsent lines were posted: issue 1 and the feedback event.
    expect(transport.issues.map((event) => event.id)).toEqual([issueEvent(1).id]);
    expect(transport.feedback.map((event) => event.id)).toEqual([feedbackEvent(1).id]);
    expect(report).toMatchObject({ issuesPushed: 1, feedbackPushed: 1 });

    const issuesAfter = await readJsonl(issuesPath);
    expect(issuesAfter[0]).toMatchObject({ id: issueEvent(1).id, pushedAt: NOW_ISO });
    // The already-pushed line keeps its original stamp, untouched.
    expect(issuesAfter[1]).toMatchObject({
      id: issueEvent(2).id,
      pushedAt: '2026-12-14T01:00:00.000Z',
    });
    // Non-sync fields survive the rewrite byte-for-byte at value level.
    expect(issuesAfter[0]).toMatchObject({ text: issueEvent(1).text, data: { replica: 1 } });

    const feedbackAfter = await readJsonl(feedbackPath);
    expect(feedbackAfter[0]).toMatchObject({ id: feedbackEvent(1).id, pushedAt: NOW_ISO });

    // Done-when: a second push sends nothing.
    const secondTransport = new RecordingTransport();
    const secondReport = await pushSyncEvents({
      workspaceDir,
      transport: secondTransport,
      now: () => new Date(NOW_ISO),
    });
    expect(secondTransport.postsAttempted).toBe(0);
    expect(secondReport).toMatchObject({ issuesPushed: 0, feedbackPushed: 0 });
  });

  it('resends only the unacknowledged batch after an interruption', async () => {
    const workspaceDir = await tempWorkspace();
    const events = Array.from({ length: 5 }, (_unused, index) => issueEvent(index + 1));
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', events);
    const transport = new RecordingTransport();
    // Batches of 2: batch 1 (events 1-2) succeeds, batch 2 fails on its
    // second post (overall post 4). Events 3-5 must stay unmarked.
    transport.failOnPost = 4;

    await expect(
      pushSyncEvents({
        workspaceDir,
        transport,
        batchSize: 2,
        now: () => new Date(NOW_ISO),
      }),
    ).rejects.toMatchObject({ finding: { code: SYNC_SERVER_REJECTED_CODE } });

    const afterInterrupt = await readJsonl(issuesPath);
    expect(afterInterrupt.map((line) => line.pushedAt)).toEqual([
      NOW_ISO,
      NOW_ISO,
      undefined,
      undefined,
      undefined,
    ]);
    // The server saw events 1, 2 and 3 before the failure.
    expect(transport.issues.map((event) => event.id)).toEqual([
      issueEvent(1).id,
      issueEvent(2).id,
      issueEvent(3).id,
    ]);

    // Resume: only the unacknowledged batch onward is resent. Event 3 is
    // resent too (the client never got its batch acknowledged), which is
    // exactly why the server dedupes by event id.
    const resumeTransport = new RecordingTransport();
    await pushSyncEvents({
      workspaceDir,
      transport: resumeTransport,
      batchSize: 2,
      now: () => new Date(NOW_ISO),
    });
    expect(resumeTransport.issues.map((event) => event.id)).toEqual([
      issueEvent(3).id,
      issueEvent(4).id,
      issueEvent(5).id,
    ]);

    const afterResume = await readJsonl(issuesPath);
    expect(afterResume.map((line) => line.pushedAt)).toEqual([
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
    ]);
  });

  it('marks nothing when the first batch fails', async () => {
    const workspaceDir = await tempWorkspace();
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', [
      issueEvent(1),
      issueEvent(2),
    ]);
    const transport = new RecordingTransport();
    transport.failOnPost = 1;

    await expect(
      pushSyncEvents({ workspaceDir, transport, now: () => new Date(NOW_ISO) }),
    ).rejects.toBeInstanceOf(CutwrightError);

    const after = await readJsonl(issuesPath);
    expect(after.map((line) => line.pushedAt)).toEqual([undefined, undefined]);
  });

  it('pushes 205 events across the 200 batch boundary, marking per batch', async () => {
    const workspaceDir = await tempWorkspace();
    const events = Array.from({ length: 205 }, (_unused, index) => issueEvent(index + 1));
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', events);
    const transport = new RecordingTransport();
    // Fail the first post of the second batch (overall post 201): the
    // first 200 must already carry pushedAt on disk.
    transport.failOnPost = 201;

    await expect(
      pushSyncEvents({ workspaceDir, transport, now: () => new Date(NOW_ISO) }),
    ).rejects.toMatchObject({ finding: { code: SYNC_SERVER_REJECTED_CODE } });

    const after = await readJsonl(issuesPath);
    expect(after.filter((line) => line.pushedAt === NOW_ISO)).toHaveLength(200);
    expect(after.filter((line) => line.pushedAt === undefined)).toHaveLength(5);
    expect(transport.issues).toHaveLength(200);
  });

  it('treats missing sync files as nothing to push', async () => {
    const workspaceDir = await tempWorkspace();
    const transport = new RecordingTransport();
    const report = await pushSyncEvents({ workspaceDir, transport });
    expect(report).toMatchObject({ issuesPushed: 0, feedbackPushed: 0 });
    expect(transport.postsAttempted).toBe(0);
  });

  it('reports a corrupt line with CR-E9514 and its line number', async () => {
    const workspaceDir = await tempWorkspace();
    const cutwrightDir = join(workspaceDir, '.cutwright');
    await mkdir(cutwrightDir, { recursive: true });
    await writeFile(
      join(cutwrightDir, 'issues.jsonl'),
      `${JSON.stringify(issueEvent(1))}\n{not json\n`,
      'utf8',
    );
    const transport = new RecordingTransport();

    const failure = await pushSyncEvents({ workspaceDir, transport }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CutwrightError);
    if (failure instanceof CutwrightError) {
      expect(failure.finding.code).toBe(SYNC_FILE_CORRUPT_CODE);
      expect(failure.finding.message).toContain('line 2');
    }
    // Nothing was posted: a corrupt file fails before any network work.
    expect(transport.postsAttempted).toBe(0);
  });

  it('reports a schema-invalid line with CR-E9514', async () => {
    const workspaceDir = await tempWorkspace();
    await writeJsonl(workspaceDir, 'feedback.jsonl', [{ id: 'not-a-uuid', kind: 'note' }]);
    const transport = new RecordingTransport();

    await expect(pushSyncEvents({ workspaceDir, transport })).rejects.toMatchObject({
      finding: { code: SYNC_FILE_CORRUPT_CODE },
    });
    expect(transport.postsAttempted).toBe(0);
  });

  it('reports an unreadable sync file with CR-E9514', async () => {
    const workspaceDir = await tempWorkspace();
    // A directory where the JSONL file belongs makes the read fail with
    // EISDIR, the read-error path a missing file must not hide.
    await mkdir(join(workspaceDir, '.cutwright', 'issues.jsonl'), { recursive: true });
    const transport = new RecordingTransport();

    await expect(pushSyncEvents({ workspaceDir, transport })).rejects.toMatchObject({
      finding: { code: SYNC_FILE_CORRUPT_CODE },
    });
    expect(transport.postsAttempted).toBe(0);
  });

  it('refuses a batch size below one before sending anything', async () => {
    const workspaceDir = await tempWorkspace();
    await writeJsonl(workspaceDir, 'issues.jsonl', [issueEvent(1)]);
    const transport = new RecordingTransport();

    await expect(pushSyncEvents({ workspaceDir, transport, batchSize: 0 })).rejects.toMatchObject({
      finding: { code: SYNC_SERVER_REJECTED_CODE },
    });
    expect(transport.postsAttempted).toBe(0);
  });

  it('keeps a line appended mid-push unmarked instead of overwriting it', async () => {
    const workspaceDir = await tempWorkspace();
    const original = issueEvent(1);
    const appended = issueEvent(99);
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', [original]);
    const posted: IssueSyncEvent[] = [];
    // The transport stands in for a report or picks writer: while the
    // post is in flight it appends a new line to the same file, after
    // the push has read its snapshot.
    const transport: SyncTransport = {
      async postIssueEvent(event: IssueSyncEvent): Promise<void> {
        posted.push(event);
        await appendFile(issuesPath, `${JSON.stringify(appended)}\n`, 'utf8');
      },
      postFeedbackEvent(): Promise<void> {
        return Promise.resolve();
      },
      listFormats(): Promise<unknown> {
        return Promise.resolve([]);
      },
    };

    const report = await pushSyncEvents({
      workspaceDir,
      transport,
      now: () => new Date(NOW_ISO),
    });

    // Only the snapshot line was sent by this run.
    expect(posted.map((event) => event.id)).toEqual([original.id]);
    expect(report).toMatchObject({ issuesPushed: 1, feedbackPushed: 0 });

    const after = await readJsonl(issuesPath);
    expect(after.map((line) => line.id)).toEqual([original.id, appended.id]);
    expect(after[0]).toMatchObject({ id: original.id, pushedAt: NOW_ISO });
    // The appended line survives and stays unmarked for the next push.
    expect(after[1]?.pushedAt).toBeUndefined();
    expect(after[1]).toMatchObject({ id: appended.id, text: appended.text });

    // A second push sends exactly the line appended during the first.
    const secondTransport = new RecordingTransport();
    await pushSyncEvents({
      workspaceDir,
      transport: secondTransport,
      now: () => new Date(NOW_ISO),
    });
    expect(secondTransport.issues.map((event) => event.id)).toEqual([appended.id]);
  });

  it('pushes real FeedbackStore lines: edit/at/range/free topic and text-less redo and approve (B1)', async () => {
    const workspaceDir = await tempWorkspace();
    const editPath = join(workspaceDir, 'edits', 'one');
    const store = new FeedbackStore(workspaceDir);
    // Exactly what the standalone writers put in feedback.jsonl through
    // FeedbackStore.append: `edit` and `at` field names, a
    // {startFrame, endFrame} range, a free-string topic, and no text at
    // all on a redo or an approve (audit B1).
    const note = makeFeedbackEvent(
      {
        kind: 'note',
        text: 'The caption reads backwards here.',
        edit: editPath,
        topic: 'colour-grade-again',
        authorId: 'demo-laptop',
        range: { startFrame: 10, endFrame: 20 },
      },
      { id: '10000000-0000-4000-8000-000000000011', at: '2026-12-14T00:00:00.000Z' },
    );
    const redo = makeFeedbackEvent(
      { kind: 'redo', edit: editPath, range: { startFrame: 5, endFrame: 5 } },
      { id: '10000000-0000-4000-8000-000000000012', at: '2026-12-14T01:00:00.000Z' },
    );
    const approve = makeFeedbackEvent(
      { kind: 'approve' },
      { id: '10000000-0000-4000-8000-000000000013', at: '2026-12-14T02:00:00.000Z' },
    );
    await store.append(note);
    await store.append(redo);
    await store.append(approve);
    const transport = new RecordingTransport();

    const report = await pushSyncEvents({
      workspaceDir,
      transport,
      now: () => new Date(NOW_ISO),
    });

    // Every real line pushed cleanly instead of failing with CR-E9514.
    expect(report).toMatchObject({ issuesPushed: 0, feedbackPushed: 3 });
    expect(transport.feedback).toHaveLength(3);
    const [postedNote, postedRedo, postedApprove] = transport.feedback;
    expect(postedNote).toMatchObject({
      id: note.id,
      editId: editPath,
      createdAt: '2026-12-14T00:00:00.000Z',
      topic: 'colour-grade-again',
      range: { start: 10, end: 20 },
      text: 'The caption reads backwards here.',
    });
    expect(postedRedo).toMatchObject({ id: redo.id, editId: editPath });
    expect(postedRedo?.text).toBeUndefined();
    // A zero-width standalone range has no wire form; the raw line keeps it.
    expect(postedRedo?.range).toBeUndefined();
    expect(postedApprove?.text).toBeUndefined();

    // The rewrite keeps the standalone shape on disk, changing only
    // pushedAt, so the store still reads its own file back.
    const feedbackPath = join(workspaceDir, '.cutwright', 'feedback.jsonl');
    const after = await readJsonl(feedbackPath);
    expect(after[0]).toMatchObject({
      edit: editPath,
      at: '2026-12-14T00:00:00.000Z',
      range: { startFrame: 10, endFrame: 20 },
      pushedAt: NOW_ISO,
    });
    expect(after[0]?.editId).toBeUndefined();
    expect(after[0]?.createdAt).toBeUndefined();
    expect(after[1]?.range).toEqual({ startFrame: 5, endFrame: 5 });
    expect(await store.readAll()).toHaveLength(3);

    // A second push sends nothing.
    const secondTransport = new RecordingTransport();
    await pushSyncEvents({
      workspaceDir,
      transport: secondTransport,
      now: () => new Date(NOW_ISO),
    });
    expect(secondTransport.postsAttempted).toBe(0);
  });

  it('keeps a line appended through IssueStore during a post, under the store lock (M2)', async () => {
    const workspaceDir = await tempWorkspace();
    const original = issueEvent(1);
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', [original]);
    const appendedEvent = makeIssueEvent(
      {
        source: 'agent',
        kind: 'wrong',
        text: 'Appended through the store mid-push.',
        edit: join(workspaceDir, 'edits', 'one'),
        data: {},
      },
      { id: '00000000-0000-4000-8000-000000000099', at: '2026-12-14T00:05:00.000Z' },
    );
    const posted: IssueSyncEvent[] = [];
    // Appending through IssueStore takes the same issues.lock the push
    // rewrite now holds, so this also proves the rewrite lock is taken
    // only around the rewrite, never during a post (no deadlock).
    const transport: SyncTransport = {
      async postIssueEvent(event: IssueSyncEvent): Promise<void> {
        posted.push(event);
        await new IssueStore(workspaceDir).append(appendedEvent);
      },
      postFeedbackEvent(): Promise<void> {
        return Promise.resolve();
      },
      listFormats(): Promise<unknown> {
        return Promise.resolve([]);
      },
    };

    const report = await pushSyncEvents({
      workspaceDir,
      transport,
      now: () => new Date(NOW_ISO),
    });

    expect(posted.map((event) => event.id)).toEqual([original.id]);
    expect(report).toMatchObject({ issuesPushed: 1, feedbackPushed: 0 });
    const after = await readJsonl(issuesPath);
    expect(after.map((line) => line.id)).toEqual([original.id, appendedEvent.id]);
    expect(after[0]).toMatchObject({ id: original.id, pushedAt: NOW_ISO });
    // The store-appended line survives the rewrite unmarked, with its
    // edit folder path intact in the standalone shape.
    expect(after[1]?.pushedAt).toBeUndefined();
    expect(after[1]).toMatchObject({ edit: appendedEvent.edit, text: appendedEvent.text });
    expect(await new IssueStore(workspaceDir).readAll()).toHaveLength(2);
  });

  it('stops before posting when the signal is already aborted', async () => {
    const workspaceDir = await tempWorkspace();
    const issuesPath = await writeJsonl(workspaceDir, 'issues.jsonl', [issueEvent(1)]);
    const transport = new RecordingTransport();
    const controller = new AbortController();
    controller.abort();

    await expect(
      pushSyncEvents({ workspaceDir, transport, signal: controller.signal }),
    ).rejects.toMatchObject({ finding: { code: SYNC_SERVER_REJECTED_CODE } });
    expect(transport.postsAttempted).toBe(0);
    // An aborted run marks nothing, so the next push retries the batch.
    const after = await readJsonl(issuesPath);
    expect(after[0]?.pushedAt).toBeUndefined();
  });
});

describe('sync pull (P9.12)', () => {
  it('writes the fetched formats read-only into the workspace', async () => {
    const workspaceDir = await tempWorkspace();
    const transport = new RecordingTransport();

    const report = await pullSyncFormats({ workspaceDir, transport });

    expect(report).toMatchObject({ formatsWritten: 1 });
    const formatsPath = join(workspaceDir, '.cutwright', 'formats.json');
    const parsed = JSON.parse(await readFile(formatsPath, 'utf8')) as unknown;
    expect(parsed).toEqual(transport.formats);
    const mode = (await stat(formatsPath)).mode;
    // Read-only: no write bit for owner, group or others.
    expect(mode & 0o222).toBe(0);
  });

  it('can pull formats twice (the read-only file is replaced, not appended to)', async () => {
    const workspaceDir = await tempWorkspace();
    const transport = new RecordingTransport();

    await pullSyncFormats({ workspaceDir, transport });
    const second = await pullSyncFormats({ workspaceDir, transport });

    expect(second.formatsWritten).toBe(1);
    const parsed = JSON.parse(
      await readFile(join(workspaceDir, '.cutwright', 'formats.json'), 'utf8'),
    ) as unknown;
    expect(parsed).toEqual(transport.formats);
  });

  it('refuses a malformed formats payload with CR-E9513', async () => {
    const workspaceDir = await tempWorkspace();
    const transport = new RecordingTransport();
    transport.formats = [{ id: 'not-a-uuid' }];

    await expect(pullSyncFormats({ workspaceDir, transport })).rejects.toMatchObject({
      finding: { code: SYNC_SERVER_REJECTED_CODE },
    });
  });

  it('stops before fetching when the signal is already aborted', async () => {
    const workspaceDir = await tempWorkspace();
    const transport = new RecordingTransport();
    const controller = new AbortController();
    controller.abort();

    await expect(
      pullSyncFormats({ workspaceDir, transport, signal: controller.signal }),
    ).rejects.toMatchObject({ finding: { code: SYNC_SERVER_REJECTED_CODE } });
    // Nothing was fetched and no pull file appeared.
    await expect(
      readFile(join(workspaceDir, '.cutwright', 'formats.json'), 'utf8'),
    ).rejects.toThrow(/ENOENT/);
  });
});
