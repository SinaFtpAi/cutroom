import { describe, expect, it } from 'vitest';

import { FeedbackStore, makeFeedbackEvent } from '../src/index.js';

/**
 * Number of events each concurrent-writer child appends. Enough for the
 * four children to contend over the store lock many times while keeping
 * each child run to a couple of seconds.
 */
const EVENTS_PER_CHILD = 12;

/**
 * Shared workspace root passed by the parent test through the environment.
 * Absent in a normal suite run, where this file is skipped entirely.
 */
const childWorkspaceRoot = process.env.CUTWRIGHT_FEEDBACK_CHILD_ROOT;

/** Per-child tag passed by the parent test, so children write distinct events. */
const childTag = process.env.CUTWRIGHT_FEEDBACK_CHILD_TAG ?? 'child';

/**
 * Whether this process is a writer child spawned by the concurrent-append
 * test in `feedback.test.ts` instead of the normal suite.
 */
const isWriterChild = childWorkspaceRoot !== undefined && childWorkspaceRoot !== '';

describe.skipIf(!isWriterChild)('feedback store concurrent writer child', () => {
  // The timeout is generous because every append takes the store flock
  // and four children contend for it while also paying vitest startup
  // under suite load.
  it('appends events into the shared store', { timeout: 120_000 }, async () => {
    const workspaceRoot = childWorkspaceRoot ?? '';
    if (workspaceRoot === '') {
      throw new Error('writer child requires CUTWRIGHT_FEEDBACK_CHILD_ROOT');
    }
    const store = new FeedbackStore(workspaceRoot);
    for (let iteration = 0; iteration < EVENTS_PER_CHILD; iteration += 1) {
      const event = makeFeedbackEvent({
        kind: 'note',
        station: 'takes',
        text: `child ${childTag} note ${String(iteration)}`,
        responseDiff: { child: childTag, iteration },
      });
      await store.append(event);
      expect(event.text).toContain(childTag);
    }
  });
});
