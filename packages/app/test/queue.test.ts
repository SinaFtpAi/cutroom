import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';

import { createQueueApiClient, JOB_POOLS } from '../src/queue/index.js';
import {
  applyJobStreamEvent,
  canCancelJob,
  groupJobsByPool,
  jobEtaText,
  jobPriorityText,
  queuePositionText,
  sortQueueJobs,
} from '../src/queue/queue.js';
import type { QueueJob } from '../src/queue/types.js';
import {
  findMissingQueueKeys,
  queueEnglishMessages,
  queuePersianMessages,
} from '../src/queue/messages.js';

/**
 * Queue rules and client (task P10.11): pools in the frozen order,
 * positions and ETAs from the scheduler rows, who may cancel, and
 * the jobs API parsed at the boundary. A cancel lands on the page
 * from the reply and from the live cancellation event alike.
 */

const QUEUED_RENDER: QueueJob = {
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

const LEASED_HEAVY: QueueJob = {
  ...QUEUED_RENDER,
  id: 'job-heavy-1',
  pool: 'heavy',
  kind: 'matte',
  state: 'leased',
  projectName: 'Story week',
  position: null,
  etaSeconds: null,
};

function envelope(result: unknown): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return {
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        ok: true,
        command: 'test',
        version: '0.1.0',
        durationMs: 1,
        result,
        findings: [],
      }),
  };
}

describe('queue pools and order', () => {
  it('names the four frozen pools in scheduler order', () => {
    expect(JOB_POOLS).toEqual(['heavy', 'render', 'light', 'agent']);
  });

  it('groups jobs by pool in pool order and omits empty pools', () => {
    const groups = groupJobsByPool([QUEUED_RENDER, LEASED_HEAVY]);
    expect(groups.map((group) => group.pool)).toEqual(['heavy', 'render']);
    expect(groups[0]?.jobs).toEqual([LEASED_HEAVY]);
  });

  it('puts running jobs first, then queue position, then priority', () => {
    const later: QueueJob = { ...QUEUED_RENDER, id: 'job-b', position: 5, priority: 'urgent' };
    const sooner: QueueJob = { ...QUEUED_RENDER, id: 'job-a', position: 1, priority: 'low' };
    expect(sortQueueJobs([later, LEASED_HEAVY, sooner]).map((job) => job.id)).toEqual([
      'job-heavy-1',
      'job-a',
      'job-b',
    ]);
  });

  it('does not mutate the input list while sorting', () => {
    const input = [QUEUED_RENDER, LEASED_HEAVY];
    sortQueueJobs(input);
    expect(input).toEqual([QUEUED_RENDER, LEASED_HEAVY]);
  });
});

describe('queue text and actions', () => {
  it('writes position and ETA from the scheduler fields', () => {
    expect(queuePositionText(QUEUED_RENDER, 'en')).toBe('Queue position 2');
    expect(queuePositionText(LEASED_HEAVY, 'en')).toBeNull();
    expect(jobEtaText(QUEUED_RENDER, 'en')).toBe('about 3 minutes');
    expect(jobEtaText(LEASED_HEAVY, 'en')).toBeNull();
  });

  it('writes the priority words from the shell catalogue', () => {
    expect(jobPriorityText(QUEUED_RENDER, 'en')).toBe('Priority: High');
    expect(jobPriorityText(QUEUED_RENDER, 'fa')).toBe('اولویت: بالا');
    expect(jobPriorityText({ ...QUEUED_RENDER, priority: 'urgent' }, 'en')).toBe(
      'Priority: Urgent',
    );
    expect(jobPriorityText({ ...QUEUED_RENDER, priority: null }, 'en')).toBeNull();
  });

  it('lets operators and owners cancel queued or running jobs, never viewers', () => {
    expect(canCancelJob('operator', 'queued')).toBe(true);
    expect(canCancelJob('owner', 'leased')).toBe(true);
    expect(canCancelJob('approver', 'queued')).toBe(true);
    expect(canCancelJob('viewer', 'queued')).toBe(false);
    expect(canCancelJob(undefined, 'queued')).toBe(false);
    expect(canCancelJob('owner', 'done')).toBe(false);
    expect(canCancelJob('owner', 'failed')).toBe(false);
    expect(canCancelJob('owner', 'cancelled')).toBe(false);
  });

  it('reflects a cancellation event on the job list at once', () => {
    const jobs = applyJobStreamEvent([QUEUED_RENDER], {
      type: 'job.cancelled',
      jobId: 'job-render-1',
      pool: 'render',
      kind: 'render-layer',
    });
    expect(jobs[0]?.state).toBe('cancelled');
  });

  it('reflects a job end event and ignores other jobs and families', () => {
    const jobs = applyJobStreamEvent([QUEUED_RENDER], {
      type: 'job',
      job: 'job-render-1',
      state: 'done',
    });
    expect(jobs[0]?.state).toBe('done');
    expect(
      applyJobStreamEvent([QUEUED_RENDER], { type: 'job', job: 'other', state: 'done' }),
    ).toEqual([QUEUED_RENDER]);
    expect(
      applyJobStreamEvent([QUEUED_RENDER], {
        type: 'progress',
        job: 'job-render-1',
        edit: 'edit-1',
        node: 'render-layer',
        stage: 'rendering',
        unit: 'frames',
      }),
    ).toEqual([QUEUED_RENDER]);
  });
});

describe('queue API client', () => {
  it('lists jobs from the frozen route and fills missing queue fields with null', async () => {
    const fetchFn = vi.fn<FetchLike>(() =>
      Promise.resolve(
        envelope({
          jobs: [
            {
              id: 'job-1',
              pool: 'render',
              kind: 'render-layer',
              state: 'queued',
              attempts: 1,
            },
          ],
        }),
      ),
    );
    const api = createQueueApiClient({ baseUrl: '', fetchFn });
    const jobs = await api.listJobs();
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/jobs');
    expect(fetchFn.mock.calls[0]?.[1]?.method).toBeUndefined();
    expect(jobs).toEqual([
      {
        id: 'job-1',
        pool: 'render',
        kind: 'render-layer',
        state: 'queued',
        attempts: 1,
        projectId: null,
        projectName: null,
        editId: null,
        editTitle: null,
        priority: null,
        position: null,
        etaSeconds: null,
        background: false,
        deadline: null,
      },
    ]);
  });

  it('asks for one edit jobs with the edit query', async () => {
    const fetchFn = vi.fn<FetchLike>(() => Promise.resolve(envelope({ jobs: [] })));
    const api = createQueueApiClient({ baseUrl: 'http://server', fetchFn });
    await api.listJobs('edit-1');
    expect(fetchFn).toHaveBeenCalledWith('http://server/api/jobs?edit=edit-1', expect.anything());
  });

  it('cancels through the frozen route with the written reason', async () => {
    const fetchFn = vi.fn<FetchLike>(() =>
      Promise.resolve(
        envelope({
          id: 'job-1',
          pool: 'render',
          kind: 'render-layer',
          state: 'cancelled',
          attempts: 0,
        }),
      ),
    );
    const api = createQueueApiClient({ baseUrl: '', fetchFn });
    const job = await api.cancelJob('job-1', 'No longer needed.');
    expect(job.state).toBe('cancelled');
    const call = fetchFn.mock.calls[0];
    expect(call?.[0]).toBe('/api/jobs/job-1/cancel');
    expect(call?.[1]?.method).toBe('POST');
    expect(call?.[1]?.body).toBe(JSON.stringify({ reason: 'No longer needed.' }));
  });

  it('turns a network failure into findings, never a stack trace', async () => {
    const fetchFn = vi.fn<FetchLike>(() => Promise.reject(new Error('socket gone')));
    const api = createQueueApiClient({ baseUrl: '', fetchFn });
    await expect(api.listJobs()).rejects.toBeInstanceOf(ApiError);
  });

  it('turns an error envelope into its findings', async () => {
    const fetchFn: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: false,
            command: 'test',
            version: '0.1.0',
            durationMs: 1,
            findings: [
              {
                code: 'CR-E9601',
                severity: 'error',
                message: 'Only operators can cancel a job.',
                hint: 'Ask an operator.',
              },
            ],
          }),
      });
    const api = createQueueApiClient({ baseUrl: '', fetchFn });
    await expect(api.cancelJob('job-1')).rejects.toMatchObject({
      findings: [{ code: 'CR-E9601' }],
    });
  });
});

describe('queue catalogues', () => {
  it('carry the same keys in English and Persian with no dash characters', () => {
    expect(findMissingQueueKeys(queueEnglishMessages, queuePersianMessages)).toEqual([]);
    expect(findMissingQueueKeys(queuePersianMessages, queueEnglishMessages)).toEqual([]);
    for (const text of Object.values(queuePersianMessages)) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });
});
