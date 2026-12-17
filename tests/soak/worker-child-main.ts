import { Worker } from '../../packages/server/src/index.js';
import type { JobPool, JobRow } from '../../packages/db/src/index.js';

/**
 * Real worker child process for the local soak harness: it runs the
 * shipped `Worker` class over a one-job in-memory scheduler port, reports
 * its readiness over IPC and stays alive until the parent measures its
 * kernel peak RSS and closes it.
 */

const pool: JobPool = 'heavy';
let served = false;
const jobRow: JobRow = {
  id: 'soak-worker-child-job',
  pool,
  kind: 'soak-memory-probe',
  edit_id: 'soak-worker-child-edit',
  project_id: 'soak-worker-child-project',
  priority: 1,
  deadline: null,
  background: false,
  payload: { editDir: 'soak-fixture' },
  state: 'queued',
  attempts: 0,
  lease_owner: null,
  lease_expires_at: null,
  not_before: new Date(),
  eta_seconds: null,
  created_at: new Date(),
};

const stop = new AbortController();
let resolveClose: (() => void) | null = null;
const closePromise = new Promise<void>((resolve) => {
  resolveClose = resolve;
});
process.on('message', (message: unknown) => {
  if (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'close'
  ) {
    stop.abort();
    resolveClose?.();
  }
});
let resolveExecuted: (() => void) | null = null;
const executedPromise = new Promise<void>((resolve) => {
  resolveExecuted = resolve;
});

const worker = new Worker({
  pool,
  owner: `soak-worker-child-${String(process.pid)}`,
  slots: 1,
  signal: stop.signal,
  pollIntervalMs: 5,
  progressIntervalMs: 10,
  scheduler: {
    claimNext: (): Promise<JobRow | null> => {
      if (served) {
        return Promise.resolve(null);
      }
      served = true;
      return Promise.resolve(jobRow);
    },
    renewLease: (): Promise<boolean> => Promise.resolve(true),
    completeJob: (): Promise<boolean> => Promise.resolve(true),
    failJob: (jobId: string) => Promise.resolve({ outcome: 'not-owned' as const, jobId }),
  },
  executor: async (_job, ctx) => {
    ctx.reportProgress({ stage: 'probe', node: 'n1', phase: 'node-start' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    ctx.reportProgress({ stage: 'probe', node: 'n1', phase: 'node-end' });
    resolveExecuted?.();
    return {
      runId: 'soak-worker-child-run',
      planHash: '0'.repeat(64),
      nodes: [
        {
          nodeId: 'n1',
          kind: 'soak-memory-probe',
          status: 'done',
          cacheHit: false,
          peakMb: 1,
        },
      ],
      findings: [],
    };
  },
});

const runPromise = worker.run();
await executedPromise;
process.send?.({ type: 'ready', pid: process.pid });
await closePromise;
stop.abort();
const summary = await runPromise;
if (summary.outcomes.length === 0) {
  throw new Error('worker child settled no outcome');
}
process.exit(0);
