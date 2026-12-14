import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { QueuePage } from '../src/queue/index.js';
import type { QueueApi } from '../src/queue/index.js';
import type { QueueJob } from '../src/queue/types.js';

/**
 * Server-rendered Queue page (task P10.11): pools with their jobs,
 * queue positions and ETAs, per-job bars, and the cancel action
 * shown only to roles that may cancel a live job. Live behaviour
 * (cancel reflecting through the stream) is pinned in the
 * Playwright journey.
 */

const UNUSED_API: QueueApi = {
  listJobs: () => Promise.resolve([]),
  cancelJob: () => Promise.reject(new Error('A static render must not cancel a job.')),
};

const QUEUED: QueueJob = {
  id: 'job-render-1',
  pool: 'render',
  kind: 'render-layer',
  state: 'queued',
  attempts: 0,
  projectId: 'project-1',
  projectName: 'Launch series',
  editId: 'edit-1',
  editTitle: 'Reel 15',
  priority: 'high',
  position: 2,
  etaSeconds: 180,
  background: false,
  deadline: null,
};

const LEASED: QueueJob = {
  ...QUEUED,
  id: 'job-heavy-1',
  pool: 'heavy',
  kind: 'matte',
  state: 'leased',
  projectName: 'Story week',
  position: null,
  etaSeconds: null,
};

describe('QueuePage render', () => {
  it('lists pools in order with project, kind, position, ETA and cancel for an operator', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, {
        api: UNUSED_API,
        language: 'en',
        role: 'operator',
        initialJobs: [QUEUED, LEASED],
      }),
    );
    expect(html).toContain('Queue');
    expect(html).toContain('Heavy work');
    expect(html).toContain('Render');
    expect(html).toContain('matte');
    expect(html).toContain('Story week');
    expect(html).toContain('render-layer');
    expect(html).toContain('Launch series');
    expect(html).toContain('Queue position 2');
    expect(html).toContain('data-testid="job-priority"');
    expect(html).toContain('Priority: High');
    expect(html).toContain('about 3 minutes');
    expect(html).toContain('data-testid="job-cancel"');
    expect(html).toContain('Cancel job');
    expect(html.indexOf('Heavy work')).toBeLessThan(html.indexOf('Render'));
  });

  it('shows no priority word when the job carries none', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, {
        api: UNUSED_API,
        language: 'en',
        role: 'operator',
        initialJobs: [{ ...QUEUED, priority: null }],
      }),
    );
    expect(html).not.toContain('data-testid="job-priority"');
  });

  it('hides cancel from a viewer', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, {
        api: UNUSED_API,
        language: 'en',
        role: 'viewer',
        initialJobs: [QUEUED],
      }),
    );
    expect(html).not.toContain('data-testid="job-cancel"');
  });

  it('shows a job a live cancellation already reached as cancelled', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialJobs: [QUEUED],
        streamEvents: [
          { type: 'job.cancelled', jobId: 'job-render-1', pool: 'render', kind: 'render-layer' },
        ],
      }),
    );
    expect(html).toContain('Cancelled');
    expect(html).not.toContain('data-testid="job-cancel"');
  });

  it('shows the empty words when the queue holds nothing', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, { api: UNUSED_API, language: 'en', initialJobs: [] }),
    );
    expect(html).toContain('The queue is empty.');
  });

  it('renders in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(QueuePage, {
        api: UNUSED_API,
        language: 'fa',
        role: 'operator',
        initialJobs: [{ ...QUEUED, projectName: null }],
      }),
    );
    expect(html).toContain('صف');
    expect(html).toContain('اولویت: بالا');
    expect(html).toContain('لغو کار');
    expect(html).not.toContain('—');
    expect(html).not.toContain('–');
  });
});
