import { fileURLToPath } from 'node:url';

import {
  PressureGate,
  Scheduler,
  Worker,
  createDatabase,
} from '../../packages/server/src/index.js';
import { createWorkerRunExecutor } from '../../packages/cli/src/commands/worker.js';
import type { CommandContext } from '../../packages/cli/src/render.js';
import type { JobPool } from '../../packages/db/src/index.js';

/**
 * Real staging worker process for the P14.04 row S soak: the shipped
 * `Worker`, `Scheduler` and CLI run executor talk to the staging
 * PostgreSQL queue, with a test pressure root so the soak can raise a
 * controlled host-pressure signal for its two-hour window.
 */

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const owner = process.argv[2] ?? '';
const rawPool = process.argv[3] ?? '';
const pressureRoot = process.argv[4] ?? '/proc';

const POOLS: readonly JobPool[] = ['heavy', 'render', 'light', 'agent'];
const pool = POOLS.find((candidate) => candidate === rawPool);
if (owner === '' || pool === undefined) {
  throw new Error(
    `staging-worker-child needs an owner and pool; got owner="${owner}" pool="${rawPool}"`,
  );
}

const databaseUrl = process.env.CUTWRIGHT_DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('staging-worker-child needs CUTWRIGHT_DATABASE_URL in its environment.');
}

const database = createDatabase(databaseUrl, { poolSize: 4, queryTimeoutMillis: 0 });
const commandStop = new AbortController();
const stop = (): void => {
  commandStop.abort();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

const pressureGate = new PressureGate({ root: pressureRoot });
const scheduler = new Scheduler({
  database,
  slotsByPool: { [pool]: 1 },
  pressureGate,
});
// The worker context mirrors the CLI `worker` command: the real run path
// executes each claimed edit through the shipped executor.
const context: CommandContext = {
  cwd: REPO_ROOT,
  env: process.env,
  repoRoot: REPO_ROOT,
  signal: commandStop.signal,
  writeErr: () => undefined,
  json: true,
};
const worker = new Worker({
  pool,
  owner,
  slots: 1,
  scheduler,
  executor: createWorkerRunExecutor(context),
  database,
  signal: commandStop.signal,
  pollIntervalMs: 250,
});

try {
  process.send?.({ type: 'ready', pid: process.pid, owner, pool });
  await worker.run();
} finally {
  await database.destroy().catch(() => undefined);
}
process.exit(0);
