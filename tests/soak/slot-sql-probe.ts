import { createDatabase, projectSlotSeconds } from '../../packages/db/src/index.js';
import type { JobPool } from '../../packages/db/src/index.js';

/**
 * Differential probe: runs the shipped `projectSlotSeconds` SQL against a
 * real PostgreSQL database and prints the slot-seconds map as JSON, so a
 * test can compare the soak simulation against the exact SQL window.
 */
const [databaseUrl, nowIso, pool] = process.argv.slice(2);
if (databaseUrl === undefined || nowIso === undefined || pool === undefined) {
  throw new Error('slot-sql-probe: database URL, now ISO and pool are required');
}
const database = createDatabase(databaseUrl, { poolSize: 1 });
try {
  const slots = await projectSlotSeconds(database, {
    pool: pool as JobPool,
    now: new Date(nowIso),
  });
  process.stdout.write(`${JSON.stringify(Object.fromEntries(slots))}\n`);
} finally {
  await database.destroy();
}
